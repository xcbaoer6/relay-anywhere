//! Engine configuration: a small TOML file (hand-parsed, the format
//! is deliberately tiny) plus environment overrides. The session token
//! is never stored in the config file — it lives in its own file with
//! 0600 permissions, generated on first run.

use relay_engine_ports::{Codec, EngineError, Result};
use std::path::Path;

#[derive(Debug, Clone)]
pub struct Config {
    pub listen: String,
    pub token_file: String,
    pub display: Option<String>,
    pub capture: CaptureConfig,
    pub input: InputConfig,
    pub audio: AudioConfig,
    pub files: FilesConfig,
}

#[derive(Debug, Clone)]
pub struct CaptureConfig {
    /// fullscreen | window | virtual
    pub target: String,
    pub window_id: Option<u32>,
    pub window_title: Option<String>,
    pub virtual_width: u32,
    pub virtual_height: u32,
    /// h264 | hevc
    pub codec: String,
    pub fps: u32,
    /// Target video bitrate in kbit/s; 0 = auto from picture size.
    pub bitrate_kbps: u32,
    /// auto | software | vaapi | nvenc | qsv
    pub encoder: String,
}

#[derive(Debug, Clone)]
pub struct InputConfig {
    /// xtest | uinput
    pub backend: String,
}

#[derive(Debug, Clone)]
pub struct AudioConfig {
    pub enabled: bool,
    /// Capture only this application (PulseAudio sink-input name
    /// substring); None = whole default output.
    pub application: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FilesConfig {
    pub enabled: bool,
    /// Directory viewer transfers land in and are served back from.
    /// Relative paths resolve against the daemon working directory,
    /// exactly like `token_file`.
    pub work_dir: String,
    /// Largest single file the /files channel accepts.
    pub max_bytes: u64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            listen: "127.0.0.1:8091".to_string(),
            token_file: "engine-token".to_string(),
            display: None,
            capture: CaptureConfig {
                target: "fullscreen".to_string(),
                window_id: None,
                window_title: None,
                virtual_width: 1280,
                virtual_height: 720,
                codec: "h264".to_string(),
                fps: 30,
                bitrate_kbps: 0,
                encoder: "auto".to_string(),
            },
            input: InputConfig {
                backend: "xtest".to_string(),
            },
            audio: AudioConfig {
                enabled: false,
                application: None,
            },
            files: FilesConfig {
                enabled: true,
                work_dir: "engine-files".to_string(),
                max_bytes: 64 * 1024 * 1024,
            },
        }
    }
}

fn section_value<'a>(text: &'a str, section: &str, key: &str) -> Option<&'a str> {
    let mut current = "";
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            current = &line[1..line.len() - 1];
            continue;
        }
        if current == section {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim() == key {
                    return Some(v.trim());
                }
            }
        }
    }
    None
}

fn unquote(value: &str) -> String {
    value.trim_matches('"').to_string()
}

impl Config {
    pub fn load(path: Option<&str>) -> Result<Config> {
        let mut config = Config::default();
        if let Some(path) = path {
            let text = std::fs::read_to_string(Path::new(path))
                .map_err(|e| EngineError::internal(format!("cannot read config {path}: {e}")))?;
            let get = |section: &str, key: &str| section_value(&text, section, key).map(unquote);
            if let Some(v) = get("", "listen") {
                config.listen = v;
            }
            if let Some(v) = get("", "token_file") {
                config.token_file = v;
            }
            if let Some(v) = get("", "display") {
                config.display = Some(v);
            }
            if let Some(v) = get("capture", "target") {
                config.capture.target = v;
            }
            if let Some(v) = get("capture", "window_id") {
                config.capture.window_id = v.parse().ok();
            }
            if let Some(v) = get("capture", "window_title") {
                config.capture.window_title = Some(v);
            }
            if let Some(v) = get("capture", "virtual_width") {
                config.capture.virtual_width = v.parse().unwrap_or(1280);
            }
            if let Some(v) = get("capture", "virtual_height") {
                config.capture.virtual_height = v.parse().unwrap_or(720);
            }
            if let Some(v) = get("capture", "codec") {
                config.capture.codec = v;
            }
            if let Some(v) = get("capture", "fps") {
                config.capture.fps = v.parse().unwrap_or(30);
            }
            if let Some(v) = get("capture", "bitrate_kbps") {
                config.capture.bitrate_kbps = v.parse().unwrap_or(0);
            }
            if let Some(v) = get("capture", "encoder") {
                config.capture.encoder = v;
            }
            if let Some(v) = get("input", "backend") {
                config.input.backend = v;
            }
            if let Some(v) = get("audio", "enabled") {
                config.audio.enabled = v == "true";
            }
            if let Some(v) = get("audio", "application") {
                config.audio.application = Some(v);
            }
            if let Some(v) = get("files", "enabled") {
                config.files.enabled = v == "true";
            }
            if let Some(v) = get("files", "work_dir") {
                config.files.work_dir = v;
            }
            if let Some(v) = get("files", "max_bytes") {
                config.files.max_bytes = v.parse().unwrap_or(64 * 1024 * 1024);
            }
        }
        if let Ok(v) = std::env::var("RELAY_ENGINE_LISTEN") {
            config.listen = v;
        }
        if let Ok(v) = std::env::var("DISPLAY") {
            if config.display.is_none() {
                config.display = Some(v);
            }
        }
        Ok(config)
    }

    pub fn codec(&self) -> Result<Codec> {
        Codec::parse(&self.capture.codec)
            .ok_or_else(|| EngineError::new("invalid_config", format!("unknown codec {:?}", self.capture.codec)))
    }
}

/// Load the session token from its file, generating a fresh 256-bit
/// token (64 hex chars, the shape the portal expects) when absent.
pub fn load_or_create_token(path: &str) -> Result<String> {
    use std::os::unix::fs::PermissionsExt;
    let p = Path::new(path);
    if let Ok(text) = std::fs::read_to_string(p) {
        let token = text.trim().to_string();
        if token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(token);
        }
        return Err(EngineError::new(
            "invalid_config",
            "token file exists but does not hold a 64-hex token",
        ));
    }
    let mut bytes = [0u8; 32];
    rand::fill(&mut bytes);
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| EngineError::internal(format!("cannot create token dir: {e}")))?;
        }
    }
    std::fs::write(p, format!("{token}\n"))
        .map_err(|e| EngineError::internal(format!("cannot write token file: {e}")))?;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| EngineError::internal(format!("cannot chmod token file: {e}")))?;
    Ok(token)
}
