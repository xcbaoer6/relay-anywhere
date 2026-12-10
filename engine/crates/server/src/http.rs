//! Minimal HTTP/1.1 surface on tokio: the capability endpoints the
//! portal probes, plus WebSocket upgrade hand-off. One request per
//! connection (`connection: close`) — the portal's probes and the
//! WebSocket channels are the whole surface, so no keep-alive
//! machinery is warranted.

use crate::request::{read_request, respond_bytes, respond_json};
use crate::state::{Access, SharedState, ENGINE_VERSION};
use crate::workers::InputHandle;
use relay_engine_capture_x11::X11WindowLister;
use relay_engine_clipboard_x11::X11Clipboard;
use relay_engine_files_fs::FsFileStore;
use relay_engine_ports::{ClipboardStore, FileStore, WindowLister};
use relay_engine_protocol::InputRecord;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, TcpStream};

pub struct Context {
    pub state: SharedState,
    pub input: InputHandle,
    pub clipboard: Option<X11Clipboard>,
    pub files: Option<Arc<Mutex<FsFileStore>>>,
    pub display: Option<String>,
    pub audio_enabled: bool,
}

pub async fn serve(listener: TcpListener, ctx: Arc<Context>) {
    loop {
        let Ok((socket, _)) = listener.accept().await else {
            continue;
        };
        let ctx = ctx.clone();
        tokio::spawn(async move {
            handle_connection(socket, ctx).await;
        });
    }
}

async fn handle_connection(mut socket: TcpStream, ctx: Arc<Context>) {
    let Some(request) = read_request(&mut socket).await else {
        return;
    };
    let state = ctx.state.clone();
    let path = request.path().to_string();
    let is_upgrade = request
        .header("upgrade")
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if is_upgrade && matches!(path.as_str(), "/stream" | "/control" | "/audio" | "/files") {
        crate::ws::handle(socket, request, ctx).await;
        return;
    }
    let access = request.bearer().and_then(|t| state.authenticate(t));
    match (request.method.as_str(), path.as_str()) {
        ("GET", "/health") => {
            respond_json(&mut socket, 200, json!({ "ok": true, "version": ENGINE_VERSION })).await;
        }
        ("GET", "/capabilities") => {
            let Some(_) = access else {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            };
            let (width, height) = *state.geometry.lock().unwrap();
            let backend = *state.backend.lock().unwrap();
            let codec = state.codec_active.lock().unwrap().name();
            let (target, window_id) = state.capture_target.lock().unwrap().clone();
            let files_max = ctx.files.as_ref().map(|store| store.lock().unwrap().max_bytes());
            let (encoder, bitrate_bps, fps, adapt_level) = *state.encoder_facts.lock().unwrap();
            respond_json(
                &mut socket,
                200,
                json!({
                    "width": width,
                    "height": height,
                    "backend": backend,
                    "wayland": state.wayland,
                    "engine": "relay-engine",
                    "version": ENGINE_VERSION,
                    "audio": ctx.audio_enabled,
                    "codec": codec,
                    "codecs": ["h264", "hevc"],
                    "files": files_max.is_some(),
                    "filesMaxBytes": files_max,
                    "clipboardImage": ctx.clipboard.is_some(),
                    "target": target,
                    "windowId": window_id,
                    "encoder": encoder,
                    "bitrateBps": bitrate_bps,
                    "fps": fps,
                    "adaptLevel": adapt_level,
                }),
            )
            .await;
        }
        ("GET", "/screenshot.png") => {
            let Some(_) = access else {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            };
            let still = state.latest_still.lock().unwrap().clone();
            match still {
                Some(frame) => match crate::png::encode_png(&frame) {
                    Ok(png) => respond_bytes(&mut socket, 200, "image/png", &png).await,
                    Err(e) => {
                        respond_json(&mut socket, 503, json!({ "error": "screenshot_unavailable", "detail": e.message })).await
                    }
                },
                None => {
                    respond_json(&mut socket, 503, json!({ "error": "screenshot_unavailable" })).await;
                }
            }
        }
        ("GET", "/metrics") => {
            if access != Some(Access::Full) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            respond_json(
                &mut socket,
                200,
                json!({
                    "frames": state.metrics_frames.load(Ordering::Relaxed),
                    "keyframes": state.metrics_keyframes.load(Ordering::Relaxed),
                    "inputs": state.metrics_inputs.load(Ordering::Relaxed),
                    "generation": state.generation.load(Ordering::Relaxed),
                    "droppedDeltas": state.metrics_dropped_deltas.load(Ordering::Relaxed),
                    "adaptLevel": state.adapt.lock().unwrap().level(),
                }),
            )
            .await;
        }
        ("GET", "/windows") => {
            if access != Some(Access::Full) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            match X11WindowLister::connect(ctx.display.as_deref())
                .and_then(|mut l| l.list_windows())
            {
                Ok(windows) => {
                    let list: Vec<Value> = windows
                        .iter()
                        .map(|w| {
                            json!({
                                "id": w.id, "title": w.title, "x": w.x, "y": w.y,
                                "width": w.width, "height": w.height
                            })
                        })
                        .collect();
                    respond_json(&mut socket, 200, json!({ "windows": list })).await;
                }
                Err(e) => {
                    respond_json(&mut socket, 503, json!({ "error": "windows_unavailable", "detail": e.message })).await;
                }
            }
        }
        ("POST", "/input") => {
            if !matches!(access, Some(Access::Control) | Some(Access::Full)) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            match InputRecord::decode_batch(&request.body) {
                Ok(records) => {
                    let mut applied = true;
                    for record in records {
                        if ctx.input.apply(record).await != 0 {
                            applied = false;
                        }
                    }
                    respond_json(&mut socket, 200, json!({ "applied": applied })).await;
                }
                Err(_) => {
                    respond_json(&mut socket, 400, json!({ "error": "invalid_input_batch" })).await;
                }
            }
        }
        ("GET", "/clipboard") => {
            if !matches!(access, Some(Access::Control) | Some(Access::Full)) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            match ctx.clipboard.clone() {
                Some(mut clip) => match clip.read_text() {
                    Ok(text) => respond_json(&mut socket, 200, json!({ "text": text })).await,
                    Err(e) => {
                        respond_json(&mut socket, 503, json!({ "error": "clipboard_unavailable", "detail": e.message })).await
                    }
                },
                None => {
                    respond_json(&mut socket, 503, json!({ "error": "clipboard_unavailable" })).await;
                }
            }
        }
        ("POST", "/clipboard") => {
            if !matches!(access, Some(Access::Control) | Some(Access::Full)) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            let parsed: std::result::Result<Value, _> = serde_json::from_slice(&request.body);
            let text = parsed
                .ok()
                .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(|s| s.to_string()));
            let Some(text) = text else {
                respond_json(&mut socket, 400, json!({ "error": "invalid_clipboard_body" })).await;
                return;
            };
            match ctx.clipboard.clone() {
                Some(mut clip) => match clip.write_text(&text) {
                    Ok(()) => respond_json(&mut socket, 200, json!({ "ok": true })).await,
                    Err(e) => {
                        respond_json(&mut socket, 503, json!({ "error": "clipboard_unavailable", "detail": e.message })).await
                    }
                },
                None => {
                    respond_json(&mut socket, 503, json!({ "error": "clipboard_unavailable" })).await;
                }
            }
        }
        ("GET", "/clipboard/image") => {
            if !matches!(access, Some(Access::Control) | Some(Access::Full)) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            crate::media::get_clipboard_image(&mut socket, &ctx).await;
        }
        ("POST", "/clipboard/image") => {
            if !matches!(access, Some(Access::Control) | Some(Access::Full)) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            crate::media::post_clipboard_image(&mut socket, &ctx, &request).await;
        }
        ("POST", "/capture/target") => {
            if access != Some(Access::Full) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            crate::media::post_capture_target(&mut socket, &ctx, &request).await;
        }
        ("POST", p) if p.starts_with("/grants/") => {
            if access != Some(Access::Full) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            let scope = p.trim_start_matches("/grants/");
            let ttl = request
                .query()
                .split('&')
                .find_map(|kv| kv.strip_prefix("ttl="))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            match state.create_grant(scope, ttl) {
                Some((id, token, expires)) => {
                    state.note_grant_digest(&id, &token);
                    respond_json(
                        &mut socket,
                        200,
                        json!({ "id": id, "token": token, "scope": scope, "expiresAt": expires }),
                    )
                    .await;
                }
                None => {
                    respond_json(&mut socket, 400, json!({ "error": "invalid_grant" })).await;
                }
            }
        }
        ("DELETE", p) if p.starts_with("/grants/") => {
            if access != Some(Access::Full) {
                respond_json(&mut socket, 401, json!({ "error": "unauthorized" })).await;
                return;
            }
            let id = p.trim_start_matches("/grants/");
            let revoked = state.revoke_grant(id);
            respond_json(&mut socket, 200, json!({ "revoked": revoked })).await;
        }
        _ => {
            respond_json(&mut socket, 404, json!({ "error": "not_found" })).await;
        }
    }
}
