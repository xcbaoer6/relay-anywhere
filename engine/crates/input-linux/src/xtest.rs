//! XTest input adapter.
//!
//! Key translation goes HID -> keysym -> the server's current keycode
//! for that keysym. A keysym with no native keycode (most CJK text)
//! is bound to a spare keycode that stays bound for the sink's
//! lifetime — see `spare_keycodes` for why restoring the mapping
//! right after the release corrupts queued key events. Borrowed
//! keycodes are handed back on `release_all`.
//!
//! Kept as one file past the 300-line mark: every method drives
//! the same X connection and the same held-key/button state, and
//! the pure allocation policy already lives in `spare_keycodes`.
//!
//! Pointer coordinates arrive normalised to the *streamed image*.
//! For fullscreen streams the image is the root window, so mapping is
//! a plain scale. For window streams the session feeds the window's
//! root rectangle via `set_viewport`, and coordinates map into it.

use crate::keymap::{codepoint_to_keysym, hid_to_keysym};
use crate::spare_keycodes::SpareKeycodes;
use relay_engine_ports::{EngineError, InputSink, Result, STATUS_APPLIED, STATUS_UNSUPPORTED};
use relay_engine_protocol::InputRecord;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt as _, Keysym};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

const BUTTONS: [u8; 3] = [1, 2, 3]; // X buttons: 1 left, 2 middle, 3 right

pub struct XTestInput {
    conn: RustConnection,
    root: u32,
    root_w: u32,
    root_h: u32,
    viewport: Option<(i32, i32, u32, u32)>,
    /// Live viewport override owned by the server: when the capture
    /// target is retargeted at runtime, the server publishes the new
    /// window rectangle here and pointer mapping follows it without
    /// rebuilding the sink. Takes precedence over `viewport`.
    viewport_source: Option<Arc<Mutex<Option<(i32, i32, u32, u32)>>>>,
    held_keys: HashSet<u8>,
    held_buttons: HashSet<u8>,
    /// Spare-keycode bindings for keysyms with no native keycode.
    /// Built lazily from the first keymap scan.
    spares: Option<SpareKeycodes>,
}

impl XTestInput {
    pub fn connect(display: Option<&str>) -> Result<XTestInput> {
        let (conn, screen) = RustConnection::connect(display)
            .map_err(|e| EngineError::network(format!("cannot connect to X display: {e}")))?;
        conn.xtest_get_version(2, 2)
            .map_err(|e| EngineError::unsupported(format!("XTEST unavailable: {e}")))?;
        let setup = conn.setup();
        let root = setup.roots[screen].root;
        let (root_w, root_h) = (
            setup.roots[screen].width_in_pixels as u32,
            setup.roots[screen].height_in_pixels as u32,
        );
        Ok(XTestInput {
            conn,
            root,
            root_w,
            root_h,
            viewport: None,
            viewport_source: None,
            held_keys: HashSet::new(),
            held_buttons: HashSet::new(),
            spares: None,
        })
    }

    /// Restrict pointer mapping to a rectangle of the root window
    /// (window-capture sessions). None = whole root window.
    pub fn set_viewport(&mut self, x: i32, y: i32, width: u32, height: u32) {
        self.viewport = Some((x, y, width, height));
    }

    /// Follow a shared viewport cell instead of the static one (see
    /// the field note): the server updates the cell on retarget.
    pub fn share_viewport(&mut self, source: Arc<Mutex<Option<(i32, i32, u32, u32)>>>) {
        self.viewport_source = Some(source);
    }

    fn map_pointer(&self, x: u16, y: u16) -> (i16, i16) {
        let (nx, ny) = (InputRecord::norm(x), InputRecord::norm(y));
        let live = self
            .viewport_source
            .as_ref()
            .and_then(|cell| *cell.lock().unwrap());
        match live.or(self.viewport) {
            Some((vx, vy, vw, vh)) => (
                (vx + (nx * vw as f32) as i32) as i16,
                (vy + (ny * vh as f32) as i32) as i16,
            ),
            None => (
                (nx * self.root_w as f32) as i16,
                (ny * self.root_h as f32) as i16,
            ),
        }
    }

    /// Scan the server keymap once: the native keycode for
    /// `keysym` (borrowed spare keycodes do not count as native)
    /// and every keycode available to borrow. Borrowable means an
    /// all-NoSymbol group, or a group holding only XF86 keysyms
    /// (media/launch keys): the engine's HID surface never emits
    /// those, so borrowing them costs the relay nothing, and they
    /// are restored on release_all. A bare Xvfb keymap has only
    /// ~19 empty keycodes — too few for a Chinese sentence — so
    /// the XF86 groups are what make the pool usable. Empty
    /// keycodes are borrowed first (the allocator pops from the
    /// end of the pool).
    fn scan_keymap(&mut self, keysym: u32) -> Result<(Option<u8>, Vec<u8>)> {
        let setup = self.conn.setup();
        let mapping = self
            .conn
            .get_keyboard_mapping(setup.min_keycode, setup.max_keycode - setup.min_keycode + 1)
            .map_err(|e| EngineError::internal(format!("get_keyboard_mapping: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_keyboard_mapping reply: {e}")))?;
        let bound: HashSet<u8> = self
            .spares
            .as_ref()
            .map(|s| s.bound_keycodes().collect())
            .unwrap_or_default();
        let per = mapping.keysyms_per_keycode as usize;
        let mut native = None;
        let mut empty = Vec::new();
        let mut xf86 = Vec::new();
        for (i, group) in mapping.keysyms.chunks(per).enumerate() {
            let code = setup.min_keycode + i as u8;
            if bound.contains(&code) {
                continue;
            }
            if native.is_none() && group.contains(&keysym) {
                native = Some(code);
            }
            if group.iter().all(|&k| k == 0) {
                empty.push(code);
            } else if group
                .iter()
                .all(|&k| k == 0 || (0x1008_fe00..=0x1008_ffff).contains(&k))
            {
                xf86.push(code);
            }
        }
        xf86.extend(empty);
        Ok((native, xf86))
    }

    fn press_keysym(&mut self, keysym: u32, down: bool) -> Result<u8> {
        // Already bound to a spare keycode: the binding stays put,
        // so queued events translate correctly whenever the client
        // processes them.
        if let Some(code) = self.spares.as_mut().and_then(|s| s.get(keysym)) {
            self.fake_key(code, down)?;
            return Ok(STATUS_APPLIED);
        }
        let (native, spares) = self.scan_keymap(keysym)?;
        if self.spares.is_none() {
            self.spares = Some(SpareKeycodes::new(spares));
        }
        if let Some(code) = native {
            self.fake_key(code, down)?;
            return Ok(STATUS_APPLIED);
        }
        // No native keycode: borrow a spare and bind it for good
        // (until release_all), both shift levels alike so the
        // client's modifier state cannot change the character.
        let Some(code) = self
            .spares
            .as_ref()
            .expect("initialised above")
            .next_keycode()
        else {
            return Ok(STATUS_UNSUPPORTED);
        };
        let original = self.current_mapping(code)?;
        let outcome = self
            .spares
            .as_mut()
            .expect("initialised above")
            .bind(keysym, original)
            .expect("next_keycode announced a keycode");
        debug_assert_eq!(outcome.keycode, code);
        if outcome.evicted.is_some() {
            // Reusing a keycode is the one moment a still-queued
            // event for the evicted keysym can mistranslate. Flush
            // everything queued so far and give the client a beat
            // to drain before the mapping changes under it.
            self.sync()?;
            std::thread::sleep(Duration::from_millis(30));
        }
        self.set_mapping(code, &[keysym, keysym])?;
        // A freshly bound keysym's first press drops if it reaches
        // the client before the client has processed the
        // MappingNotify and refreshed its keymap cache: the cache
        // still says NoSymbol for this keycode. Sync and give the
        // client a beat to catch up before pressing. Repeat
        // characters take the bound path above and pay nothing.
        self.sync()?;
        std::thread::sleep(Duration::from_millis(10));
        self.fake_key(code, down)?;
        Ok(STATUS_APPLIED)
    }

    /// Round-trip the server so every request queued so far has
    /// been processed before we continue.
    fn sync(&mut self) -> Result<()> {
        self.conn
            .get_input_focus()
            .map_err(|e| EngineError::internal(format!("get_input_focus: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_input_focus reply: {e}")))?;
        Ok(())
    }

    fn current_mapping(&mut self, keycode: u8) -> Result<Vec<Keysym>> {
        let reply = self
            .conn
            .get_keyboard_mapping(keycode, 1)
            .map_err(|e| EngineError::internal(format!("get_keyboard_mapping: {e}")))?
            .reply()
            .map_err(|e| EngineError::internal(format!("get_keyboard_mapping reply: {e}")))?;
        Ok(reply.keysyms)
    }

    fn set_mapping(&mut self, keycode: u8, keysyms: &[Keysym]) -> Result<()> {
        self.conn
            .change_keyboard_mapping(1, keycode, keysyms.len() as u8, keysyms)
            .map_err(|e| EngineError::internal(format!("change_keyboard_mapping: {e}")))?
            .ignore_error();
        Ok(())
    }

    /// Hand every borrowed spare keycode back with its original
    /// mapping. Runs on release_all, never per keystroke.
    fn restore_mappings(&mut self) -> Result<()> {
        if let Some(spares) = self.spares.as_mut() {
            for (code, original) in spares.drain() {
                if !original.is_empty() {
                    self.set_mapping(code, &original)?;
                }
            }
        }
        Ok(())
    }

    fn fake_key(&mut self, keycode: u8, down: bool) -> Result<()> {
        self.conn
            .xtest_fake_input(if down { 2 } else { 3 }, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|e| EngineError::internal(format!("xtest key: {e}")))?
            .ignore_error();
        if down {
            self.held_keys.insert(keycode);
        } else {
            self.held_keys.remove(&keycode);
        }
        Ok(())
    }

    fn move_pointer(&mut self, x: u16, y: u16) -> Result<()> {
        let (px, py) = self.map_pointer(x, y);
        self.conn
            .xtest_fake_input(6, 0, x11rb::CURRENT_TIME, self.root, px, py, 0)
            .map_err(|e| EngineError::internal(format!("xtest motion: {e}")))?
            .ignore_error();
        Ok(())
    }

    fn fake_button(&mut self, button: u8, down: bool, x: u16, y: u16) -> Result<()> {
        self.move_pointer(x, y)?;
        // The button event itself carries the pointer position: XTEST
        // delivers it at the event's coordinates, so passing 0,0 here
        // would teleport the press to the root window's corner.
        let (px, py) = self.map_pointer(x, y);
        self.conn
            .xtest_fake_input(if down { 4 } else { 5 }, button, x11rb::CURRENT_TIME, self.root, px, py, 0)
            .map_err(|e| EngineError::internal(format!("xtest button: {e}")))?
            .ignore_error();
        if down {
            self.held_buttons.insert(button);
        } else {
            self.held_buttons.remove(&button);
        }
        Ok(())
    }

    fn wheel(&mut self, horizontal: bool, delta: i32, x: u16, y: u16) -> Result<()> {
        // X11 wheel = button 4/5 (vertical), 6/7 (horizontal); each
        // click is 120 units of wire delta.
        let clicks = (delta / 120).unsigned_abs().min(10);
        let button = match (horizontal, delta > 0) {
            (false, true) => 5,
            (false, false) => 4,
            (true, true) => 7,
            (true, false) => 6,
        };
        for _ in 0..clicks {
            self.fake_button(button, true, x, y)?;
            self.fake_button(button, false, x, y)?;
        }
        Ok(())
    }
}

impl InputSink for XTestInput {
    fn apply(&mut self, record: &InputRecord) -> Result<u8> {
        let status = self.apply_record(record)?;
        // Flush after every record. x11rb queues void requests in a
        // buffer that only drains when a later request waits on a
        // reply (or the connection closes); without this flush the
        // LAST event of a batch — typically the final key release —
        // sat in the buffer until unrelated traffic or teardown, and
        // the X server auto-repeated the still-held key meanwhile.
        // Every earlier event only appeared prompt because the next
        // record's keyboard-mapping lookup flushed it by accident.
        self.conn
            .flush()
            .map_err(|e| EngineError::internal(format!("xtest flush: {e}")))?;
        Ok(status)
    }

    fn release_all(&mut self) -> Result<()> {
        let keys: Vec<u8> = self.held_keys.iter().copied().collect();
        for code in keys {
            let _ = self.fake_key(code, false);
        }
        let buttons: Vec<u8> = self.held_buttons.iter().copied().collect();
        for button in buttons {
            self.conn
                .xtest_fake_input(5, button, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
                .map(|c| c.ignore_error())
                .ok();
            self.held_buttons.remove(&button);
        }
        self.restore_mappings()?;
        self.conn.flush().ok();
        Ok(())
    }
}

impl XTestInput {
    fn apply_record(&mut self, record: &InputRecord) -> Result<u8> {
        match *record {
            InputRecord::KeyDown { key, .. } => match hid_to_keysym(key) {
                Some(ks) => self.press_keysym(ks, true),
                None => Ok(STATUS_UNSUPPORTED),
            },
            InputRecord::KeyUp { key, .. } => match hid_to_keysym(key) {
                Some(ks) => self.press_keysym(ks, false),
                None => Ok(STATUS_UNSUPPORTED),
            },
            InputRecord::PointerMove { x, y, .. } => {
                self.move_pointer(x, y)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ButtonDown { button, x, y, .. } => {
                self.fake_button(BUTTONS[(button - 1) as usize], true, x, y)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ButtonUp { button, x, y, .. } => {
                self.fake_button(BUTTONS[(button - 1) as usize], false, x, y)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::Wheel { horizontal, delta, x, y, .. } => {
                self.wheel(horizontal, delta, x, y)?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::ReleaseAll => {
                self.release_all()?;
                Ok(STATUS_APPLIED)
            }
            InputRecord::Text { codepoint } => self.press_keysym(codepoint_to_keysym(codepoint), true)
                .and_then(|s| {
                    if s == STATUS_APPLIED {
                        self.press_keysym(codepoint_to_keysym(codepoint), false)
                    } else {
                        Ok(s)
                    }
                }),
        }
    }
}
