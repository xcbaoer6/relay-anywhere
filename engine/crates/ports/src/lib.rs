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
    /// Capture timestamp of the frame this packet was encoded from,
    /// microseconds since engine start (same clock as `RawFrame`).
    pub timestamp_us: u64,
    /// Encoded output size in pixels, after any configured scaling.
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

/// Bitrate discipline for an encoder: aim at `target_bps` on average,
/// never burst past `target_bps * peak_ratio_x100 / 100` (135 means
/// peaks are capped at 1.35x the target). The adapter translates this
/// into its backend's rate-control knobs (VBV buffer and friends).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateControl {
    pub target_bps: u32,
    pub peak_ratio_x100: u32,
}

/// Which encoder backend to use. `Auto` lets the adapter probe the
/// machine (hardware first, software fallback) and report what
/// actually took effect via `Encoder::backend_name`; naming a
/// specific backend still falls back to software when that backend
/// cannot really encode on this machine, again reported honestly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncoderBackend {
    Auto,
    Software,
    Vaapi,
    Nvenc,
    Qsv,
}

impl EncoderBackend {
    pub fn name(self) -> &'static str {
        match self {
            EncoderBackend::Auto => "auto",
            EncoderBackend::Software => "software",
            EncoderBackend::Vaapi => "vaapi",
            EncoderBackend::Nvenc => "nvenc",
            EncoderBackend::Qsv => "qsv",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "auto" => Some(EncoderBackend::Auto),
            "software" => Some(EncoderBackend::Software),
            "vaapi" => Some(EncoderBackend::Vaapi),
            "nvenc" => Some(EncoderBackend::Nvenc),
            "qsv" => Some(EncoderBackend::Qsv),
            _ => None,
        }
    }
}

/// Software-encoder speed/quality trade-off. Superfast is the
/// quality default where the host can afford it; ultrafast is the
/// fluidity fallback for weak hosts and large pictures. Hardware
/// backends ignore this (their low-latency presets are fixed).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncoderPreset {
    Ultrafast,
    Superfast,
}

impl EncoderPreset {
    pub fn name(self) -> &'static str {
        match self {
            EncoderPreset::Ultrafast => "ultrafast",
            EncoderPreset::Superfast => "superfast",
        }
    }
}

/// Everything an encoder needs to (re)start its pipeline. Output is
/// scaled by `scale_num / scale_den` (1/1 = native size); the
/// adapter rounds output dimensions down to even numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub codec: Codec,
    pub fps: u32,
    pub rate: RateControl,
    pub scale_num: u32,
    pub scale_den: u32,
    pub backend: EncoderBackend,
    pub preset: EncoderPreset,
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
/// Cursor shape pixels: non-premultiplied RGBA, width*height*4.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorShape {
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub rgba: Vec<u8>,
}

/// Pointer shape + root-space position. `serial` changes whenever
/// the shape does, so callers publish shape only on serial change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorState {
    pub x: i32,
    pub y: i32,
    pub serial: u32,
    pub shape: CursorShape,
}

pub trait Capturer: Send {
    /// Current target geometry in pixels.
    fn geometry(&self) -> (u32, u32);
    /// Capture the next frame. May block briefly (damage wait is the
    /// adapter's business); must never block forever.
    fn capture(&mut self) -> Result<RawFrame>;
    /// Human-readable backend name for the capabilities document
    /// (for example "x11", "x11-window-composite", "x11-virtual").
    fn backend_name(&self) -> &'static str;
    /// Current cursor shape + position, when the backend can report
    /// it. Frames carry no cursor; this is the out-of-band channel.
    fn cursor(&mut self) -> Option<CursorState> {
        None
    }
}

/// An encoder turns raw frames into access units of one codec.
///
/// Feeding and publishing are decoupled: `submit` hands a frame to
/// the encoder (it may block briefly on the backend; call it from a
/// dedicated encoding thread), and finished packets stream out of
/// the channel returned by `take_packets` the moment they are
/// encoded — nobody polls the encoder for output.
pub trait Encoder: Send {
    fn codec(&self) -> Codec;
    /// The backend actually in effect, as the concrete encoder name
    /// (for example "libx264", "h264_vaapi", "hevc_nvenc"). This is
    /// the probed reality, not the requested `EncoderBackend`.
    fn backend_name(&self) -> &'static str;
    /// The configuration currently in effect (the last one given at
    /// construction or via `reconfigure`).
    fn config(&self) -> EncoderConfig;
    /// Feed one frame. A frame whose size differs from the running
    /// pipeline restarts the pipeline at the new size.
    fn submit(&mut self, frame: &RawFrame) -> Result<()>;
    /// Take the packet stream. Call exactly once; packets flow from
    /// this channel as soon as each access unit is encoded, across
    /// pipeline restarts.
    fn take_packets(&mut self) -> std::sync::mpsc::Receiver<EncodedPacket>;
    /// Force the next submitted frame to be encoded as a keyframe.
    fn request_keyframe(&mut self);
    /// Replace the configuration; takes effect on the next
    /// `submit` (the pipeline restarts then, not mid-frame).
    fn reconfigure(&mut self, config: EncoderConfig);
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
