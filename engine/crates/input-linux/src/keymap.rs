//! HID usage -> X11 keysym mapping, and Unicode codepoint -> keysym.
//!
//! Key codes on the wire are USB HID usage IDs (page 0x07). XTest
//! wants keycodes; the adapter translates HID -> keysym here and
//! keysym -> keycode against the server's keyboard mapping at runtime.

/// Keys combination side table: HID usage id -> X11 keysym.
/// Returns None for usages with no direct keysym (handled by caller
/// as "unsupported").
pub fn hid_to_keysym(hid: u16) -> Option<u32> {
    let ks: u32 = match hid {
        // Letters a-z: HID 0x04..0x1D -> keysym 'a'..'z'
        0x04..=0x1D => 0x61 + (hid as u32 - 0x04),
        // Digits 1-9,0: HID 0x1E..0x27
        0x1E..=0x26 => 0x31 + (hid as u32 - 0x1E),
        0x27 => 0x30,
        0x28 => 0xFF0D, // Return
        0x29 => 0xFF1B, // Escape
        0x2A => 0xFF08, // Backspace
        0x2B => 0xFF09, // Tab
        0x2C => 0x0020, // Space
        0x2D => 0x002D, // minus
        0x2E => 0x003D, // equal
        0x2F => 0x005B, // bracketleft
        0x30 => 0x005D, // bracketright
        0x31 => 0x005C, // backslash
        0x32 => 0x0023, // numbersign (non-US #~ key)
        0x33 => 0x003B, // semicolon
        0x34 => 0x0027, // apostrophe
        0x35 => 0x0060, // grave
        0x36 => 0x002C, // comma
        0x37 => 0x002E, // period
        0x38 => 0x002F, // slash
        0x39 => 0xFFE5, // Caps Lock
        0x3A..=0x45 => 0xFFBE + (hid as u32 - 0x3A), // F1..F12
        0x46 => 0xFF61, // Print Screen
        0x47 => 0xFF14, // Scroll Lock
        0x48 => 0xFF13, // Pause
        0x49 => 0xFF63, // Insert
        0x4A => 0xFF50, // Home
        0x4B => 0xFF55, // Page Up
        0x4C => 0xFFFF, // Delete
        0x4D => 0xFF57, // End
        0x4E => 0xFF56, // Page Down
        0x4F => 0xFF53, // Right
        0x50 => 0xFF51, // Left
        0x51 => 0xFF54, // Down
        0x52 => 0xFF52, // Up
        0x53 => 0xFF7F, // Num Lock
        0x54 => 0xFFAF, // keypad divide
        0x55 => 0xFFAA, // keypad multiply
        0x56 => 0xFFAD, // keypad subtract
        0x57 => 0xFFAB, // keypad add
        0x58 => 0xFF8D, // keypad enter
        0x59..=0x61 => 0xFFB1 + (hid as u32 - 0x59), // keypad 1..9
        0x62 => 0xFFB0, // keypad 0
        0x63 => 0xFFAE, // keypad decimal
        0x64 => 0x003C, // less (non-US \| key approximation)
        0x65 => 0xFF67, // Menu / compose
        0xE0 => 0xFFE3, // Control L
        0xE1 => 0xFFE1, // Shift L
        0xE2 => 0xFFE9, // Alt L
        0xE3 => 0xFFEB, // Super L
        0xE4 => 0xFFE4, // Control R
        0xE5 => 0xFFE2, // Shift R
        0xE6 => 0xFFEA, // Alt R
        0xE7 => 0xFFEC, // Super R
        _ => return None,
    };
    Some(ks)
}

/// Keysym for an arbitrary Unicode scalar: printable ASCII maps to
/// itself, everything else uses the Unicode keysym form 0x01000000+cp.
pub fn codepoint_to_keysym(cp: u32) -> u32 {
    if (0x20..=0x7E).contains(&cp) || cp == 0x09 || cp == 0x0A || cp == 0x0D {
        cp
    } else {
        0x0100_0000 + cp
    }
}
