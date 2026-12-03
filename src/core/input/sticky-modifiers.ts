// Sticky modifier state machine (pure logic, no DOM, no transport).
// Each modifier cycles off -> armed -> locked -> off, following the
// platform sticky-keys convention: one tap arms it for the next action
// only, a second tap locks it until tapped again. Armed modifiers are
// released by consumeAction() once a discrete action completes (pointer
// click, physical key press, or chord); locked ones stay held. The
// machine only tracks state and reports which HID codes must transition;
// sending the transitions is the caller's job.
import { HID_KEYS } from '../protocol/hid-keys.js';

/** The four sticky modifiers, in panel order (HID codes). */
export const STICKY_MODIFIERS: readonly number[] = [
  HID_KEYS.ControlLeft!,
  HID_KEYS.ShiftLeft!,
  HID_KEYS.AltLeft!,
  HID_KEYS.MetaLeft!,
];

export type StickyState = 'off' | 'armed' | 'locked';

export interface KeyTransitions {
  down: number[];
  up: number[];
}

export class StickyModifiers {
  private states = new Map<number, StickyState>();

  stateOf(code: number): StickyState {
    return this.states.get(code) ?? 'off';
  }

  /** HID codes currently held on the remote (armed or locked), panel order. */
  heldCodes(): number[] {
    return STICKY_MODIFIERS.filter((code) => this.stateOf(code) !== 'off');
  }

  /** Cycle one modifier; returns the key transitions the caller must send. */
  toggle(code: number): KeyTransitions {
    switch (this.stateOf(code)) {
      case 'off':
        this.states.set(code, 'armed');
        return { down: [code], up: [] };
      case 'armed':
        this.states.set(code, 'locked');
        return { down: [], up: [] };
      case 'locked':
        this.states.delete(code);
        return { down: [], up: [code] };
    }
  }

  /**
   * A discrete action just completed: release every armed modifier and
   * return their codes (locked modifiers stay held). Empty when none armed.
   */
  consumeAction(): number[] {
    const released: number[] = [];
    for (const code of STICKY_MODIFIERS) {
      if (this.stateOf(code) === 'armed') {
        this.states.delete(code);
        released.push(code);
      }
    }
    return released;
  }

  /** Forget all state without emitting transitions (engine releaseAll covers the wire). */
  reset(): void {
    this.states.clear();
  }
}
