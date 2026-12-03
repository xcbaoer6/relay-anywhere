// Adapter for the screen-relay engine, via its official Node SDK.
//
// The bridge holds ONE SDK control session while an agent owns input.
// All coordinate input is built as raw input events on that session —
// one-shot client calls would be rejected as a second controller while
// the session is held (verified against the live engine). Screenshots
// ride the same session, which doubles as the ownership probe: after a
// human takes control in a viewer, session calls fail with
// `control_taken`, and this adapter surfaces that reason unchanged.

import { readFileSync } from "node:fs";
import { connect, createClient, RelayError } from "screen-relay";
import type { SessionEnv } from "../session-env.js";
import { parseCombo } from "../hid-keys.js";

type ControlSession = Awaited<ReturnType<typeof connect>>;
type InputEvent = Parameters<ControlSession["input"]>[0];

export function relayReason(error: unknown): string | null {
  if (error instanceof RelayError) return error.reason;
  return null;
}

export class RelaySessionAdapter {
  private session: ControlSession | null = null;

  constructor(private readonly sessions: SessionEnv) {}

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
    this.session = await connect(creds);
    return { width: this.session.surface.width, height: this.session.surface.height };
  }

  closeControl(): void {
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Closing a session the engine already ended is not an error.
      }
      this.session = null;
    }
  }

  /** Drop a session the engine has taken away, without throwing. */
  dropIfTaken(error: unknown): boolean {
    if (relayReason(error) === "control_taken") {
      this.session = null;
      return true;
    }
    return false;
  }

  private requireSession(): ControlSession {
    if (!this.session) {
      throw new RelayError("invalid_input", "no control session is open");
    }
    return this.session;
  }

  /** Full-screen PNG. Fails with `control_taken` after a human takeover. */
  async screenshot(): Promise<Uint8Array> {
    try {
      return await this.requireSession().screenshot();
    } catch (error) {
      this.dropIfTaken(error);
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

  private async send(events: InputEvent[]): Promise<void> {
    const session = this.requireSession();
    try {
      for (const event of events) {
        await session.input(event);
      }
    } catch (error) {
      this.dropIfTaken(error);
      throw error;
    }
  }

  /** Click at fractional coordinates (0..1 from the top-left). */
  async clickAt(x: number, y: number, button: 1 | 2 | 3 = 1, double = false): Promise<void> {
    const once: InputEvent[] = [
      { type: "pointerMove", x, y },
      { type: "buttonDown", button, x, y },
      { type: "buttonUp", button, x, y },
    ];
    await this.send(double ? [...once, ...once] : once);
  }

  async moveTo(x: number, y: number): Promise<void> {
    await this.send([{ type: "pointerMove", x, y }]);
  }

  async wheel(x: number, y: number, dy: number): Promise<void> {
    // The bridge API speaks in wheel notches; the engine's delta unit
    // is 1/120 of a notch and it rejects deltas that are not multiples
    // of 120, so translate here in the adapter.
    const notches = Math.max(-50, Math.min(50, Math.round(dy)));
    if (notches === 0) return;
    await this.send([{ type: "wheel", axis: "vertical", delta: notches * 120, x, y }]);
  }

  /** Layout-neutral text entry, one code point per event, batched. */
  async typeText(text: string): Promise<void> {
    const session = this.requireSession();
    const events: InputEvent[] = [];
    for (const ch of text) {
      events.push({ type: "text", codepoint: ch.codePointAt(0) as number });
    }
    try {
      // The engine caps a batch at 256 events; chunk long text.
      for (let i = 0; i < events.length; i += 200) {
        for (const event of events.slice(i, i + 200)) {
          await session.input(event);
        }
      }
    } catch (error) {
      this.dropIfTaken(error);
      throw error;
    }
  }

  /** Key combination such as "ctrl+shift+t" or "Enter", via HID codes. */
  async keyCombo(combo: string): Promise<void> {
    const { modifiers, key } = parseCombo(combo);
    const events: InputEvent[] = [];
    for (const mod of modifiers) events.push({ type: "keyDown", key: mod });
    events.push({ type: "keyDown", key });
    events.push({ type: "keyUp", key });
    for (const mod of [...modifiers].reverse()) events.push({ type: "keyUp", key: mod });
    await this.send(events);
  }
}
