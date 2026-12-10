//! Virtual display isolation: the engine runs against its own Xvfb
//! server on a private display number, so the controlled session lives
//! on a display no physical user sees, and the host's real desktop is
//! never captured. This is the virtual-monitor capability: sessions
//! can be created, resized and torn down without touching hardware.

use crate::connection::XDisplay;
use relay_engine_ports::{Capturer, EngineError, RawFrame, Result};
use std::process::{Child, Command, Stdio};
use x11rb::protocol::randr::ConnectionExt as _;

pub struct VirtualDisplay {
    child: Child,
    pub display_name: String,
    disp: XDisplay,
    width: u32,
    height: u32,
}

impl VirtualDisplay {
    /// Start an Xvfb server on the first free display in 90..=99 and
    /// connect to it. `seed_apps` are shell commands launched inside
    /// the virtual display (for example a window manager and a
    /// terminal) so the session starts with a usable desktop.
    pub fn start(width: u32, height: u32, seed_apps: Option<&[String]>) -> Result<VirtualDisplay> {
        let mut last_error = String::new();
        for n in 90..=99u32 {
            let name = format!(":{n}");
            let child = Command::new("Xvfb")
                .args([
                    &name,
                    "-screen",
                    "0",
                    &format!("{width}x{height}x24"),
                    "-nolisten",
                    "tcp",
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            let mut child = match child {
                Ok(c) => c,
                Err(e) => {
                    last_error = format!("cannot spawn Xvfb: {e}");
                    continue;
                }
            };
            // Give the server a moment to create its socket, then try
            // to connect; a dead child means the display was taken.
            std::thread::sleep(std::time::Duration::from_millis(350));
            if child.try_wait().ok().flatten().is_some() {
                last_error = format!("Xvfb exited on display {name}");
                continue;
            }
            match XDisplay::connect(Some(&name)) {
                Ok(disp) => {
                    if let Some(apps) = seed_apps {
                        for app in apps {
                            let _ = Command::new("sh")
                                .args(["-c", app])
                                .env("DISPLAY", &name)
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .spawn();
                        }
                    }
                    return Ok(VirtualDisplay {
                        child,
                        display_name: name,
                        disp,
                        width,
                        height,
                    });
                }
                Err(e) => {
                    last_error = e.message;
                    let _ = child.kill();
                }
            }
        }
        Err(EngineError::internal(format!(
            "no virtual display could be started: {last_error}"
        )))
    }

    /// Resize the virtual display (RandR mode switch on the fly).
    pub fn resize(&mut self, width: u32, height: u32) -> Result<()> {
        let conn = &self.disp.conn;
        let resources = conn
            .randr_get_screen_resources(self.disp.root)
            .map_err(|e| EngineError::internal(format!("randr resources: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("randr resources reply: {e}")))?;
        let mode_name = format!("relay-{width}x{height}");
        let existing = resources
            .names
            .windows(resources.modes.len())
            .position(|n| String::from_utf8_lossy(n) == mode_name);
        let mode = match existing {
            Some(idx) => resources.modes[idx].id,
            None => {
                let mode_info = x11rb::protocol::randr::ModeInfo {
                    id: 0,
                    width: width as u16,
                    height: height as u16,
                    dot_clock: (width * height * 60) as u32,
                    hsync_start: width as u16,
                    hsync_end: width as u16,
                    htotal: width as u16,
                    hskew: 0,
                    vsync_start: height as u16,
                    vsync_end: height as u16,
                    vtotal: height as u16,
                    name_len: mode_name.len() as u16,
                    mode_flags: 0u32.into(),
                };
                conn.randr_create_mode(self.disp.root, mode_info, mode_name.as_bytes())
                    .map_err(|e| EngineError::internal(format!("randr create mode: {e}")))?
                    .reply()
                    .map_err(|e| EngineError::internal(format!("randr create mode reply: {e}")))?
                    .mode
            }
        };
        conn.randr_set_screen_size(self.disp.root, width as u16, height as u16, (width * 96 / 254) as u32, (height * 96 / 254) as u32)
            .map_err(|e| EngineError::internal(format!("randr set size: {e}")))?
            .ignore_error();
        let crtc = resources.crtcs.first().copied().unwrap_or(0);
        let outputs: Vec<u32> = resources.outputs.iter().take(1).copied().collect();
        if crtc != 0 {
            conn.randr_set_crtc_config(
                crtc,
                x11rb::CURRENT_TIME,
                x11rb::CURRENT_TIME,
                0,
                0,
                mode,
                x11rb::protocol::randr::Rotation::ROTATE0,
                &outputs,
            )
            .map_err(|e| EngineError::internal(format!("randr set crtc: {e}")))?
            .reply()
            .ok();
        }
        self.width = width;
        self.height = height;
        Ok(())
    }
}

impl Capturer for VirtualDisplay {
    fn geometry(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn capture(&mut self) -> Result<RawFrame> {
        self.disp.grab(self.disp.root, 0, 0, self.width, self.height)
    }

    fn cursor(&mut self) -> Option<relay_engine_ports::CursorState> {
        self.disp.cursor_state()
    }

    fn backend_name(&self) -> &'static str {
        "x11-virtual"
    }
}

impl Drop for VirtualDisplay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
