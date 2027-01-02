// Adapter for the screen-relay engine, via its official Node SDK.
//
// The bridge holds ONE SDK control session while an agent owns input.
// All coordinate input is built as raw input events on that session —
// one-shot client calls would be rejected as a second controller while
// the session is held (verified against the live engine). Screenshots
// ride the same session, which doubles as the ownership probe: after a
// human takes control in a viewer, session calls fail with
// `control_taken`, and this adapter surfaces that reason unchanged.
//
// A host may run a second engine on the same desktop: the self-built
// one. Each engine only knows its own viewers, so while an agent holds
// control the bridge holds the control session on both. Whichever
// engine a human takes over from, the agent stops. Input always goes
// through the first one.

import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, createClient, RelayError, type Session } from "screen-relay";
import type { SessionEnv } from "../session-env.js";
import { parseCombo } from "../hid-keys.js";

/** The self-built engine beside screen-relay, if installed. */
export interface SecondEngine {
  url: string;
  tokenFile: string;
}

type InputEvent = Parameters<Session["input"]>[0];

/** Longest one call may keep a key combo or a mouse button down, in
 *  milliseconds. The call blocks for that long, so the cap stays well
 *  inside the minute or so that MCP clients and gateways give a tool
 *  call. */
export const MAX_HOLD_MS = 10_000;

/** Travel time of a drag when the caller names none. */
export const DEFAULT_DRAG_MS = 500;

/** How often a hold asks whether a human has taken over, so that a
 *  takeover ends it at once rather than at its release. */
const HOLD_BEAT_MS = 100;

/** What a hold asks with: the release of right shift. A combo can name
 *  the left-hand modifiers only (`MODIFIER_CODES`), so this bridge
 *  never has that key down; the engine finds nothing to release and
 *  the desktop sees nothing. The answer is the point: it fails once
 *  the session no longer owns input. Pressing the held key or button
 *  again would ask the same, but a button event also moves the
 *  pointer. */
const STILL_MINE: InputEvent = { type: "keyUp", key: 229 };

/** Spacing of pointer positions during a drag: about 60 a second. */
const DRAG_STEP_MS = 16;

/** A drag passes through at least this many positions, so that the
 *  application sees movement with the button down before the release. */
const MIN_DRAG_STEPS = 10;

/** A drag rests this long on its end point before it lets go. */
const DRAG_SETTLE_MS = 50;

/** Wait for a moment on the `performance.now()` clock. A timer may fire
 *  a little early, so look again rather than trust it. Fails at once
 *  when `signal` aborts. */
async function sleepUntil(moment: number, signal?: AbortSignal): Promise<void> {
  for (let wait = moment - performance.now(); wait > 0; wait = moment - performance.now()) {
    await sleep(Math.ceil(wait), undefined, { signal });
  }
}

export function relayReason(error: unknown): string | null {
  if (error instanceof RelayError) return error.reason;
  return null;
}

function isConnectionRefused(error: unknown): boolean {
  return (
    error instanceof RelayError &&
    error.reason === "unreachable" &&
    error.message === "Connection refused."
  );
}

export class RelaySessionAdapter {
  private session: Session | null = null;
  /** Control session on the second engine; null when there is none. */
  private second: Session | null = null;
  /** When each device is free again; see `gesture`. */
  private turns = { keys: Promise.resolve(), pointer: Promise.resolve() };

  constructor(
    private readonly sessions: SessionEnv,
    private readonly secondEngine: SecondEngine,
  ) {}

  get connected(): boolean {
    return this.session !== null;
  }

  private async engineCreds(): Promise<{ url: string; token: string }> {
    const info = await this.sessions.get();
    const token = readFileSync(info.tokenFile, "utf8").trim();
    return { url: info.localUrl, token };
  }

  /** Open the control session. Throws RelayError (reason `busy`) when a
   *  human or another controller already owns input. */
  async openControl(): Promise<{ width: number; height: number }> {
    if (this.session) {
      return { width: this.session.surface.width, height: this.session.surface.height };
    }
    const creds = await this.engineCreds();
    const session = await connect({ ...creds, audio: false });
    try {
      this.second = await this.openSecond(creds.url);
    } catch (error) {
      session.close();
      throw error;
    }
    this.session = session;
    return { width: session.surface.width, height: session.surface.height };
  }

  /** Hold the second engine too. Only `busy` (a human is there) stops
   *  the agent; an engine that is absent or down has no viewers. */
  private async openSecond(firstUrl: string): Promise<Session | null> {
    const { url, tokenFile } = this.secondEngine;
    if (!existsSync(tokenFile) || new URL(url).origin === new URL(firstUrl).origin) return null;
    try {
      return await connect({ url, token: readFileSync(tokenFile, "utf8").trim(), audio: false });
    } catch (error) {
      if (isConnectionRefused(error)) return null;
      throw error;
    }
  }

  closeControl(): void {
    for (const session of [this.session, this.second]) {
      try {
        session?.close();
      } catch {
        // Closing a session the engine already ended is not an error.
      }
    }
    this.session = null;
    this.second = null;
  }

  /** A human took over on either engine: let go of both. */
  private dropIfTaken(session: Session, error: unknown): void {
    if (session === this.session && relayReason(error) === "control_taken") {
      this.closeControl();
    }
  }

  /** Ask the second engine whether a human took over there. The probe
   *  is an input that only releases keys this session pressed, and it
   *  pressed none. Errors fail closed so the primary engine is not used
   *  while ownership on the second engine is unknown. */
  private async checkSecond(): Promise<void> {
    const second = this.second;
    if (!second) return;
    await second.input({ type: "releaseAll" });
  }

  private requireSession(): Session {
    if (!this.session) {
      throw new RelayError("invalid_input", "no control session is open");
    }
    return this.session;
  }

  /** Full-screen PNG. Fails with `control_taken` after a human takeover. */
  async screenshot(): Promise<Uint8Array> {
    const session = this.requireSession();
    try {
      await this.checkSecond();
      const png = await session.screenshot();
      if (session !== this.session) throw new RelayError("disconnected", "Control session changed during capture");
      return png;
    } catch (error) {
      this.dropIfTaken(session, error);
      throw error;
    }
  }

  /** Full-screen PNG without holding control (read-only client path). */
  async screenshotReadOnly(): Promise<Uint8Array> {
    const creds = await this.engineCreds();
    return createClient(creds).screenshot();
  }

  async capabilities(): Promise<unknown> {
    const creds = await this.engineCreds();
    return createClient(creds).capabilities();
  }

  private async send(events: InputEvent[], session = this.requireSession()): Promise<void> {
    try {
      for (const event of events) {
        await this.checkSecond();
        await session.input(event);
      }
    } catch (error) {
      this.dropIfTaken(session, error);
      throw error;
    }
  }

  /** Run one gesture, from its first event to its last release.
   *
   *  Gestures on the same device take turns, so a click sent meanwhile
   *  cannot land in the middle of a drag and a second combo cannot lift
   *  a key that is being held. Keyboard and pointer queue separately: a
   *  held key may overlap a drag.
   *
   *  The gesture stays on the session it began on, and lists in `owed`
   *  the releases it still has to send. If it fails part-way they are
   *  sent for it, so a broken gesture leaves no key or button down. */
  private gesture(
    device: "keys" | "pointer",
    run: (session: Session, owed: InputEvent[]) => Promise<void>,
  ): Promise<void> {
    const turn = this.turns[device].then(async () => {
      const session = this.requireSession();
      const owed: InputEvent[] = [];
      try {
        await run(session, owed);
      } catch (error) {
        await this.letGo(session, owed);
        throw error;
      }
    });
    this.turns[device] = turn.catch(() => undefined);
    return turn;
  }

  /** Send the releases a gesture owes, newest press first. */
  private async release(session: Session, owed: InputEvent[]): Promise<void> {
    while (owed.length > 0) {
      await this.send([owed[owed.length - 1]], session);
      owed.pop();
    }
  }

  /** Release what a failed gesture still holds, on the session the
   *  gesture began on. If that session has ended, the engine let go of
   *  everything at that moment and these releases fail unsent. They
   *  skip the second-engine probe, because letting go is right whoever
   *  owns the desktop and must not wait on an engine that has stopped
   *  answering. */
  private async letGo(session: Session, owed: InputEvent[]): Promise<void> {
    while (owed.length > 0) {
      try {
        await session.input(owed.pop() as InputEvent);
      } catch {
        // The session has ended; the engine released for it.
      }
    }
  }

  /** Keep what is pressed down for `ms` more. Every HOLD_BEAT_MS the
   *  hold asks whether the session still owns input, and fails once a
   *  human has taken over on either engine, or once `signal` aborts. */
  private async holdDown(ms: number, session: Session, signal?: AbortSignal): Promise<void> {
    const start = performance.now();
    for (let beat = HOLD_BEAT_MS; beat < ms; beat += HOLD_BEAT_MS) {
      await sleepUntil(start + beat, signal);
      await this.send([STILL_MINE], session);
    }
    await sleepUntil(start + ms, signal);
  }

  /** Click at fractional coordinates (0..1 from the top-left). With
   *  `holdMs` the button stays down that long before it is released; on
   *  a double click it is the second press that is held. `signal` is
   *  the caller's cancellation: a click cancelled while it waits its
   *  turn does not start, and one cancelled while it holds lets go at
   *  once. */
  async clickAt(
    x: number,
    y: number,
    button: 1 | 2 | 3 = 1,
    double = false,
    holdMs = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    const move: InputEvent = { type: "pointerMove", x, y };
    const down: InputEvent = { type: "buttonDown", button, x, y };
    const up: InputEvent = { type: "buttonUp", button, x, y };
    await this.gesture("pointer", async (session, owed) => {
      signal?.throwIfAborted();
      for (let presses = double ? 2 : 1; presses > 0; presses -= 1) {
        await this.send([move, down], session);
        owed.push(up);
        if (presses === 1 && holdMs > 0) await this.holdDown(holdMs, session, signal);
        await this.release(session, owed);
      }
    });
  }

  /** Press at one point, travel to another with the button down, and
   *  release there. The pointer moves in even steps over `durationMs`.
   *  `signal` cancels the drag the way it cancels a click. */
  async dragTo(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: 1 | 2 | 3 = 1,
    durationMs = DEFAULT_DRAG_MS,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.gesture("pointer", async (session, owed) => {
      signal?.throwIfAborted();
      // A drag that fails lets go where the pointer is, not at its goal.
      const up = { type: "buttonUp" as const, button, x: fromX, y: fromY };
      await this.send(
        [
          { type: "pointerMove", x: fromX, y: fromY },
          { type: "buttonDown", button, x: fromX, y: fromY },
        ],
        session,
      );
      owed.push(up);
      const steps = Math.max(MIN_DRAG_STEPS, Math.ceil(durationMs / DRAG_STEP_MS));
      const start = performance.now();
      for (let step = 1; step <= steps; step += 1) {
        await sleepUntil(start + (durationMs * step) / steps, signal);
        const x = step === steps ? toX : fromX + ((toX - fromX) * step) / steps;
        const y = step === steps ? toY : fromY + ((toY - fromY) * step) / steps;
        await this.send([{ type: "pointerMove", x, y }], session);
        up.x = x;
        up.y = y;
      }
      // A drop target takes a drop only once it has seen the pointer
      // move over it, and an application that was still starting its
      // drag may have missed the moves so far. So rest on the end
      // point and send it twice more before letting go.
      await sleep(DRAG_SETTLE_MS, undefined, { signal });
      for (let again = 0; again < 2; again += 1) {
        await this.send([{ type: "pointerMove", x: toX, y: toY }], session);
        await sleep(DRAG_STEP_MS, undefined, { signal });
      }
      await this.release(session, owed);
    });
  }

  async moveTo(x: number, y: number): Promise<void> {
    await this.gesture("pointer", (session) => this.send([{ type: "pointerMove", x, y }], session));
  }

  async wheel(x: number, y: number, dy: number): Promise<void> {
    // The bridge API speaks in wheel notches; the engine's delta unit
    // is 1/120 of a notch and it rejects deltas that are not multiples
    // of 120, so translate here in the adapter.
    const notches = Math.max(-50, Math.min(50, Math.round(dy)));
    if (notches === 0) return;
    await this.gesture("pointer", (session) =>
      this.send([{ type: "wheel", axis: "vertical", delta: notches * 120, x, y }], session),
    );
  }

  /** Layout-neutral text entry, one code point per event, batched. */
  async typeText(text: string): Promise<void> {
    await this.gesture("keys", (session) => this.typeOn(session, text));
  }

  private async typeOn(session: Session, text: string): Promise<void> {
    const events: InputEvent[] = [];
    for (const ch of text) {
      events.push({ type: "text", codepoint: ch.codePointAt(0) as number });
    }
    try {
      // The engine caps a batch at 256 events; chunk long text.
      for (let i = 0; i < events.length; i += 200) {
        for (const event of events.slice(i, i + 200)) {
          await this.checkSecond();
          await session.input(event);
        }
      }
    } catch (error) {
      this.dropIfTaken(session, error);
      throw error;
    }
  }

  /** Key combination such as "ctrl+shift+t" or "Enter", via HID codes.
   *  With `holdMs` the combo stays down that long before it is released,
   *  like a key held on a keyboard. `signal` cancels it the way it
   *  cancels a click. */
  async keyCombo(combo: string, holdMs = 0, signal?: AbortSignal): Promise<void> {
    const { modifiers, key } = parseCombo(combo);
    await this.gesture("keys", async (session, owed) => {
      signal?.throwIfAborted();
      for (const code of [...modifiers, key]) {
        await this.send([{ type: "keyDown", key: code }], session);
        owed.push({ type: "keyUp", key: code });
      }
      if (holdMs > 0) await this.holdDown(holdMs, session, signal);
      await this.release(session, owed);
    });
  }
}
