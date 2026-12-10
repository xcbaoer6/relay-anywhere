//! Shared X11 connection handling: one connection per adapter object,
//! MIT-SHM image grabs with a GetImage fallback.

use relay_engine_ports::{EngineError, RawFrame, Result};
use std::time::Instant;
use x11rb::connection::Connection;
use x11rb::protocol::shm::ConnectionExt as _;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::protocol::xproto::{ImageFormat, Window};
use x11rb::rust_connection::RustConnection;

pub struct XDisplay {
    pub conn: RustConnection,
    pub screen: usize,
    pub root: Window,
    /// XFixes version negotiation is per connection: a retarget
    /// builds a fresh XDisplay, which must negotiate again on its
    /// own connection (a process-wide flag once skipped that, and
    /// cursor reads then failed on the new display forever).
    pub xfixes_negotiated: bool,
    /// Last failed negotiation attempt, for retry throttling.
    pub xfixes_last_attempt: Option<Instant>,
    shm_seg: Option<u32>,
    shm_addr: *mut u8,
    shm_size: usize,
    epoch: Instant,
}

// The SHM segment is only ever touched through this object's methods,
// and each capturer is confined to its capture thread.
unsafe impl Send for XDisplay {}

impl XDisplay {
    pub fn connect(display: Option<&str>) -> Result<XDisplay> {
        let (conn, screen) = RustConnection::connect(display)
            .map_err(|e| EngineError::network(format!("cannot connect to X display: {e}")))?;
        let root = conn.setup().roots[screen].root;
        let mut disp = XDisplay {
            conn,
            screen,
            root,
            xfixes_negotiated: false,
            xfixes_last_attempt: None,
            shm_seg: None,
            shm_addr: std::ptr::null_mut(),
            shm_size: 0,
            epoch: Instant::now(),
        };
        disp.try_init_shm();
        Ok(disp)
    }

    pub fn timestamp_us(&self) -> u64 {
        self.epoch.elapsed().as_micros() as u64
    }

    fn try_init_shm(&mut self) {
        // Attach a modest 64 MiB segment; grabs that need more fall back
        // to GetImage rather than failing.
        const SIZE: usize = 64 * 1024 * 1024;
        unsafe {
            let id = libc::shmget(libc::IPC_PRIVATE, SIZE, libc::IPC_CREAT | 0o600);
            if id < 0 {
                return;
            }
            let addr = libc::shmat(id, std::ptr::null(), 0);
            if addr == -1isize as *mut libc::c_void {
                libc::shmctl(id, libc::IPC_RMID, std::ptr::null_mut());
                return;
            }
            let seg: u32 = 0x5245_4C59; // fixed segment id within this connection
            if self
                .conn
                .shm_attach(seg, id as u32, false)
                .map(|c| c.ignore_error())
                .is_ok()
            {
                libc::shmctl(id, libc::IPC_RMID, std::ptr::null_mut());
                self.shm_seg = Some(seg);
                self.shm_addr = addr as *mut u8;
                self.shm_size = SIZE;
            } else {
                libc::shmdt(addr);
                libc::shmctl(id, libc::IPC_RMID, std::ptr::null_mut());
            }
        }
    }

    /// Grab a drawable region into a tightly packed BGRA buffer.
    pub fn grab(&mut self, drawable: Window, x: i16, y: i16, width: u32, height: u32) -> Result<RawFrame> {
        let needed = width as usize * height as usize * 4;
        let data = if let (Some(seg), false) = (self.shm_seg, needed > self.shm_size) {
            let cookie = self
                .conn
                .shm_get_image(
                    drawable,
                    x,
                    y,
                    width as u16,
                    height as u16,
                    u32::MAX,
                    u8::from(ImageFormat::Z_PIXMAP),
                    seg,
                    0,
                )
                .map_err(|e| EngineError::internal(format!("shm_get_image request: {e}")))?;
            match cookie.reply() {
                Ok(_) => unsafe {
                    std::slice::from_raw_parts(self.shm_addr, needed).to_vec()
                },
                Err(_) => self.grab_slow(drawable, x, y, width, height)?,
            }
        } else {
            self.grab_slow(drawable, x, y, width, height)?
        };
        Ok(RawFrame {
            width,
            height,
            stride: width as usize * 4,
            data,
            timestamp_us: self.timestamp_us(),
        })
    }

    fn grab_slow(&self, drawable: Window, x: i16, y: i16, width: u32, height: u32) -> Result<Vec<u8>> {
        let reply = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                drawable,
                x,
                y,
                width as u16,
                height as u16,
                u32::MAX,
            )
            .map_err(|e| EngineError::internal(format!("get_image request: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_image reply: {e}")))?;
        Ok(reply.data)
    }
}

impl Drop for XDisplay {
    fn drop(&mut self) {
        if let Some(seg) = self.shm_seg.take() {
            let _ = self.conn.shm_detach(seg).map(|c| c.ignore_error());
            unsafe {
                libc::shmdt(self.shm_addr as *mut libc::c_void);
            }
        }
    }
}
