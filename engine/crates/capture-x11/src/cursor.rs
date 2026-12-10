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
use x11rb::protocol::xfixes::ConnectionExt as _;

impl XDisplay {
    /// Current cursor shape and root-space position, or None when
    /// XFixes is unavailable on this display.
    pub fn cursor_state(&self) -> Option<CursorState> {
        // XFixes requires version negotiation before other requests.
        use std::sync::atomic::{AtomicBool, Ordering};
        static NEGOTIATED: AtomicBool = AtomicBool::new(false);
        if !NEGOTIATED.swap(true, Ordering::Relaxed) {
            let _ = self
                .conn
                .xfixes_query_version(5, 0)
                .ok()?
                .reply()
                .ok()?;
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
