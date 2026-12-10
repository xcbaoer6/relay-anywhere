//! X11 capture adapter.
//!
//! Three capturers behind the one `Capturer` port:
//! - `FullscreenCapturer`: the whole root window, MIT-SHM fast path.
//! - `WindowCapturer`: a single application window. Uses XComposite
//!   redirection so occluded windows still produce their own pixels;
//!   falls back to cropping the root window when Composite is absent.
//! - `VirtualDisplay`: owns a private Xvfb server, so the engine
//!   session is fully isolated from the host's real display.

mod connection;
mod cursor;
mod fullscreen;
mod virtual_display;
mod window;

pub use connection::XDisplay;
pub use fullscreen::FullscreenCapturer;
pub use virtual_display::VirtualDisplay;
pub use window::{WindowCapturer, X11WindowLister};
