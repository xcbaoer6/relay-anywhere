//! Single-window capture.
//!
//! Preferred path: XComposite redirects the window's rendering into a
//! pixmap, so the capturer reads the window's own pixels even while it
//! is occluded or on another workspace. Fallback: crop the root window
//! at the window's geometry (occluded regions then show whatever is on
//! top — the server reports the fallback in its backend name).

use crate::connection::XDisplay;
use relay_engine_ports::{Capturer, EngineError, RawFrame, Result, WindowInfo, WindowLister};
use x11rb::connection::Connection;
use x11rb::protocol::composite::{ConnectionExt as _, Redirect};
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, Window};

pub struct WindowCapturer {
    disp: XDisplay,
    window: Window,
    composite: bool,
    width: u32,
    height: u32,
    root_x: i32,
    root_y: i32,
}

impl WindowCapturer {
    pub fn connect(display: Option<&str>, id: Option<u32>, title: Option<&str>) -> Result<WindowCapturer> {
        let mut lister = X11WindowLister { disp: XDisplay::connect(display)? };
        let windows = lister.list_windows()?;
        let chosen = match (id, title) {
            (Some(id), _) => windows
                .iter()
                .find(|w| w.id == id)
                .cloned()
                .ok_or_else(|| EngineError::new("not_found", format!("no window with id {id}")))?,
            (None, Some(title)) => windows
                .iter()
                .find(|w| w.title.contains(title))
                .cloned()
                .ok_or_else(|| EngineError::new("not_found", format!("no window titled like {title:?}")))?,
            (None, None) => {
                return Err(EngineError::new(
                    "invalid_config",
                    "window capture needs a window id or title",
                ))
            }
        };
        let disp = lister.disp;
        let composite = disp.conn.composite_redirect_window(chosen.id, Redirect::MANUAL).is_ok();
        Ok(WindowCapturer {
            disp,
            window: chosen.id,
            composite,
            width: chosen.width,
            height: chosen.height,
            root_x: chosen.x,
            root_y: chosen.y,
        })
    }

    fn refresh_geometry(&mut self) -> Result<()> {
        let geom = self
            .disp
            .conn
            .get_geometry(self.window)
            .map_err(|e| EngineError::internal(format!("get_geometry: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_geometry reply: {e}")))?;
        self.width = geom.width as u32;
        self.height = geom.height as u32;
        let coords = self
            .disp
            .conn
            .translate_coordinates(self.window, self.disp.root, 0, 0)
            .map_err(|e| EngineError::internal(format!("translate_coordinates: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("translate_coordinates reply: {e}")))?;
        self.root_x = coords.dst_x as i32;
        self.root_y = coords.dst_y as i32;
        Ok(())
    }

    /// The window's rectangle in root coordinates: pointer input for a
    /// window session must be mapped through this viewport.
    pub fn viewport(&self) -> Result<(i32, i32, u32, u32)> {
        Ok((self.root_x, self.root_y, self.width, self.height))
    }
}

impl Capturer for WindowCapturer {
    fn geometry(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn capture(&mut self) -> Result<RawFrame> {
        self.refresh_geometry()?;
        if self.composite {
            let pixmap = self
                .disp
                .conn
                .generate_id()
                .map_err(|e| EngineError::internal(format!("generate_id: {e}")))?;
            self.disp
                .conn
                .composite_name_window_pixmap(self.window, pixmap)
                .map_err(|e| EngineError::internal(format!("name_window_pixmap: {e}")))?
                .ignore_error();
            let frame = self.disp.grab(pixmap, 0, 0, self.width, self.height);
            let _ = self.disp.conn.free_pixmap(pixmap).map(|c| c.ignore_error());
            frame
        } else {
            self.disp.grab(
                self.disp.root,
                self.root_x as i16,
                self.root_y as i16,
                self.width,
                self.height,
            )
        }
    }

    fn cursor(&mut self) -> Option<relay_engine_ports::CursorState> {
        self.disp.cursor_state()
    }

    fn backend_name(&self) -> &'static str {
        if self.composite {
            "x11-window-composite"
        } else {
            "x11-window-crop"
        }
    }
}

pub struct X11WindowLister {
    disp: XDisplay,
}

impl X11WindowLister {
    pub fn connect(display: Option<&str>) -> Result<X11WindowLister> {
        Ok(X11WindowLister { disp: XDisplay::connect(display)? })
    }
}

impl WindowLister for X11WindowLister {
    fn list_windows(&mut self) -> Result<Vec<WindowInfo>> {
        let conn = &self.disp.conn;
        // Prefer the EWMH client list; fall back to the root's children.
        let atom = conn
            .intern_atom(false, b"_NET_CLIENT_LIST")
            .map_err(|e| EngineError::internal(format!("intern_atom: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("intern_atom reply: {e}")))?
            .atom;
        let ids: Vec<Window> = match conn
            .get_property(false, self.disp.root, atom, AtomEnum::WINDOW, 0, 4096)
            .and_then(|c| Ok(c.reply()))
        {
            Ok(Ok(reply)) if !reply.value.is_empty() => reply
                .value
                .chunks_exact(4)
                .map(|c| u32::from_ne_bytes([c[0], c[1], c[2], c[3]]))
                .collect(),
            _ => {
                let tree = conn
                    .query_tree(self.disp.root)
                    .map_err(|e| EngineError::internal(format!("query_tree: {e}")))?
                    .reply()
                    .map_err(|e| EngineError::internal(format!("query_tree reply: {e}")))?;
                tree.children
            }
        };
        let mut out = Vec::new();
        for id in ids {
            let geom = match conn.get_geometry(id).map(|c| c.reply()) {
                Ok(Ok(g)) => g,
                _ => continue,
            };
            if geom.width <= 1 || geom.height <= 1 {
                continue;
            }
            let name = conn
                .get_property(false, id, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 256)
                .map(|c| c.reply())
                .ok()
                .and_then(|r| r.ok())
                .map(|r| String::from_utf8_lossy(&r.value).into_owned())
                .unwrap_or_default();
            let coords = conn
                .translate_coordinates(id, self.disp.root, 0, 0)
                .map(|c| c.reply())
                .ok()
                .and_then(|r| r.ok());
            let (x, y) = coords.map(|c| (c.dst_x as i32, c.dst_y as i32)).unwrap_or((0, 0));
            out.push(WindowInfo {
                id,
                title: name,
                x,
                y,
                width: geom.width as u32,
                height: geom.height as u32,
            });
        }
        Ok(out)
    }
}
