//! Fullscreen capture: the root window of the connected display.

use crate::connection::XDisplay;
use relay_engine_ports::{Capturer, EngineError, RawFrame, Result};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::ConnectionExt as _;

pub struct FullscreenCapturer {
    disp: XDisplay,
    width: u32,
    height: u32,
}

impl FullscreenCapturer {
    pub fn connect(display: Option<&str>) -> Result<FullscreenCapturer> {
        let disp = XDisplay::connect(display)?;
        let screen = &disp.conn.setup().roots[disp.screen];
        Ok(FullscreenCapturer {
            width: screen.width_in_pixels as u32,
            height: screen.height_in_pixels as u32,
            disp,
        })
    }

    fn refresh_geometry(&mut self) -> Result<()> {
        let geom = self
            .disp
            .conn
            .get_geometry(self.disp.root)
            .map_err(|e| EngineError::internal(format!("get_geometry: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_geometry reply: {e}")))?;
        self.width = geom.width as u32;
        self.height = geom.height as u32;
        Ok(())
    }
}

impl Capturer for FullscreenCapturer {
    fn geometry(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn capture(&mut self) -> Result<RawFrame> {
        // Cheap geometry probe each frame: a resize (or a virtual
        // display mode change) shows up as a geometry change, which
        // the server turns into a new stream generation.
        self.refresh_geometry()?;
        self.disp.grab(self.disp.root, 0, 0, self.width, self.height)
    }

    fn cursor(&mut self) -> Option<relay_engine_ports::CursorState> {
        self.disp.cursor_state()
    }

    fn backend_name(&self) -> &'static str {
        "x11"
    }
}
