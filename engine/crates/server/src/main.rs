//! relay-engine daemon entry point: the composition root.
//!
//! Builds the configured adapters (capture target, input backend,
//! clipboard, audio), starts the workers, and serves the host
//! surface. Which engine a session uses is decided by the session's
//! engine address on the portal side; this daemon is a drop-in
//! alternative to the upstream engine, never a patch on it.

mod adapt;
mod change_detect;
mod config;
mod encode_worker;
mod files_channel;
mod http;
mod keyframe_gate;
mod media;
mod png;
mod request;
mod send_queue;
mod state;
mod stream;
mod workers;
mod ws;

use config::Config;
use relay_engine_audio_pulse::PulseAudioSource;
use relay_engine_capture_x11::{FullscreenCapturer, VirtualDisplay, WindowCapturer};
use relay_engine_clipboard_x11::X11Clipboard;
use relay_engine_files_fs::FsFileStore;
use relay_engine_input_linux::{UinputInput, XTestInput};
use relay_engine_ports::{AudioSource, Capturer, EngineError, InputSink};
use state::State;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn fail(message: &str) -> ! {
    eprintln!("relay-engine: {message}");
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let config_path = args
        .windows(2)
        .find(|w| w[0] == "--config")
        .map(|w| w[1].clone())
        .or_else(|| std::env::var("RELAY_ENGINE_CONFIG").ok());
    let config = match Config::load(config_path.as_deref()) {
        Ok(c) => c,
        Err(e) => fail(&e.message),
    };
    let codec = match config.codec() {
        Ok(c) => c,
        Err(e) => fail(&e.message),
    };
    let token = match config::load_or_create_token(&config.token_file) {
        Ok(t) => t,
        Err(e) => fail(&e.message),
    };
    let state = State::new(token);
    {
        let mut target = state.capture_target.lock().unwrap();
        *target = match config.capture.target.as_str() {
            "window" => ("window".to_string(), config.capture.window_id),
            "virtual" => ("virtual".to_string(), None),
            _ => ("fullscreen".to_string(), None),
        };
    }

    // ---- capture target + the display the other adapters attach to
    let mut window_viewport: Option<(i32, i32, u32, u32)> = None;
    let (capturer, display): (Box<dyn Capturer>, Option<String>) = match config.capture.target.as_str() {
        "fullscreen" => (
            Box::new(
                FullscreenCapturer::connect(config.display.as_deref())
                    .unwrap_or_else(|e| fail(&format!("fullscreen capture: {}", e.message))),
            ),
            config.display.clone(),
        ),
        "window" => {
            let cap = WindowCapturer::connect(
                config.display.as_deref(),
                config.capture.window_id,
                config.capture.window_title.as_deref(),
            )
            .unwrap_or_else(|e| fail(&format!("window capture: {}", e.message)));
            window_viewport = cap.viewport().ok();
            (Box::new(cap), config.display.clone())
        }
        "virtual" => {
            let vd = VirtualDisplay::start(
                config.capture.virtual_width,
                config.capture.virtual_height,
                None,
            )
            .unwrap_or_else(|e| fail(&format!("virtual display: {}", e.message)));
            let name = vd.display_name.clone();
            // VirtualDisplay is itself the capturer and owns the X
            // server process for as long as it lives.
            (Box::new(vd) as Box<dyn Capturer>, Some(name))
        }
        other => fail(&format!("unknown capture target {other:?} (fullscreen|window|virtual)")),
    };

    if let Some(viewport) = window_viewport {
        *state.input_viewport.lock().unwrap() = Some(viewport);
    }

    // ---- input sink
    let sink: Box<dyn InputSink> = match config.input.backend.as_str() {
        "xtest" => {
            let mut input = XTestInput::connect(display.as_deref())
                .unwrap_or_else(|e| fail(&format!("xtest input: {}", e.message)));
            input.share_viewport(state.input_viewport.clone());
            Box::new(input)
        }
        "uinput" => Box::new(
            UinputInput::new().unwrap_or_else(|e| fail(&format!("uinput input: {}", e.message))),
        ),
        other => fail(&format!("unknown input backend {other:?} (xtest|uinput)")),
    };
    let input = workers::spawn_input(state.clone(), sink);

    // ---- clipboard (optional: without X the endpoints report
    // clipboard_unavailable and everything else keeps working)
    let clipboard = match X11Clipboard::connect(display.as_deref()) {
        Ok(clip) => Some(clip),
        Err(e) => {
            eprintln!("relay-engine: clipboard unavailable: {}", e.message);
            None
        }
    };

    let backend = relay_engine_ports::EncoderBackend::parse(&config.capture.encoder)
        .unwrap_or_else(|| fail(&format!("unknown encoder {:?} (auto|software|vaapi|nvenc|qsv)", config.capture.encoder)));
    workers::spawn_capture(
        state.clone(),
        capturer,
        codec,
        encode_worker::EncodeSettings {
            fps: config.capture.fps,
            bitrate_kbps: config.capture.bitrate_kbps,
            backend,
        },
        clipboard.clone(),
        display.clone(),
    );

    // ---- file store (optional, same degradation rule: without it
    // the /files channel stays closed and capabilities say so)
    let files = if config.files.enabled {
        match FsFileStore::open(PathBuf::from(&config.files.work_dir), config.files.max_bytes) {
            Ok(store) => Some(Arc::new(Mutex::new(store))),
            Err(e) => {
                eprintln!("relay-engine: file store unavailable: {}", e.message);
                None
            }
        }
    } else {
        None
    };

    // ---- audio (optional, same degradation rule)
    let mut audio_enabled = false;
    if config.audio.enabled {
        let source: Result<Box<dyn AudioSource>, EngineError> = match &config.audio.application {
            Some(app) => PulseAudioSource::application(app).map(|s| Box::new(s) as Box<dyn AudioSource>),
            None => PulseAudioSource::default_output().map(|s| Box::new(s) as Box<dyn AudioSource>),
        };
        match source {
            Ok(source) => {
                workers::spawn_audio(state.clone(), source);
                audio_enabled = true;
            }
            Err(e) => eprintln!("relay-engine: audio unavailable: {}", e.message),
        }
    }

    let ctx = Arc::new(http::Context {
        state: state.clone(),
        input,
        clipboard,
        files,
        display: display.clone(),
        audio_enabled,
    });

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let listen = config.listen.clone();
    let token_file = config.token_file.clone();
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(&listen)
            .await
            .unwrap_or_else(|e| fail(&format!("cannot listen on {listen}: {e}")));
        println!(
            "relay-engine {} listening on {} (token file: {})",
            state::ENGINE_VERSION,
            listen,
            token_file
        );
        http::serve(listener, ctx).await;
    });
}
