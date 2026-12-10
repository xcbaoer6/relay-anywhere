//! Capability ports for the relay engine.
//!
//! The engine core (server crate) depends only on the traits declared
//! here; every concrete backend (X11 capture, ffmpeg encoding, XTest
//! input, PulseAudio capture, …) is an adapter crate implementing one
//! port. Adding a backend means adding an adapter, never editing core.

use relay_engine_protocol::InputRecord;

pub use relay_engine_protocol::{STATUS_APPLIED, STATUS_INVALID, STATUS_UNSUPPORTED};

/// Structured engine error. `kind` mirrors the portal's transport error
/// vocabulary so failures surface to callers in the same terms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineError {
    pub kind: &'static str,
    pub message: String,
}

impl EngineError {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        EngineError { kind, message: message.into() }
    }
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("unsupported", message)
    }
    pub fn protocol(message: impl Into<String>) -> Self {
        Self::new("protocol", message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }
    pub fn network(message: impl Into<String>) -> Self {
        Self::new("network", message)
    }
    pub fn busy(message: impl Into<String>) -> Self {
        Self::new("busy", message)
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}
impl std::error::Error for EngineError {}

pub type Result<T> = std::result::Result<T, EngineError>;

/// Video codec carried by a stream. The portal's stream protocol fixes
/// the frame payload codec per connection; H.264 is the baseline every
/// viewer decodes, HEVC is offered when both ends agree out of band
/// (capabilities document + `codec` stream parameter).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    H264,
    Hevc,
}

impl Codec {
    pub fn name(self) -> &'static str {
        match self {
            Codec::H264 => "h264",
            Codec::Hevc => "hevc",
        }
    }
    pub fn parse(value: &str) -> Option<Codec> {
        match value {
            "h264" => Some(Codec::H264),
            "hevc" => Some(Codec::Hevc),
            _ => None,
        }
    }
}

/// One captured frame, BGRA pixels (the X11 native layout), rows
/// tightly packed at `stride` bytes.
#[derive(Debug, Clone)]
pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub data: Vec<u8>,
    /// Capture timestamp, microseconds since engine start.
    pub timestamp_us: u64,
}

/// One encoded access unit.
#[derive(Debug, Clone)]
pub struct EncodedPacket {
    pub codec: Codec,
    pub keyframe: bool,
    pub timestamp_us: u64,
    pub data: Vec<u8>,
}

/// What the capturer is pointed at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureTarget {
    /// The whole root window of the display.
    Fullscreen,
    /// A single application window, by X11 window id or by title
    /// substring (first match in stacking order).
    Window { id: Option<u32>, title: Option<String> },
}

/// A capturer produces raw frames of its target. One capturer owns one
/// connection to its display server; it is used from a single thread.
pub trait Capturer: Send {
    /// Current target geometry in pixels.
    fn geometry(&self) -> (u32, u32);
    /// Capture the next frame. May block briefly (damage wait is the
    /// adapter's business); must never block forever.
    fn capture(&mut self) -> Result<RawFrame>;
    /// Human-readable backend name for the capabilities document
    /// (for example "x11", "x11-window-composite", "x11-virtual").
    fn backend_name(&self) -> &'static str;
}

/// An encoder turns raw frames into access units of one codec.
pub trait Encoder: Send {
    fn codec(&self) -> Codec;
    /// Feed one frame; returns zero or more packets ready to send.
    fn encode(&mut self, frame: &RawFrame) -> Result<Vec<EncodedPacket>>;
    /// Force the next emitted frame to be a keyframe.
    fn request_keyframe(&mut self);
}

/// An input sink applies decoded input records to the host.
/// Returns the wire status: 0 applied, 1 invalid, 2 unsupported.
pub trait InputSink: Send {
    fn apply(&mut self, record: &InputRecord) -> Result<u8>;
    /// Release every held key/button (connection teardown safety).
    fn release_all(&mut self) -> Result<()>;
}

/// One chunk of captured audio, PCM s16le interleaved unless the
/// frame's codec field says otherwise.
pub use relay_engine_protocol::audio::AudioFrame;

/// An audio source yields captured audio frames until exhausted.
pub trait AudioSource: Send {
    /// Next frame, or None when the source ended. Must not block
    /// forever; a short poll timeout returning Ok(None) is acceptable
    /// only when `ended` is also reported by the implementation's
    /// owner — the server treats repeated None as a stall.
    fn next_frame(&mut self) -> Result<Option<AudioFrame>>;
    fn sample_rate(&self) -> u32;
    fn channels(&self) -> u16;
}

/// The host clipboard. Text is the baseline shape; images are PNG
/// bytes (the one image format every clipboard side can be asked
/// for by name). `read_image` returns Ok(None) when the clipboard
/// currently holds no image — that is a normal state, not a failure.
pub trait ClipboardStore: Send {
    fn read_text(&mut self) -> Result<String>;
    fn write_text(&mut self, text: &str) -> Result<()>;
    fn read_image(&mut self) -> Result<Option<Vec<u8>>>;
    fn write_image(&mut self, png: &[u8]) -> Result<()>;
}

/// One file held by a `FileStore`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileInfo {
    pub name: String,
    pub size: u64,
}

/// A bounded store for files exchanged with viewers (the /files
/// channel). Names are bare file names — never paths; the store
/// resolves them inside its own root and refuses anything that
/// would escape it. `store` replaces an existing file of the same
/// name; `load` errors with kind "not_found" for an absent name.
pub trait FileStore: Send {
    fn store(&mut self, name: &str, data: &[u8]) -> Result<()>;
    fn load(&mut self, name: &str) -> Result<Vec<u8>>;
    fn list(&mut self) -> Result<Vec<FileInfo>>;
    /// The largest single file this store accepts, in bytes.
    fn max_bytes(&self) -> u64;
}

/// A window as the host reports it, for window-mode selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    pub id: u32,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Lists the host's top-level application windows.
pub trait WindowLister: Send {
    fn list_windows(&mut self) -> Result<Vec<WindowInfo>>;
}
