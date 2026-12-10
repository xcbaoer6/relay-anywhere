//! The /stream channel: video frames, cursor, clipboard notices
//! out; input, decode-wait acks and keyframe requests in.
//!
//! Sending runs in its own task behind a latest-wins queue
//! (send_queue): a slow viewer drops stale deltas instead of
//! blocking its own input, frame bursts are paced toward the
//! encoder peak rate, and ping/pong RTT plus decode-wait acks feed
//! the congestion controller (adapt).

use crate::http::Context;
use crate::send_queue::{Outbound, Pacer, SendQueue};
use crate::state::Access;
use futures_util::{SinkExt, StreamExt};
use relay_engine_protocol::{ClientMessage, InputRecord};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::protocol::Message;

pub async fn run_stream(
    ws: tokio_tungstenite::WebSocketStream<TcpStream>,
    ctx: Arc<Context>,
    access: Access,
    claim: bool,
    cursor_position: bool,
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
    let queue = SendQueue::new();

    // Send task: sole owner of the socket sink. Paces frame bytes,
    // writes control messages first, and probes RTT with WS pings
    // (browsers answer pong automatically, tunnels forward both).
    let send_queue = queue.clone();
    let send_state = state.clone();
    let send_task = tokio::spawn(async move {
        let mut pacer = Pacer::new(1_000_000);
        let mut ping = tokio::time::interval(Duration::from_millis(100));
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                outbound = send_queue.next() => {
                    match outbound {
                        Some(Outbound::Control(bytes)) => {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                break;
                            }
                        }
                        Some(Outbound::Frame(bytes)) => {
                            let (_, target_bps, _, _) = *send_state.encoder_facts.lock().unwrap();
                            if target_bps > 0 {
                                pacer.set_rate((target_bps as u64 * 135 / 100) / 8);
                            }
                            let wait = pacer.wait_for(bytes.len(), std::time::Instant::now());
                            if !wait.is_zero() {
                                tokio::time::sleep(wait).await;
                            }
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                _ = ping.tick() => {
                    let now = send_state.adapt_now_ms();
                    if sink.send(Message::Ping(now.to_be_bytes().to_vec().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // First paint from the cached keyframe, then a fresh keyframe
    // behind it: with long GOPs and static-picture skip the cached
    // frame may predate changes this viewer never saw deltas for.
    if let Some(keyframe) = state.latest_keyframe.lock().unwrap().clone() {
        queue.push_frame(keyframe, true);
    }
    if let Some(shape) = state.latest_cursor_shape.lock().unwrap().clone() {
        queue.push_control(shape);
    }
    state.request_keyframe();

    let mut frames = state.frames.subscribe();
    let mut notices = state.notices.subscribe();
    let mut cursor = state.cursor.subscribe();
    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        match ClientMessage::parse(&data) {
                            Ok(ClientMessage::Input { record, .. }) => {
                                if is_owner {
                                    if let Ok(record) = InputRecord::decode(&record) {
                                        ctx.input.apply_nowait(record);
                                    }
                                }
                            }
                            Ok(ClientMessage::Ack { viewer_wait_us, .. }) => {
                                if let Some(wait_us) = viewer_wait_us {
                                    let now = state.adapt_now_ms();
                                    state.adapt.lock().unwrap().on_decode_wait(
                                        now,
                                        Duration::from_micros(wait_us as u64),
                                    );
                                }
                            }
                            Ok(ClientMessage::KeyframeRequest { .. }) => {
                                state.request_keyframe();
                            }
                            Err(_) => {}
                        }
                    }
                    Some(Ok(Message::Pong(payload))) => {
                        if payload.len() == 8 {
                            let sent = u64::from_be_bytes(payload[..8].try_into().unwrap());
                            let now = state.adapt_now_ms();
                            if now >= sent {
                                state.adapt.lock().unwrap().on_rtt(
                                    now,
                                    Duration::from_millis(now - sent),
                                );
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            frame = frames.recv() => {
                match frame {
                    Ok(bytes) => {
                        // NSL1 header flags bit0 marks keyframes.
                        let keyframe = bytes.len() > 7 && bytes[7] & 1 == 1;
                        if queue.push_frame(bytes, keyframe) {
                            state.metrics_dropped_deltas.fetch_add(1, Ordering::Relaxed);
                            state.request_keyframe();
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if let Some(keyframe) = state.latest_keyframe.lock().unwrap().clone() {
                            queue.push_frame(keyframe, true);
                        }
                        state.request_keyframe();
                    }
                    Err(_) => break,
                }
            }
            notice = notices.recv(), if is_owner => {
                match notice {
                    Ok(bytes) => queue.push_control(bytes),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            cursor_msg = cursor.recv() => {
                match cursor_msg {
                    Ok(bytes) => {
                        // Type 9 is cursor position: opt-in only,
                        // and never echoed to the claim owner (their
                        // local CSS cursor already shows it; an
                        // overlay on top would double the pointer).
                        if bytes.len() > 5 && bytes[5] == 9 && (!cursor_position || is_owner) {
                            continue;
                        }
                        queue.push_control(bytes);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        }
    }
    queue.close();
    send_task.abort();
    if is_owner {
        let mut owner = state.claim_owner.lock().unwrap();
        if *owner == Some(connection) {
            *owner = None;
        }
        ctx.input.apply_nowait(InputRecord::ReleaseAll);
    }
}

