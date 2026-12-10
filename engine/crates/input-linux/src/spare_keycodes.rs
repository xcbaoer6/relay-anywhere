//! Spare-keycode allocation for text keysyms with no native keycode.
//!
//! A keysym that the server keymap does not contain (most CJK text)
//! is bound to a spare keycode so XTest can inject it. The binding
//! must stay in place after the press: key events carry only the
//! keycode, and clients translate it through a keymap cache they
//! refresh when a MappingNotify arrives — by querying the server at
//! processing time, not at event time. Remapping one spare keycode
//! per character and restoring it immediately after the release
//! therefore corrupts queued events: by the time the client looks,
//! the mapping has already moved on, so distinct characters
//! collapse into whichever mapping the cache last saw, or drop.
//!
//! Instead each distinct keysym keeps its own spare keycode for as
//! long as the sink lives, so a queued event translates correctly
//! whenever the client gets to it. Only when the spare pool runs
//! out is the least-recently-used binding evicted and its keycode
//! reused; original mappings are kept so `drain` can hand every
//! keycode back exactly as it was found.
//!
//! This module is pure allocation logic (no X connection) so the
//! binding policy is unit-testable without a display.

/// One live keysym -> keycode binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub keysym: u32,
    pub keycode: u8,
    /// The keycode's mapping before it was borrowed, for restore.
    pub original: Vec<u32>,
}

/// Result of binding a keysym that had no live binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindOutcome {
    pub keycode: u8,
    /// The binding that was evicted to free this keycode, if any.
    /// Its queued events are the only ones a reuse can mistranslate,
    /// so callers sync with the server before overwriting.
    pub evicted: Option<Binding>,
}

#[derive(Debug, Default)]
pub struct SpareKeycodes {
    /// Unused spare keycodes.
    pool: Vec<u8>,
    /// Live bindings, least-recently-used first.
    bound: Vec<Binding>,
}

impl SpareKeycodes {
    pub fn new(pool: Vec<u8>) -> Self {
        SpareKeycodes {
            pool,
            bound: Vec::new(),
        }
    }

    /// Keycode already bound to `keysym`, marking it most-recently
    /// used. None if the keysym has no live binding.
    pub fn get(&mut self, keysym: u32) -> Option<u8> {
        let pos = self.bound.iter().position(|b| b.keysym == keysym)?;
        let binding = self.bound.remove(pos);
        let keycode = binding.keycode;
        self.bound.push(binding);
        Some(keycode)
    }

    /// Keycode the next `bind` will use: a fresh spare if one is
    /// left, otherwise the least-recently-used binding's keycode.
    /// None when there is nothing to bind with at all.
    pub fn next_keycode(&self) -> Option<u8> {
        self.pool
            .last()
            .copied()
            .or_else(|| self.bound.first().map(|b| b.keycode))
    }

    /// Bind `keysym` to the keycode `next_keycode` announced.
    /// `fresh_original` is that keycode's current mapping, used
    /// only when the keycode is a fresh spare; an evicted keycode
    /// keeps the original its previous binding recorded.
    /// Returns None when no keycode is available.
    pub fn bind(&mut self, keysym: u32, fresh_original: Vec<u32>) -> Option<BindOutcome> {
        if let Some(keycode) = self.pool.pop() {
            self.bound.push(Binding {
                keysym,
                keycode,
                original: fresh_original,
            });
            return Some(BindOutcome {
                keycode,
                evicted: None,
            });
        }
        if self.bound.is_empty() {
            return None;
        }
        let evicted = self.bound.remove(0);
        let keycode = evicted.keycode;
        self.bound.push(Binding {
            keysym,
            keycode,
            original: evicted.original.clone(),
        });
        Some(BindOutcome {
            keycode,
            evicted: Some(evicted),
        })
    }

    /// Keycodes currently borrowed, so native keymap scans can
    /// tell a borrowed mapping from a native one.
    pub fn bound_keycodes(&self) -> impl Iterator<Item = u8> + '_ {
        self.bound.iter().map(|b| b.keycode)
    }

    /// Drop every binding, returning each borrowed keycode with
    /// the mapping to restore. The keycodes return to the pool.
    pub fn drain(&mut self) -> Vec<(u8, Vec<u32>)> {
        let bound = std::mem::take(&mut self.bound);
        let mut restore = Vec::with_capacity(bound.len());
        for binding in bound {
            self.pool.push(binding.keycode);
            restore.push((binding.keycode, binding.original));
        }
        restore
    }
}
