//! WebSocket channels: /stream (video + input for the claim owner),
//! /control (request/response input), /audio (extension channel).
//!
//! Authentication rides the WebSocket subprotocol list exactly as
//! the portal sends it: ["nsl1", "bearer.<token>"]. The negotiated
//! subprotocol is "nsl1".

use crate::http::Context;
use crate::request::{respond_json, Request};
use crate::state::Access;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use relay_engine_ports::Codec;
use relay_engine_protocol::{ClientMessage, InputRecord, ServerMessage};
use sha1::{Digest, Sha1};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::protocol::{Message, Role};
use tokio_tungstenite::WebSocketStream;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

pub async fn handle(mut socket: TcpStream, request: Request, ctx: Arc<Context>) {
    let path = request.path().to_string();
    let query = request.query().to_string();
    let protocols = request
        .header("sec-websocket-protocol")
        .unwrap_or("")
        .to_string();
    let token = protocols
        .split(',')
        .map(|p| p.trim())
        .find_map(|p| p.strip_prefix("bearer."))
        .map(|s| s.to_string());
    let access = token.as_deref().and_then(|t| ctx.state.authenticate(t));
    let Some(access) = access else {
        respond_json(&mut socket, 401, serde_json::json!({ "error": "unauthorized" })).await;
        return;
    };
    // The HTTP layer already consumed the upgrade request, so the
    // handshake is completed here by hand (RFC 6455 §4.2.2) and the
    // socket is then wrapped as an established server WebSocket.
    let Some(key) = request.header("sec-websocket-key").map(|s| s.to_string()) else {
        respond_json(&mut socket, 400, serde_json::json!({ "error": "missing_websocket_key" })).await;
        return;
    };
    let mut hasher = Sha1::new();
    hasher.update(key.as_bytes());
    hasher.update(WS_GUID.as_bytes());
    let accept = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\nsec-websocket-protocol: nsl1\r\n\r\n"
    );
    if socket.write_all(response.as_bytes()).await.is_err() {
        return;
    }
    let ws = WebSocketStream::from_raw_socket(socket, Role::Server, None).await;
    match path.as_str() {
        "/stream" => {
            let claim = query.contains("take=1");
            // Codec negotiation: a viewer that can decode HEVC (or
            // one that cannot and needs the engine off HEVC) names
            // its choice; the capture worker performs the switch.
            let negotiated = query
                .split('&')
                .find_map(|kv| kv.strip_prefix("codec="))
                .and_then(Codec::parse);
            if let Some(codec) = negotiated {
                ctx.state.request_codec(codec);
            }
            run_stream(ws, ctx, access, claim).await;
        }
        "/control" => {
            if access == Access::Watch {
                return;
            }
            run_control(ws, ctx).await;
        }
        "/audio" => {
            if !ctx.audio_enabled {
                return;
            }
            run_audio(ws, ctx).await;
        }
        "/files" => {
            if !matches!(access, Access::Control | Access::Full) || ctx.files.is_none() {
                return;
            }
            crate::files_channel::run_files(ws, ctx).await;
        }
        _ => {}
    }
}

async fn run_stream(
    ws: tokio_tungstenite::WebSocketStream<TcpStream>,
    ctx: Arc<Context>,
    access: Access,
    claim: bool,
) {
    let state = ctx.state.clone();
    let connection = state.connection_id();
    let is_owner = if claim && access != Access::Watch {
        let mut owner = state.claim_owner.lock().unwrap();
        if owner.is_none() {
            *owner = Some(connection);
            true
        } else {
            false
        }
    } else {
        false
    };
    let (mut sink, mut stream) = ws.split();
    let initial_keyframe = state.latest_keyframe.lock().unwrap().clone();
    if let Some(keyframe) = initial_keyframe {
        let _ = sink.send(Message::Binary(keyframe.into())).await;
    }
    let mut frames = state.frames.subscribe();
    let mut notices = state.notices.subscribe();
    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        if let Ok(ClientMessage::Input { record, .. }) = ClientMessage::parse(&data) {
                            if is_owner {
                                if let Ok(record) = InputRecord::decode(&record) {
                                    ctx.input.apply_nowait(record);
                                }
                            }
                        }
                        // Acks are pacing hints; nothing to do with them.
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            frame = frames.recv() => {
                match frame {
                    Ok(bytes) => {
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let keyframe = state.latest_keyframe.lock().unwrap().clone();
                        if let Some(keyframe) = keyframe {
                            let _ = sink.send(Message::Binary(keyframe.into())).await;
                        }
                    }
                    Err(_) => break,
                }
            }
            notice = notices.recv(), if is_owner => {
                match notice {
                    Ok(bytes) => {
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        }
    }
    if is_owner {
        let mut owner = state.claim_owner.lock().unwrap();
        if *owner == Some(connection) {
            *owner = None;
        }
        ctx.input.apply_nowait(InputRecord::ReleaseAll);
    }
}

async fn run_control(ws: tokio_tungstenite::WebSocketStream<TcpStream>, ctx: Arc<Context>) {
    let state = ctx.state.clone();
    let (mut sink, mut stream) = ws.split();
    let (w, h) = *state.geometry.lock().unwrap();
    let ready = ServerMessage::ControlReady {
        generation: state.generation.load(Ordering::Relaxed),
        width: w as u16,
        height: h as u16,
    };
    if sink.send(Message::Binary(ready.encode().into())).await.is_err() {
        return;
    }
    while let Some(incoming) = stream.next().await {
        match incoming {
            Ok(Message::Binary(data)) => {
                if let Ok(ClientMessage::Input { generation, sequence, record }) =
                    ClientMessage::parse(&data)
                {
                    let status = match InputRecord::decode(&record) {
                        Ok(record) => ctx.input.apply(record).await,
                        Err(_) => 1,
                    };
                    let response = ServerMessage::InputResponse {
                        generation,
                        sequence,
                        status,
                    };
                    if sink.send(Message::Binary(response.encode().into())).await.is_err() {
                        return;
                    }
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    ctx.input.apply_nowait(InputRecord::ReleaseAll);
}

async fn run_audio(ws: tokio_tungstenite::WebSocketStream<TcpStream>, ctx: Arc<Context>) {
    let (mut sink, mut stream) = ws.split();
    let mut frames = ctx.state.audio_frames.subscribe();
    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            frame = frames.recv() => {
                match frame {
                    Ok(bytes) => {
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        }
    }
}
