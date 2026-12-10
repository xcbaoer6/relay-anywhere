//! The /files WebSocket channel: viewer uploads land in the
//! engine's file store, and files already in the store can be
//! downloaded back. Framing is the RFL1 extension format from the
//! protocol crate; NSL1 itself is untouched.
//!
//! One connection may run transfers serially, but only one upload
//! may be active at a time. Uploads are accumulated in memory —
//! bounded by the store's configured cap — and are only stored
//! after the received length and SHA-256 match the sender's End
//! frame, so a failed transfer never leaves a partial file behind.

use crate::http::Context;
use futures_util::{SinkExt, StreamExt};
use relay_engine_protocol::files::{
    FileFrame, KIND_CHUNK, KIND_DONE, KIND_DOWNLOAD_REQUEST, KIND_END, KIND_ERROR,
    KIND_META_DOWNLOAD, KIND_META_UPLOAD, KIND_PROGRESS, MAX_CHUNK_BYTES,
};
use relay_engine_ports::FileStore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

type Sink = futures_util::stream::SplitSink<WebSocketStream<TcpStream>, Message>;

struct Upload {
    id: u32,
    name: String,
    size: u64,
    data: Vec<u8>,
}

async fn send_frame(sink: &mut Sink, frame: FileFrame) -> bool {
    sink.send(Message::Binary(frame.encode().into())).await.is_ok()
}

async fn send_error(sink: &mut Sink, transfer_id: u32, error: &str, detail: String) -> bool {
    let payload = json!({ "error": error, "detail": detail }).to_string().into_bytes();
    send_frame(sink, FileFrame::new(KIND_ERROR, transfer_id, payload)).await
}

fn json_payload(frame: &FileFrame) -> Option<Value> {
    serde_json::from_slice(&frame.payload).ok()
}

fn name_and_size(value: &Value) -> Option<(String, u64)> {
    let name = value.get("name")?.as_str()?.to_string();
    let size = value.get("size")?.as_u64()?;
    Some((name, size))
}

pub async fn run_files(ws: WebSocketStream<TcpStream>, ctx: Arc<Context>) {
    let Some(store) = ctx.files.clone() else {
        return;
    };
    let max_bytes = store.lock().unwrap().max_bytes();
    let (mut sink, mut stream) = ws.split();
    let mut upload: Option<Upload> = None;

    while let Some(incoming) = stream.next().await {
        let Ok(Message::Binary(data)) = incoming else {
            match incoming {
                Ok(Message::Close(_)) | Err(_) => break,
                _ => continue,
            }
        };
        let frame = match FileFrame::parse(&data) {
            Ok(frame) => frame,
            Err(detail) => {
                if !send_error(&mut sink, 0, "protocol", detail.to_string()).await {
                    break;
                }
                continue;
            }
        };

        match frame.kind {
            KIND_META_UPLOAD => {
                if upload.is_some() {
                    if !send_error(&mut sink, frame.transfer_id, "busy", "an upload is already active".into()).await {
                        break;
                    }
                    continue;
                };
                let Some(value) = json_payload(&frame) else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "invalid upload metadata".into()).await {
                        break;
                    }
                    continue;
                };
                let Some((name, size)) = name_and_size(&value) else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "upload metadata needs name and size".into()).await {
                        break;
                    }
                    continue;
                };
                if frame.total != 0 && frame.total != size {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "metadata size mismatch".into()).await {
                        break;
                    }
                    continue;
                }
                if size > max_bytes {
                    if !send_error(&mut sink, frame.transfer_id, "too_large", format!("file is {size} bytes, cap is {max_bytes}")).await {
                        break;
                    }
                    continue;
                };
                let valid = store.lock().unwrap().validate_name(&name);
                if let Err(e) = valid {
                    if !send_error(&mut sink, frame.transfer_id, e.kind, e.message).await {
                        break;
                    }
                    continue;
                }
                upload = Some(Upload {
                    id: frame.transfer_id,
                    name,
                    size,
                    data: Vec::with_capacity(size as usize),
                });
            }
            KIND_CHUNK => {
                let Some(active) = upload.as_mut() else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "chunk without an upload".into()).await {
                        break;
                    }
                    continue;
                };
                if active.id != frame.transfer_id || frame.payload.len() > MAX_CHUNK_BYTES {
                    upload = None;
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "chunk does not belong to the active upload".into()).await {
                        break;
                    }
                    continue;
                };
                let received = active.data.len() as u64 + frame.payload.len() as u64;
                if received > active.size {
                    let id = active.id;
                    upload = None;
                    if !send_error(&mut sink, id, "protocol", "received more bytes than declared".into()).await {
                        break;
                    }
                    continue;
                }
                active.data.extend_from_slice(&frame.payload);
                let progress = FileFrame {
                    kind: KIND_PROGRESS,
                    transfer_id: active.id,
                    total: received,
                    payload: received.to_be_bytes().to_vec(),
                };
                if !send_frame(&mut sink, progress).await {
                    break;
                }
            }
            KIND_END => {
                let Some(active) = upload.take() else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "end without an upload".into()).await {
                        break;
                    }
                    continue;
                };
                if active.id != frame.transfer_id || frame.payload.len() != 32 {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "invalid end frame".into()).await {
                        break;
                    }
                    continue;
                }
                if active.data.len() as u64 != active.size {
                    if !send_error(&mut sink, active.id, "protocol", "received length does not match the declared size".into()).await {
                        break;
                    }
                    continue;
                };
                let digest = Sha256::digest(&active.data);
                if digest.as_slice() != frame.payload.as_slice() {
                    if !send_error(&mut sink, active.id, "checksum", "SHA-256 does not match the received bytes".into()).await {
                        break;
                    }
                    continue;
                };
                let stored = store.lock().unwrap().store(&active.name, &active.data);
                match stored {
                    Ok(()) => {
                        let payload = json!({ "name": active.name, "size": active.size })
                            .to_string()
                            .into_bytes();
                        let done = FileFrame::meta(KIND_DONE, active.id, active.size, payload);
                        if !send_frame(&mut sink, done).await {
                            break;
                        }
                    }
                    Err(e) => {
                        if !send_error(&mut sink, active.id, e.kind, e.message).await {
                            break;
                        }
                    }
                }
            }
            KIND_DOWNLOAD_REQUEST => {
                if upload.is_some() {
                    if !send_error(&mut sink, frame.transfer_id, "busy", "an upload is already active".into()).await {
                        break;
                    }
                    continue;
                };
                let Some(value) = json_payload(&frame) else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "invalid download request".into()).await {
                        break;
                    }
                    continue;
                };
                let Some(name) = value.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
                    if !send_error(&mut sink, frame.transfer_id, "protocol", "download request needs a name".into()).await {
                        break;
                    }
                    continue;
                };
                let loaded = store.lock().unwrap().load(&name);
                let data = match loaded {
                    Ok(data) => data,
                    Err(e) => {
                        if !send_error(&mut sink, frame.transfer_id, e.kind, e.message).await {
                            break;
                        }
                        continue;
                    }
                };
                let size = data.len() as u64;
                let meta = FileFrame::meta(
                    KIND_META_DOWNLOAD,
                    frame.transfer_id,
                    size,
                    json!({ "name": name, "size": size }).to_string().into_bytes(),
                );
                if !send_frame(&mut sink, meta).await {
                    break;
                }
                let mut failed = false;
                for chunk in data.chunks(MAX_CHUNK_BYTES) {
                    let part = FileFrame::new(KIND_CHUNK, frame.transfer_id, chunk.to_vec());
                    if !send_frame(&mut sink, part).await {
                        failed = true;
                        break;
                    }
                }
                if failed {
                    break;
                }
                let digest = Sha256::digest(&data);
                let end = FileFrame::new(KIND_END, frame.transfer_id, digest.to_vec());
                if !send_frame(&mut sink, end).await {
                    break;
                }
            }
            _ => {
                if !send_error(&mut sink, frame.transfer_id, "protocol", "unexpected file frame kind".into()).await {
                    break;
                }
            }
        }
    }
}
