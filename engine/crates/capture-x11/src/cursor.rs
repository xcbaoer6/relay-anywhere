//! Cursor source: shape + position from XFixes.
//!
//! The streamed frames carry no cursor (XShm grabs the framebuffer),
//! so the pointer travels out of band: shape pixels when the shape
//! changes (the X server's cursor serial says so), position on every
//! poll. Viewers render the shape as their local CSS cursor — the
//! pointer then moves at hand speed, not frame speed — and draw an
//! overlay at the broadcast position so watchers can see where an
//! agent is pointing.

use crate::connection::XDisplay;
use relay_engine_ports::{CursorShape, CursorState};
use std::time::{Duration, Instant};
use x11rb::protocol::xfixes::ConnectionExt as _;

/// Failed negotiation retries at most this often: cursor polls run
/// at frame rate, and a display without XFixes must not be asked
/// thirty times a second — but a transient failure must recover
/// without a process restart.
const NEGOTIATION_RETRY: Duration = Duration::from_secs(1);

/// Whether a negotiation attempt is due on this connection.
fn negotiation_due(negotiated: bool, last_attempt: Option<Instant>, now: Instant) -> bool {
    !negotiated
        && last_attempt
            .map(|t| now.duration_since(t) >= NEGOTIATION_RETRY)
            .unwrap_or(true)
}

impl XDisplay {
    /// Current cursor shape and root-space position, or None when
    /// XFixes is unavailable on this display.
    pub fn cursor_state(&mut self) -> Option<CursorState> {
        // XFixes requires version negotiation before other requests,
        // on this connection. Failure is remembered only as a
        // throttled retry, never as a permanent verdict.
        if negotiation_due(
            self.xfixes_negotiated,
            self.xfixes_last_attempt,
            Instant::now(),
        ) {
            self.xfixes_last_attempt = Some(Instant::now());
            self.xfixes_negotiated = self
                .conn
                .xfixes_query_version(5, 0)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .is_some();
        }
        if !self.xfixes_negotiated {
            return None;
        }
        let reply = self
            .conn
            .xfixes_get_cursor_image()
            .ok()?
            .reply()
            .ok()?;
        if reply.width == 0 || reply.height == 0 || reply.width > 256 || reply.height > 256 {
            return None;
        }
        // XFixes pixels are premultiplied ARGB32. The wire format is
        // non-premultiplied RGBA (what the viewer's ImageData and CSS
        // cursor expect), so un-premultiply while converting.
        let mut rgba = Vec::with_capacity(reply.cursor_image.len() * 4);
        for px in &reply.cursor_image {
            let a = (px >> 24) as u8;
            let (mut r, mut g, mut b) = ((px >> 16) as u8, (px >> 8) as u8, *px as u8);
            if a == 0 {
                r = 0;
                g = 0;
                b = 0;
            } else if a != 255 {
                let un = |c: u8| ((c as u32 * 255) / a as u32).min(255) as u8;
                r = un(r);
                g = un(g);
                b = un(b);
            }
            rgba.extend_from_slice(&[r, g, b, a]);
        }
        Some(CursorState {
            x: reply.x as i32,
            y: reply.y as i32,
            serial: reply.cursor_serial,
            shape: CursorShape {
                width: reply.width as u32,
                height: reply.height as u32,
                hot_x: reply.xhot as u32,
                hot_y: reply.yhot as u32,
                rgba,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiation_is_per_connection_and_retries_after_failure() {
        let t0 = Instant::now();
        // Fresh connection (e.g. after a retarget): must negotiate,
        // whatever any previous connection did.
        assert!(negotiation_due(false, None, t0));
        // Negotiated: never again on this connection.
        assert!(!negotiation_due(true, Some(t0), t0 + Duration::from_secs(60)));
        // Failed: throttled, but retryable — not a life sentence.
        assert!(!negotiation_due(false, Some(t0), t0 + Duration::from_millis(100)));
        assert!(negotiation_due(false, Some(t0), t0 + NEGOTIATION_RETRY));
    }
}
