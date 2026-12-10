# relay-engine

An independent controlled-host engine for relay-anywhere, written in
Rust. It serves the same host surface the portal already speaks —
the NSL1 stream/control channels and the HTTP capability endpoints —
so a session uses this engine simply by pointing at its address
instead of the upstream engine's. This is the default engine:
`install.sh` builds, installs and starts it, and new sessions point
at it. The upstream engine stays installed as the explicit fallback
(point a session at its address to use it; `install.sh --no-engine`
skips this component), and the two never share code paths.

## Layout

The workspace follows the repository layering rule (interfaces in one
place, one adapter per backend, a single composition root):

| Crate | Responsibility |
| --- | --- |
| `crates/protocol` | NSL1 codec + input record layout. Pure logic, no I/O. |
| `crates/ports` | Capability interfaces (capture, encode, input, audio, clipboard, window listing) and shared types. |
| `crates/capture-x11` | X11 capture adapters: fullscreen, single window (XComposite, crop fallback), and virtual display (private Xvfb). |
| `crates/encode-ffmpeg` | H.264 / HEVC Annex B encoding through an ffmpeg process (hardware builds of ffmpeg are picked up automatically). |
| `crates/input-linux` | Input adapters: XTest injection, and uinput kernel-level virtual devices (Wayland / greeter contexts). |
| `crates/clipboard-x11` | X11 CLIPBOARD selection owner/reader. |
| `crates/audio-pulse` | PulseAudio capture: default-output monitor, or one application isolated onto a private sink. |
| `crates/server` | The daemon: configuration, HTTP surface, WebSocket channels, workers, grants. Composition root. |

## Capabilities beyond the baseline surface

- **Single-window sessions**: `capture.target = "window"` streams one
  application window (by id or title substring), pixels served from
  its own composited pixmap even while occluded. Pointer input is
  mapped through the window's viewport.
- **Virtual display isolation**: `capture.target = "virtual"` runs
  the session on a private Xvfb display; the host's real desktop is
  never captured.
- **Remote audio**: with `audio.enabled`, an extra WebSocket channel
  (`/audio`) carries the host's sound — the default output, or one
  application only (`audio.application`) isolated on a private sink.
  Framing is the RAU1 extension format documented in the protocol
  crate (PCM s16le 48 kHz stereo by default).
- **HEVC**: `capture.codec = "hevc"` serves HEVC Annex B frames for
  viewers that negotiated it; H.264 remains the default.

## Running

```
cargo build --release
./target/release/relay-engine --config engine.toml
```

See `config.example.toml` for every knob. The daemon prints only its
listen address and token file path; the token itself never leaves
the token file.

## Platform status

- Linux/X11: capture (all three targets), input, clipboard, audio,
  HEVC — verified end-to-end against a live X server.
- Linux/Wayland: input via uinput works at kernel level; capture
  needs an X session or XWayland today (no native Wayland capture
  adapter yet).
- Windows: the service host compiles and implements the session /
  desktop supervision; the Windows capture/input adapters are the
  remaining port (tracked in the local engine report).
- Android: sources complete for the minimal loop; build requires an
  Android SDK machine.
