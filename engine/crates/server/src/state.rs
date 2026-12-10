//! Shared engine state: the frame/clipboard broadcast channels,
//! generation counter, grant store and stream metrics.
//!
//! Grants mirror the portal's grant shape: a grant token authorises
//! one scope ("watch" or "control") until it expires or is revoked.
//! Only the SHA-256 of each grant token is stored, so a state dump
//! never leaks a usable credential.

use crate::adapt::AdaptController;
use crate::keyframe_gate::KeyframeGate;
use relay_engine_ports::Codec;
use relay_engine_protocol::ServerMessage;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

pub const ENGINE_VERSION: &str = "0.1.0";
pub const FRAME_CHANNEL_CAPACITY: usize = 8;
pub const MAX_GRANTS: usize = 256;
pub const GRANT_SCOPES: [&str; 2] = ["watch", "control"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    Watch = 1,
    Control = 2,
    Full = 3,
}

/// A capture retarget requested over HTTP and consumed by the
/// capture worker, which is the only thread allowed to rebuild the
/// capturer it owns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureCommand {
    Fullscreen,
    Window(u32),
}

#[derive(Clone)]
struct Grant {
    scope: String,
    expires_at_ms: u64,
}

pub struct State {
    pub token: String,
    pub frames: broadcast::Sender<Vec<u8>>,
    pub audio_frames: broadcast::Sender<Vec<u8>>,
    /// Clipboard notices go only to the claim owner on /stream.
    pub notices: broadcast::Sender<Vec<u8>>,
    /// Cursor shape/position messages for every /stream viewer.
    pub cursor: broadcast::Sender<Vec<u8>>,
    /// Latest cursor shape message, sent to viewers on join so the
    /// local CSS cursor is right from the first hover.
    pub latest_cursor_shape: Mutex<Option<Vec<u8>>>,
    /// Keyframe requests from every source, coalesced and
    /// throttled (a keyframe restarts ffmpeg); consumed by the
    /// encode worker. See keyframe_gate.
    pub keyframe_gate: Mutex<KeyframeGate>,
    /// Input was injected since the last encoded frame; forces the
    /// next capture through the static-picture skip.
    pub input_dirty: AtomicBool,
    /// Live encoder facts for /capabilities and /metrics, written by
    /// the encode worker: (backend name, target bitrate, fps, level).
    pub encoder_facts: Mutex<(&'static str, u32, u32, u8)>,
    /// Congestion controller fed by every stream's ping RTT and
    /// decode-wait acks; the encode worker reads the level.
    pub adapt: Mutex<AdaptController>,
    pub adapt_epoch: std::time::Instant,
    pub metrics_dropped_deltas: AtomicU64,
    pub generation: AtomicU32,
    pub latest_frame: Mutex<Option<Vec<u8>>>,
    pub latest_keyframe: Mutex<Option<Vec<u8>>>,
    /// Most recent raw frame, refreshed about once a second by the
    /// capture worker, backing the /screenshot.png still.
    pub latest_still: Mutex<Option<relay_engine_ports::RawFrame>>,
    pub geometry: Mutex<(u32, u32)>,
    pub backend: Mutex<&'static str>,
    pub wayland: bool,
    grants: Mutex<HashMap<String, Grant>>,
    /// Grant id -> token digest, so a grant can be revoked by id
    /// without the store being keyed by anything reversible.
    grant_digests: Mutex<HashMap<String, String>>,
    grant_sequence: AtomicU64,
    pub claim_owner: Mutex<Option<u64>>,
    connection_sequence: AtomicU64,
    pub metrics_frames: AtomicU64,
    pub metrics_keyframes: AtomicU64,
    pub metrics_inputs: AtomicU64,
    /// Codec the capture worker is actually encoding with, and the
    /// codec the most recent stream negotiation asked for. The
    /// worker reconciles the two at the top of its loop.
    pub codec_active: Mutex<Codec>,
    pub codec_desired: Mutex<Codec>,
    /// The capture target currently in force, as reported by
    /// /capabilities: ("fullscreen" | "window" | "virtual", id).
    pub capture_target: Mutex<(String, Option<u32>)>,
    /// A queued retarget for the capture worker (see CaptureCommand).
    pub capture_command: Mutex<Option<CaptureCommand>>,
    /// Live pointer-mapping viewport for window targets, shared with
    /// the XTest sink: (x, y, width, height) in root coordinates, or
    /// None when the whole root is the stream.
    pub input_viewport: Arc<Mutex<Option<(i32, i32, u32, u32)>>>,
}

pub type SharedState = Arc<State>;

fn hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl State {
    pub fn new(token: String) -> SharedState {
        let (frames, _) = broadcast::channel(FRAME_CHANNEL_CAPACITY);
        let (audio_frames, _) = broadcast::channel(64);
        let (notices, _) = broadcast::channel(16);
        let (cursor, _) = broadcast::channel(64);
        Arc::new(State {
            token,
            frames,
            audio_frames,
            notices,
            cursor,
            latest_cursor_shape: Mutex::new(None),
            keyframe_gate: Mutex::new(KeyframeGate::new()),
            input_dirty: AtomicBool::new(false),
            encoder_facts: Mutex::new(("libx264", 0, 0, 0)),
            adapt: Mutex::new(AdaptController::new()),
            adapt_epoch: std::time::Instant::now(),
            metrics_dropped_deltas: AtomicU64::new(0),
            generation: AtomicU32::new(1),
            latest_frame: Mutex::new(None),
            latest_keyframe: Mutex::new(None),
            latest_still: Mutex::new(None),
            geometry: Mutex::new((0, 0)),
            backend: Mutex::new("x11"),
            wayland: std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false),
            grants: Mutex::new(HashMap::new()),
            grant_digests: Mutex::new(HashMap::new()),
            grant_sequence: AtomicU64::new(0),
            claim_owner: Mutex::new(None),
            connection_sequence: AtomicU64::new(0),
            metrics_frames: AtomicU64::new(0),
            metrics_keyframes: AtomicU64::new(0),
            metrics_inputs: AtomicU64::new(0),
            codec_active: Mutex::new(Codec::H264),
            codec_desired: Mutex::new(Codec::H264),
            capture_target: Mutex::new(("fullscreen".to_string(), None)),
            capture_command: Mutex::new(None),
            input_viewport: Arc::new(Mutex::new(None)),
        })
    }

    pub fn connection_id(&self) -> u64 {
        self.connection_sequence.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Record the codec a stream negotiation asked for; the capture
    /// worker performs the actual encoder switch.
    pub fn request_codec(&self, codec: Codec) {
        *self.codec_desired.lock().unwrap() = codec;
    }

    /// Queue a capture retarget for the capture worker.
    pub fn request_capture(&self, command: CaptureCommand) {
        *self.capture_command.lock().unwrap() = Some(command);
    }

    pub fn publish_frame(&self, message: &ServerMessage, encoded: Vec<u8>, keyframe: bool) {
        let _ = message;
        {
            let mut latest = self.latest_frame.lock().unwrap();
            *latest = Some(encoded.clone());
        }
        if keyframe {
            let mut latest = self.latest_keyframe.lock().unwrap();
            *latest = Some(encoded.clone());
            self.metrics_keyframes.fetch_add(1, Ordering::Relaxed);
        }
        self.metrics_frames.fetch_add(1, Ordering::Relaxed);
        let _ = self.frames.send(encoded);
    }

    pub fn publish_cursor_shape(&self, encoded: Vec<u8>) {
        *self.latest_cursor_shape.lock().unwrap() = Some(encoded.clone());
        let _ = self.cursor.send(encoded);
    }

    pub fn publish_cursor_position(&self, encoded: Vec<u8>) {
        let _ = self.cursor.send(encoded);
    }

    pub fn adapt_now_ms(&self) -> u64 {
        self.adapt_epoch.elapsed().as_millis() as u64
    }

    pub fn request_keyframe(&self) {
        self.keyframe_gate.lock().unwrap().request();
        // A keyframe is only useful with a fresh picture behind it.
        self.input_dirty.store(true, Ordering::Relaxed);
    }

    /// True when a keyframe request is pending and the throttle
    /// interval has elapsed (capture forces a frame then).
    pub fn keyframe_due(&self) -> bool {
        self.keyframe_gate.lock().unwrap().due(self.adapt_now_ms())
    }

    /// Consume the pending keyframe request if due. Encode worker
    /// only; true means restart the encoder for a keyframe now.
    pub fn take_keyframe_request(&self) -> bool {
        self.keyframe_gate.lock().unwrap().take(self.adapt_now_ms())
    }

    pub fn publish_clipboard_notice(&self) {
        let notice = ServerMessage::ClipboardNotice {
            generation: self.generation.load(Ordering::Relaxed),
        };
        let _ = self.notices.send(notice.encode());
    }

    pub fn bump_generation(&self, width: u32, height: u32) {
        {
            let mut geometry = self.geometry.lock().unwrap();
            *geometry = (width, height);
        }
        self.generation.fetch_add(1, Ordering::Relaxed);
        *self.latest_keyframe.lock().unwrap() = None;
    }

    /// Resolve a presented token to an access level: the session token
    /// is full access; a live grant token yields its scope.
    pub fn authenticate(&self, presented: &str) -> Option<Access> {
        if presented == self.token {
            return Some(Access::Full);
        }
        let digest = hash(presented);
        let grants = self.grants.lock().unwrap();
        let grant = grants.get(&digest)?;
        if grant.expires_at_ms <= now_ms() {
            return None;
        }
        match grant.scope.as_str() {
            "watch" => Some(Access::Watch),
            "control" => Some(Access::Control),
            _ => None,
        }
    }

    pub fn create_grant(&self, scope: &str, ttl_seconds: u64) -> Option<(String, String, u64)> {
        if !GRANT_SCOPES.contains(&scope) || ttl_seconds == 0 {
            return None;
        }
        let sequence = self.grant_sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let mut raw = [0u8; 24];
        rand::fill(&mut raw);
        let token: String = raw
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            .chars()
            .take(43)
            .collect();
        let id = format!("grant-{sequence}");
        let expires = now_ms() + ttl_seconds * 1000;
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|_, g| g.expires_at_ms > now_ms());
        if grants.len() >= MAX_GRANTS {
            return None;
        }
        grants.insert(
            hash(&token),
            Grant {
                scope: scope.to_string(),
                expires_at_ms: expires,
            },
        );
        Some((id, token, expires))
    }

    pub fn revoke_grant(&self, id: &str) -> bool {
        // The store is keyed by token digest; the id -> digest map
        // recorded at creation time is what makes revocation by id
        // possible without storing anything reversible.
        match self.grant_digests.lock().unwrap().remove(id) {
            Some(digest) => self.grants.lock().unwrap().remove(&digest).is_some(),
            None => false,
        }
    }

    pub fn note_grant_digest(&self, id: &str, token: &str) {
        self.grant_digests
            .lock()
            .unwrap()
            .insert(id.to_string(), hash(token));
    }
}
