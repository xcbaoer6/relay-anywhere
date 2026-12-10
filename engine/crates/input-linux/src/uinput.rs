//! uinput input adapter: real kernel-level virtual keyboard+mouse.
//!
//! Because events enter below the display server, this backend works
//! where XTest cannot: native Wayland sessions and display-manager
//! greeters (the Linux side of lock-screen control). It needs write
//! access to /dev/uinput; construction fails loudly when that is not
//! available so the operator learns it at startup, not mid-session.
//!
//! Coordinate mapping needs the target geometry, fed by the session
//! through `set_geometry` (fullscreen) — pointer motion uses absolute
//! positioning on the virtual device.

use crate::evdev::hid_to_evdev;
use crate::keymap::hid_to_keysym;
use relay_engine_ports::{EngineError, InputSink, Result, STATUS_APPLIED, STATUS_UNSUPPORTED};
use relay_engine_protocol::InputRecord;
use std::collections::HashSet;
use std::fs::OpenOptions;
use std::os::unix::io::AsRawFd;

const UI_SET_EVBIT: u64 = 0x40045564;
const UI_SET_KEYBIT: u64 = 0x40045565;
const UI_SET_RELBIT: u64 = 0x40045566;
const UI_SET_ABSBIT: u64 = 0x40045567;
const UI_DEV_CREATE: u64 = 0x5501;
const UI_DEV_DESTROY: u64 = 0x5502;
const UI_ABS_SETUP: u64 = 0x401C5504; // _IOW('U', 4, struct uinput_abs_setup)

const EV_SYN: u16 = 0;
const EV_KEY: u16 = 1;
const EV_REL: u16 = 2;
const EV_ABS: u16 = 3;
const SYN_REPORT: u16 = 0;
const REL_X: u16 = 0;
const REL_Y: u16 = 1;
const REL_WHEEL: u16 = 8;
const REL_HWHEEL: u16 = 6;
const ABS_X: u16 = 0;
const ABS_Y: u16 = 1;
const BTN_LEFT: u16 = 0x110;
const BTN_RIGHT: u16 = 0x111;
const BTN_MIDDLE: u16 = 0x112;

#[repr(C)]
#[derive(Clone, Copy)]
struct InputEvent {
    sec: i64,
    usec: i64,
    typ: u16,
    code: u16,
    value: i32,
}

#[repr(C)]
struct UinputSetup {
    id: InputId,
    name: [u8; 80],
    ff_effects_max: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct InputId {
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
}

#[repr(C)]
struct UinputAbsSetup {
    code: u16,
    absinfo: AbsInfo,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct AbsInfo {
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

fn ioctl(fd: i32, request: u64, arg: usize) -> Result<()> {
    let rc = unsafe { libc::ioctl(fd, request, arg) };
    if rc < 0 {
        Err(EngineError::internal(format!(
            "uinput ioctl failed: {}",
            std::io::Error::last_os_error()
        )))
    } else {
        Ok(())
    }
}

pub struct UinputInput {
    file: std::fs::File,
    width: u32,
    height: u32,
    held: HashSet<u16>,
}

impl UinputInput {
    pub fn new() -> Result<UinputInput> {
        UinputInput::with_geometry(1920, 1080)
    }

    pub fn with_geometry(width: u32, height: u32) -> Result<UinputInput> {
        let file = OpenOptions::new()
            .write(true)
            .open("/dev/uinput")
            .map_err(|e| EngineError::unsupported(format!("/dev/uinput not writable: {e}")))?;
        let fd = file.as_raw_fd();
        ioctl(fd, UI_SET_EVBIT, EV_KEY as usize)?;
        // Enable the full key range we can emit.
        for code in 1..=248u16 {
            let _ = ioctl(fd, UI_SET_KEYBIT, code as usize);
        }
        for btn in [BTN_LEFT, BTN_RIGHT, BTN_MIDDLE] {
            ioctl(fd, UI_SET_KEYBIT, btn as usize)?;
        }
        ioctl(fd, UI_SET_EVBIT, EV_REL as usize)?;
        for rel in [REL_X, REL_Y, REL_WHEEL, REL_HWHEEL] {
            ioctl(fd, UI_SET_RELBIT, rel as usize)?;
        }
        ioctl(fd, UI_SET_EVBIT, EV_ABS as usize)?;
        for (code, max) in [(ABS_X, width), (ABS_Y, height)] {
            ioctl(fd, UI_SET_ABSBIT, code as usize)?;
            let setup = UinputAbsSetup {
                code,
                absinfo: AbsInfo {
                    value: 0,
                    minimum: 0,
                    maximum: max as i32,
                    fuzz: 0,
                    flat: 0,
                    resolution: 0,
                },
            };
            ioctl(fd, UI_ABS_SETUP, &setup as *const _ as usize)?;
        }
        let mut name = [0u8; 80];
        name[..12].copy_from_slice(b"relay-engine");
        let setup = UinputSetup {
            id: InputId { bustype: 0x03, vendor: 0x5245, product: 0x0001, version: 1 },
            name,
            ff_effects_max: 0,
        };
        let rc = unsafe {
            libc::ioctl(fd, 0x401C5503 /* UI_DEV_SETUP */, &setup as *const _ as usize) // _IOW('U', 3, uinput_setup)
        };
        if rc < 0 {
            return Err(EngineError::internal(format!(
                "uinput device setup failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        ioctl(fd, UI_DEV_CREATE, 0)?;
        Ok(UinputInput {
            file,
            width,
            height,
            held: HashSet::new(),
        })
    }

    pub fn set_geometry(&mut self, width: u32, height: u32) {
        self.width = width.max(1);
        self.height = height.max(1);
    }

    fn emit(&mut self, typ: u16, code: u16, value: i32) -> Result<()> {
        let event = InputEvent { sec: 0, usec: 0, typ, code, value };
        let bytes = unsafe {
            std::slice::from_raw_parts(
                &event as *const InputEvent as *const u8,
                std::mem::size_of::<InputEvent>(),
            )
        };
        use std::io::Write;
        self.file
            .write_all(bytes)
            .map_err(|e| EngineError::internal(format!("uinput write: {e}")))?;
        Ok(())
    }

    fn syn(&mut self) -> Result<()> {
        self.emit(EV_SYN, SYN_REPORT, 0)
    }

    fn key(&mut self, code: u16, down: bool) -> Result<()> {
        self.emit(EV_KEY, code, i32::from(down))?;
        if down {
            self.held.insert(code);
        } else {
            self.held.remove(&code);
        }
        self.syn()
    }

    fn move_to(&mut self, x: u16, y: u16) -> Result<()> {
        let ax = (InputRecord::norm(x) * self.width as f32) as i32;
        let ay = (InputRecord::norm(y) * self.height as f32) as i32;
        self.emit(EV_ABS, ABS_X, ax)?;
        self.emit(EV_ABS, ABS_Y, ay)?;
        self.syn()
    }
}

impl InputSink for UinputInput {
    fn apply(&mut self, record: &InputRecord) -> Result<u8> {
        match *record {
            InputRecord::KeyDown { key, .. } => match hid_to_evdev(key) {
                Some(code) => {
                    self.key(code, true)?;
                    Ok(STATUS_APPLIED)
                }
                None => Ok(STATUS_UNSUPPORTED),
            },
            InputRecord::KeyUp { key, .. } => match hid_to_evdev(key) {
                Some(code) => {
                    self.key(code, false)?;
                    Ok(STATUS_APPLIED)
                }
                None => Ok(STATUS_UNSUPPORTED),
            },
            InputRecord::PointerMove { x, y, .. } => {
                self.move_to(x, y)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ButtonDown { button, x, y, .. } => {
                self.move_to(x, y)?;
                let code = [BTN_LEFT, BTN_MIDDLE, BTN_RIGHT][(button - 1) as usize];
                self.key(code, true)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ButtonUp { button, x, y, .. } => {
                self.move_to(x, y)?;
                let code = [BTN_LEFT, BTN_MIDDLE, BTN_RIGHT][(button - 1) as usize];
                self.key(code, false)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::Wheel { horizontal, delta, x, y, .. } => {
                self.move_to(x, y)?;
                let rel = if horizontal { REL_HWHEEL } else { REL_WHEEL };
                // Kernel wheel units: positive = scroll up/left, the
                // wire convention is positive = down, hence the sign.
                self.emit(EV_REL, rel, -(delta / 120))?;
                self.syn()?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ReleaseAll => {
                self.release_all()?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::Text { .. } => {
                // Kernel devices have no text primitive; text needs a
                // layout-aware key sequence, which is the XTest
                // backend's job. Report unsupported honestly.
                let _ = hid_to_keysym; // (keysym table shared with XTest)
                Ok(STATUS_UNSUPPORTED)
            }
        }
    }

    fn release_all(&mut self) -> Result<()> {
        let held: Vec<u16> = self.held.iter().copied().collect();
        for code in held {
            let _ = self.key(code, false);
        }
        Ok(())
    }
}

impl Drop for UinputInput {
    fn drop(&mut self) {
        let _ = ioctl(self.file.as_raw_fd(), UI_DEV_DESTROY, 0);
    }
}
