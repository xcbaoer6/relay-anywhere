//! X11 clipboard adapter.
//!
//! X11 selections are served by their owner, so this adapter owns a
//! dedicated connection and a hidden window on a background thread:
//! writes set the CLIPBOARD ownership and the thread answers
//! SelectionRequest events from the current contents; reads request
//! the selection from whoever owns it. The public handle is a command
//! channel, safe to call from the server threads.
//!
//! This file passes 300 lines on purpose: the whole adapter is one
//! selection-owner thread running one state machine (commands in,
//! X events out) over one connection — splitting it would scatter
//! that single state machine across files without isolating any
//! independent responsibility.

use relay_engine_ports::{ClipboardStore, EngineError, Result};
use std::sync::mpsc;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, Window,
    WindowClass,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{COPY_DEPTH_FROM_PARENT, COPY_FROM_PARENT};

enum Command {
    Read(mpsc::Sender<Result<String>>),
    Write(String, mpsc::Sender<Result<()>>),
    ReadImage(mpsc::Sender<Result<Option<Vec<u8>>>>),
    WriteImage(Vec<u8>, mpsc::Sender<Result<()>>),
}

#[derive(Clone)]
enum Contents {
    Empty,
    Text(String),
    Image(Vec<u8>),
}

enum PendingRead {
    Text(mpsc::Sender<Result<String>>),
    Image(mpsc::Sender<Result<Option<Vec<u8>>>>),
}

#[derive(Clone)]
pub struct X11Clipboard {
    commands: mpsc::Sender<Command>,
}

fn err(message: impl Into<String>) -> EngineError {
    EngineError::internal(message)
}

impl X11Clipboard {
    pub fn connect(display: Option<&str>) -> Result<X11Clipboard> {
        let display = display.map(|s| s.to_string());
        let (ready_tx, ready_rx) = mpsc::channel::<Result<mpsc::Sender<Command>>>();
        std::thread::spawn(move || {
            match ClipboardThread::start(display.as_deref()) {
                Ok((thread, commands)) => {
                    let _ = ready_tx.send(Ok(commands));
                    thread.run();
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                }
            }
        });
        let commands = ready_rx
            .recv()
            .map_err(|_| err("clipboard thread died during startup"))??;
        Ok(X11Clipboard { commands })
    }
}

impl ClipboardStore for X11Clipboard {
    fn read_text(&mut self) -> Result<String> {
        let (tx, rx) = mpsc::channel();
        self.commands
            .send(Command::Read(tx))
            .map_err(|_| err("clipboard thread gone"))?;
        rx.recv().map_err(|_| err("clipboard thread gone"))?
    }

    fn write_text(&mut self, text: &str) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        self.commands
            .send(Command::Write(text.to_string(), tx))
            .map_err(|_| err("clipboard thread gone"))?;
        rx.recv().map_err(|_| err("clipboard thread gone"))?
    }

    fn read_image(&mut self) -> Result<Option<Vec<u8>>> {
        let (tx, rx) = mpsc::channel();
        self.commands
            .send(Command::ReadImage(tx))
            .map_err(|_| err("clipboard thread gone"))?;
        rx.recv().map_err(|_| err("clipboard thread gone"))?
    }

    fn write_image(&mut self, png: &[u8]) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        self.commands
            .send(Command::WriteImage(png.to_vec(), tx))
            .map_err(|_| err("clipboard thread gone"))?;
        rx.recv().map_err(|_| err("clipboard thread gone"))?
    }
}

struct ClipboardThread {
    conn: RustConnection,
    window: Window,
    atoms: Atoms,
    commands: mpsc::Receiver<Command>,
    contents: Contents,
    pending_read: Option<PendingRead>,
}

struct Atoms {
    clipboard: Atom,
    utf8_string: Atom,
    image_png: Atom,
    relay_clipboard: Atom,
    targets: Atom,
}

impl ClipboardThread {
    fn start(display: Option<&str>) -> Result<(ClipboardThread, mpsc::Sender<Command>)> {
        let (conn, screen) = RustConnection::connect(display)
            .map_err(|e| EngineError::network(format!("cannot connect to X display: {e}")))?;
        let root = conn.setup().roots[screen].root;
        let window = conn.generate_id().map_err(|e| err(format!("generate_id: {e}")))?;
        conn.create_window(
            COPY_DEPTH_FROM_PARENT,
            window,
            root,
            -10,
            -10,
            1,
            1,
            0,
            WindowClass::INPUT_OUTPUT,
            COPY_FROM_PARENT,
            &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
        )
        .map_err(|e| err(format!("create_window: {e}")))?
        .ignore_error();
        let atom = |name: &[u8]| -> Result<Atom> {
            Ok(conn
                .intern_atom(false, name)
                .map_err(|e| err(format!("intern_atom: {e}")))?
                .reply()
                .map_err(|e| err(format!("intern_atom reply: {e}")))?
                .atom)
        };
        let atoms = Atoms {
            clipboard: atom(b"CLIPBOARD")?,
            utf8_string: atom(b"UTF8_STRING")?,
            image_png: atom(b"image/png")?,
            relay_clipboard: atom(b"RELAY_CLIPBOARD")?,
            targets: atom(b"TARGETS")?,
        };
        let (tx, rx) = mpsc::channel();
        Ok((
            ClipboardThread {
                conn,
                window,
                atoms,
                commands: rx,
                contents: Contents::Empty,
                pending_read: None,
            },
            tx,
        ))
    }

    fn run(mut self) {
        loop {
            // Drain commands first, then poll X events briefly.
            while let Ok(command) = self.commands.try_recv() {
                match command {
                    Command::Read(reply) => {
                        if self.pending_read.is_some() {
                            let _ = reply.send(Err(err("clipboard read already in flight")));
                            continue;
                        }
                        if let Err(e) = self.request_selection(self.atoms.utf8_string) {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                        self.pending_read = Some(PendingRead::Text(reply));
                    }
                    Command::Write(text, reply) => {
                        let result = self.set_selection(Contents::Text(text));
                        let _ = reply.send(result);
                    }
                    Command::ReadImage(reply) => {
                        if self.pending_read.is_some() {
                            let _ = reply.send(Err(err("clipboard read already in flight")));
                            continue;
                        }
                        if let Err(e) = self.request_selection(self.atoms.image_png) {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                        self.pending_read = Some(PendingRead::Image(reply));
                    }
                    Command::WriteImage(png, reply) => {
                        let result = self.set_selection(Contents::Image(png));
                        let _ = reply.send(result);
                    }
                }
            }
            match self.conn.poll_for_event() {
                Ok(Some(event)) => self.handle_event(event),
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(5)),
                Err(_) => return, // connection lost: clipboard is gone
            }
        }
    }

    fn set_selection(&mut self, contents: Contents) -> Result<()> {
        self.contents = contents;
        self.conn
            .set_selection_owner(self.window, self.atoms.clipboard, x11rb::CURRENT_TIME)
            .map_err(|e| err(format!("set_selection_owner: {e}")))?
            .ignore_error();
        self.conn.flush().ok();
        Ok(())
    }

    fn request_selection(&mut self, target: Atom) -> Result<()> {
        self.conn
            .convert_selection(
                self.window,
                self.atoms.clipboard,
                target,
                self.atoms.relay_clipboard,
                x11rb::CURRENT_TIME,
            )
            .map_err(|e| err(format!("convert_selection: {e}")))?
            .ignore_error();
        self.conn.flush().ok();
        Ok(())
    }

    fn handle_event(&mut self, event: x11rb::protocol::Event) {
        use x11rb::protocol::Event;
        match event {
            Event::SelectionNotify(notify) => {
                let pending = self.pending_read.take();
                let Some(pending) = pending else { return };
                if notify.property == x11rb::NONE {
                    match pending {
                        PendingRead::Text(reply) => {
                            let _ = reply.send(Err(err("selection owner refused the request")));
                        }
                        // Refusal on the image target is the normal
                        // "the clipboard holds no image" answer.
                        PendingRead::Image(reply) => {
                            let _ = reply.send(Ok(None));
                        }
                    }
                    return;
                }
                let bytes = self
                    .conn
                    .get_property(true, self.window, self.atoms.relay_clipboard, AtomEnum::ANY, 0, 1 << 24)
                    .map(|c| c.reply())
                    .map_err(|e| err(format!("get_property: {e}")))
                    .and_then(|r| r.map_err(|e| err(format!("get_property reply: {e}"))))
                    .map(|r| r.value);
                match pending {
                    PendingRead::Text(reply) => {
                        let _ = reply.send(bytes.map(|v| String::from_utf8_lossy(&v).into_owned()));
                    }
                    PendingRead::Image(reply) => {
                        let _ = reply.send(bytes.map(|v| if v.is_empty() { None } else { Some(v) }));
                    }
                }
            }
            Event::SelectionRequest(request) => {
                let text_target =
                    request.target == self.atoms.utf8_string || request.target == u32::from(AtomEnum::STRING);
                let property = match (&self.contents, request.target) {
                    (Contents::Text(text), _) if text_target => {
                        let _ = self.conn.change_property8(
                            PropMode::REPLACE,
                            request.requestor,
                            request.property,
                            request.target,
                            text.as_bytes(),
                        );
                        request.property
                    }
                    (Contents::Image(png), target) if target == self.atoms.image_png => {
                        let _ = self.conn.change_property8(
                            PropMode::REPLACE,
                            request.requestor,
                            request.property,
                            self.atoms.image_png,
                            png,
                        );
                        request.property
                    }
                    (_, target) if target == self.atoms.targets => {
                        let mut targets = vec![self.atoms.targets];
                        match &self.contents {
                            Contents::Text(_) => {
                                targets.push(self.atoms.utf8_string);
                                targets.push(u32::from(AtomEnum::STRING));
                            }
                            Contents::Image(_) => targets.push(self.atoms.image_png),
                            Contents::Empty => {}
                        }
                        let _ = self.conn.change_property32(
                            PropMode::REPLACE,
                            request.requestor,
                            request.property,
                            AtomEnum::ATOM,
                            &targets,
                        );
                        request.property
                    }
                    _ => x11rb::NONE,
                };
                let notify = x11rb::protocol::xproto::SelectionNotifyEvent {
                    response_type: 31,
                    sequence: 0,
                    time: request.time,
                    requestor: request.requestor,
                    selection: request.selection,
                    target: request.target,
                    property,
                };
                let _ = self.conn.send_event(false, request.requestor, EventMask::NO_EVENT, notify);
                self.conn.flush().ok();
            }
            Event::SelectionClear(_) => {
                self.contents = Contents::Empty;
            }
            _ => {}
        }
    }
}
