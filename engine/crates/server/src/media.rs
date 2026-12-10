//! HTTP handlers for the engine's extension media surface:
//! clipboard images (PNG both ways) and runtime capture retarget.
//! Kept apart from http.rs so the baseline capability routes stay
//! readable; these handlers share its request/response helpers.

use crate::http::Context;
use crate::request::{respond_bytes, respond_json, Request};
use crate::state::CaptureCommand;
use relay_engine_ports::ClipboardStore;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::net::TcpStream;

/// Clipboard images are capped at the same 8 MiB the viewer's local
/// clipboard handling accepts (src/core/clipboard/image.ts).
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

pub fn is_png(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_SIGNATURE.len() && bytes[..PNG_SIGNATURE.len()] == PNG_SIGNATURE
}

pub async fn get_clipboard_image(socket: &mut TcpStream, ctx: &Arc<Context>) {
    let Some(clip) = ctx.clipboard.clone() else {
        respond_json(socket, 503, json!({ "error": "clipboard_unavailable" })).await;
        return;
    };
    let mut clip = clip;
    match clip.read_image() {
        Ok(Some(png)) => respond_bytes(socket, 200, "image/png", &png).await,
        Ok(None) => {
            respond_json(socket, 404, json!({ "error": "no_image" })).await;
        }
        Err(e) => {
            respond_json(socket, 503, json!({ "error": "clipboard_unavailable", "detail": e.message })).await;
        }
    }
}

pub async fn post_clipboard_image(socket: &mut TcpStream, ctx: &Arc<Context>, request: &Request) {
    let content_type = request.header("content-type").unwrap_or("");
    if !content_type.starts_with("image/png") {
        respond_json(socket, 400, json!({ "error": "invalid_image", "detail": "content type must be image/png" })).await;
        return;
    }
    if request.body.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        respond_json(socket, 400, json!({ "error": "too_large", "detail": "clipboard image exceeds the 8 MiB cap" })).await;
        return;
    }
    if !is_png(&request.body) {
        respond_json(socket, 400, json!({ "error": "invalid_image", "detail": "body is not a PNG" })).await;
        return;
    }
    let Some(clip) = ctx.clipboard.clone() else {
        respond_json(socket, 503, json!({ "error": "clipboard_unavailable" })).await;
        return;
    };
    let mut clip = clip;
    match clip.write_image(&request.body) {
        Ok(()) => respond_json(socket, 200, json!({ "ok": true })).await,
        Err(e) => {
            respond_json(socket, 503, json!({ "error": "clipboard_unavailable", "detail": e.message })).await;
        }
    }
}

/// Queue a capture retarget. The capture worker performs it on its
/// next loop turn; /capabilities reports the target actually in
/// force, so callers confirm the switch there rather than here.
pub async fn post_capture_target(socket: &mut TcpStream, ctx: &Arc<Context>, request: &Request) {
    let parsed: std::result::Result<Value, _> = serde_json::from_slice(&request.body);
    let command = parsed.ok().and_then(|value| {
        match value.get("target")?.as_str()? {
            "fullscreen" => Some(CaptureCommand::Fullscreen),
            "window" => {
                let id = value.get("windowId")?.as_u64()?;
                if id == 0 || id > u32::MAX as u64 {
                    return None;
                }
                Some(CaptureCommand::Window(id as u32))
            }
            _ => None,
        }
    });
    let Some(command) = command else {
        respond_json(socket, 400, json!({ "error": "invalid_capture_target" })).await;
        return;
    };
    ctx.state.request_capture(command);
    respond_json(socket, 200, json!({ "accepted": true })).await;
}
