//! Linux input adapters.
//!
//! Two backends behind the one `InputSink` port:
//! - `XTestInput` injects into an X session via the XTEST extension.
//!   Works wherever an X server (or XWayland) accepts the session's
//!   connection, which includes virtual displays and window sessions.
//! - `UinputInput` creates real virtual input devices at the kernel
//!   level, so events reach Wayland compositors and display-manager
//!   greeters that XTest cannot. Needs write access to /dev/uinput.

mod evdev;
mod keymap;
mod spare_keycodes;
mod uinput;
mod xtest;

pub use spare_keycodes::{BindOutcome, Binding, SpareKeycodes};
pub use uinput::UinputInput;
pub use xtest::XTestInput;
