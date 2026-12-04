// The key layer: composition of the category dock, the pop-out cards
// and the held-modifier bar inside the stage. It owns the open/pinned
// state and the card positioning (tail aimed at the tapped category),
// and translates card actions into host operations. All sending goes
// through the host callbacks the app injects — this component knows
// nothing about transports, and the cards know nothing about sending.
import { HID_KEYS } from '../../core/protocol/hid-keys.js';
import { DeckSideDecider } from '../../core/input/deck-side.js';
import { chordById, shortcutChord, type ShortcutAction } from '../../core/input/key-chords.js';
import type { HostPlatform } from '../../ports/host-transport.js';
import {
  DirectionPad,
  PAD_TAP_STEP,
  PAD_VECTORS,
  type PadDirection,
} from '../../core/input/direction-pad.js';
import { GlideEngine } from '../../core/input/glide-engine.js';
import { ScrollAccumulator } from '../../core/input/scroll-accumulator.js';
import {
  padGain,
  PAD_SCROLL_PX_PER_STEP,
  type TouchpadIntent,
} from '../../core/input/touchpad.js';
import type { StickyState } from '../../core/input/sticky-modifiers.js';
import { define } from '../shared/dom.js';
import { CARD_SPECS, shortcutCardSpec, type KeyCategory } from './key-card-specs.js';
import { ViewerKeyCard } from './key-card.js';
import { ViewerKeyDock } from './key-dock.js';
import { ViewerHeldBar } from './modifier-held-bar.js';

export interface ModifierInfo {
  code: number;
  label: string;
  state: StickyState;
}

/** Operations the layer needs from the app (input pipeline + panels). */
export interface KeyLayerHost {
  pointerButton(button: 1 | 2 | 3, phase: 'down' | 'up'): void;
  click(): void;
  rightClick(): void;
  doubleClick(): void;
  pointerGlide(dx: number, dy: number): void;
  wheel(axis: 'vertical' | 'horizontal', steps: number): void;
  chord(codes: readonly number[]): void;
  toggleModifier(code: number): void;
  releaseModifiers(): void;
  modifierStates(): readonly ModifierInfo[];
  openKeyboard(): void;
  /** The stage element's size in CSS pixels: touchpad glide deltas
   * are normalized against the picture, not against the deck the
   * layer happens to live in (the two differ in split layouts). */
  stageBox(): { width: number; height: number };
}

/** How the deck is laid out around the picture (see deck.css): an
 * overlay on wide screens, a band under the picture in portrait, a
 * column beside the picture in landscape. The app reports the mode;
 * the layer only adapts behaviour (card positioning, tap-to-dismiss,
 * deck side switching) to it. */
export type KeyLayoutMode = 'overlay' | 'portrait' | 'landscape';

const MOD_ACTIONS: Record<string, { code: number; label: string }> = {
  'mod-control': { code: HID_KEYS.ControlLeft!, label: 'Ctrl' },
  'mod-alt': { code: HID_KEYS.AltLeft!, label: 'Alt' },
  'mod-shift': { code: HID_KEYS.ShiftLeft!, label: 'Shift' },
  'mod-meta': { code: HID_KEYS.MetaLeft!, label: 'Win' },
};

/** Letter pad actions -> KeyboardEvent.code names (HID codes via
 * HID_KEYS). A letter goes through host.chord() like any discrete
 * key: planChord leaves sticky-held modifiers out of the press plan
 * (they are already down), and the pipeline consumes the armed ones
 * after the letter lands — locked modifiers stay held. */
const LETTER_ACTIONS: Record<string, string> = Object.fromEntries(
  [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => [
    `letter-${letter.toLowerCase()}`,
    `Key${letter}`,
  ]),
);

const NAV_ACTIONS: Record<string, string> = {
  'key-escape': 'escape',
  'key-tab': 'tab',
  'key-backspace': 'backspace',
  'key-enter': 'enter',
  'key-up': 'ArrowUp',
  'key-down': 'ArrowDown',
  'key-left': 'ArrowLeft',
  'key-right': 'ArrowRight',
  'key-space': 'Space',
};

const SHORTCUT_ACTIONS: Record<string, ShortcutAction> = {
  'sc-copy': 'copy',
  'sc-paste': 'paste',
  'sc-cut': 'cut',
  'sc-undo': 'undo',
  'sc-redo': 'redo',
  'sc-select-all': 'select-all',
  'sc-find': 'find',
  'sc-save': 'save',
  'sc-switch': 'switch-window',
  'sc-desktop': 'show-desktop',
  'sc-task': 'task-manager',
  'sc-lock': 'lock-screen',
  'sc-term-copy': 'terminal-copy',
};

const MOUSE_BUTTONS: Record<string, 1 | 2 | 3> = {
  'mouse-left': 1,
  'mouse-mid': 2,
  'mouse-right': 3,
};

const GLIDE_ACTIONS: Record<string, PadDirection> = {
  'glide-up': 'up',
  'glide-down': 'down',
  'glide-left': 'left',
  'glide-right': 'right',
};

export class ViewerKeyLayer extends HTMLElement {
  host: KeyLayerHost | null = null;

  private dock!: ViewerKeyDock;
  private card!: ViewerKeyCard;
  private heldBar!: ViewerHeldBar;
  private openCategory: CardCategory | null = null;
  private pinned = false;
  /** The controlled host's platform; shortcut chords and tips resolve
   * against it. Starts 'unknown' (Ctrl-based fallback) until the app
   * reports what the engine said. */
  private platform: HostPlatform = 'unknown';
  private pad = new DirectionPad();
  private glide = new GlideEngine();
  private glideFrame = 0;
  private scrollTag: HTMLElement | null = null;
  private scrollTagTimer = 0;
  /** Layout mode reported by the app; behaviour adapts to it. */
  private layoutMode: KeyLayoutMode = 'overlay';
  /** Landscape deck side: the decider watches the pointer half and
   * moves the deck to the other side (deck.css reads data-side). */
  private sideDecider = new DeckSideDecider();
  private lastPointerX = 0.5;
  private stageBusy = false;
  private layerPointers = new Set<number>();
  private buttonsHeld = 0;
  private padDrag = false;
  private sideTimer = 0;
  private tapSurface: HTMLElement | null = null;
  /** Touchpad scroll quantization: finger pixels accumulate here and
   * a whole wheel step is sent the moment one completes, per axis. */
  private padScrollV = new ScrollAccumulator(PAD_SCROLL_PX_PER_STEP);
  private padScrollH = new ScrollAccumulator(PAD_SCROLL_PX_PER_STEP);

  connectedCallback(): void {
    this.innerHTML = `
      <ra-modifier-held-bar class="kd-held"></ra-modifier-held-bar>
      <div class="kd-scroll-tag" data-scroll-tag hidden>正在滚动</div>
      <ra-key-dock class="kd-dock"></ra-key-dock>
      <ra-key-card class="kd-card" hidden></ra-key-card>`;
    this.scrollTag = this.querySelector<HTMLElement>('[data-scroll-tag]');
    const dock = this.querySelector('ra-key-dock');
    if (!(dock instanceof ViewerKeyDock)) throw new Error('Key dock is unavailable');
    this.dock = dock;
    const card = this.querySelector('ra-key-card');
    if (!(card instanceof ViewerKeyCard)) throw new Error('Key card is unavailable');
    this.card = card;
    const heldBar = this.querySelector('ra-modifier-held-bar');
    if (!(heldBar instanceof ViewerHeldBar)) throw new Error('Held-modifier bar is unavailable');
    this.heldBar = heldBar;
    this.dock.onCategory = (category) => this.toggleCategory(category);
    this.dock.onSideChange = () => {
      if (this.openCategory) this.positionCard();
    };
    this.card.onAction = (action) => this.dispatch(action);
    this.card.onPressPhase = (action, phase) => {
      this.buttonsHeld = Math.max(0, this.buttonsHeld + (phase === 'down' ? 1 : -1));
      const button = MOUSE_BUTTONS[action];
      if (button) {
        this.host?.pointerButton(button, phase);
      } else {
        const dir = GLIDE_ACTIONS[action];
        if (dir) this.glidePhase(dir, phase);
      }
      if (phase === 'up') this.evaluateSide();
    };
    this.card.onPinToggle = (pinned) => {
      this.pinned = pinned;
    };
    this.card.onPadIntent = (intent) => this.handlePadIntent(intent);
    this.heldBar.onReleaseAll = () => this.host?.releaseModifiers();
    // A tap on the stage outside the layer closes an unpinned card and
    // is consumed (same rule as the app's summoned bars): the tap that
    // dismisses must not also click the remote. Overlay mode only —
    // in the split layouts the card covers nothing, so stage taps are
    // the user's to keep. The layer now lives in the deck region, so
    // the tap surface is the whole viewer, not the parent element.
    this.tapSurface = this.closest<HTMLElement>('.viewer') ?? this.parentElement;
    this.tapSurface?.addEventListener('pointerdown', this.onStageTap, { capture: true });
    // Track fingers on the layer itself: while any operation is in
    // flight the landscape deck must not switch sides.
    this.addEventListener('pointerdown', this.onLayerPointerDown);
    this.addEventListener('pointerup', this.onLayerPointerUp);
    this.addEventListener('pointercancel', this.onLayerPointerUp);
    this.applyDeckSide();
  }

  disconnectedCallback(): void {
    this.stopGlide();
    clearTimeout(this.sideTimer);
    this.tapSurface?.removeEventListener('pointerdown', this.onStageTap, { capture: true });
    this.tapSurface = null;
  }

  /** Report the layout mode (the app derives it from the viewport).
   * Leaving overlay mode drops the card's floating placement so the
   * split layout's in-flow geometry takes over. */
  setLayoutMode(mode: KeyLayoutMode): void {
    if (mode === this.layoutMode) return;
    this.layoutMode = mode;
    if (mode !== 'overlay') {
      this.card.style.left = '';
      this.card.style.right = '';
      this.card.style.bottom = '';
    } else if (this.openCategory) {
      requestAnimationFrame(() => this.positionCard());
    }
    this.evaluateSide();
  }

  /** Feed the shared pointer position (frame fraction) for the
   * landscape deck-side decision. */
  notePointer(x: number): void {
    this.lastPointerX = x;
    this.evaluateSide();
  }

  /** Report a stage drag starting or ending (deck-side busy input). */
  setStageBusy(busy: boolean): void {
    if (busy === this.stageBusy) return;
    this.stageBusy = busy;
    this.evaluateSide();
  }

  private readonly onLayerPointerDown = (event: PointerEvent): void => {
    this.layerPointers.add(event.pointerId);
    this.evaluateSide();
  };

  private readonly onLayerPointerUp = (event: PointerEvent): void => {
    this.layerPointers.delete(event.pointerId);
    this.evaluateSide();
  };

  /** Whether an operation is in flight: a stage drag, a finger on the
   * deck, a held press-phase key, a touchpad drag, an active glide,
   * or a sticky modifier still held or locked. */
  private sideBusy(): boolean {
    if (this.stageBusy || this.layerPointers.size > 0) return true;
    if (this.buttonsHeld > 0 || this.padDrag || this.glideFrame !== 0) return true;
    return (this.host?.modifierStates() ?? []).some((mod) => mod.state !== 'off');
  }

  /** Run one deck-side sample; on a switch, mirror the new side into
   * the deck region. A pending switch re-arms a one-shot re-check so
   * a parked pointer still completes its dwell. */
  private evaluateSide(): void {
    clearTimeout(this.sideTimer);
    if (this.layoutMode !== 'landscape') return;
    const next = this.sideDecider.sample({
      x: this.lastPointerX,
      busy: this.sideBusy(),
      now: performance.now(),
    });
    if (next) this.applyDeckSide();
    if (this.sideDecider.pending) {
      this.sideTimer = window.setTimeout(() => this.evaluateSide(), 650);
    }
  }

  private applyDeckSide(): void {
    const deck = this.parentElement;
    if (deck) deck.dataset.side = this.sideDecider.side;
  }

  /** Set the controlled host's platform. An open shortcut card is
   * re-rendered so its tips and disabled keys match the new platform. */
  setPlatform(platform: HostPlatform): void {
    if (platform === this.platform) return;
    this.platform = platform;
    if (this.openCategory === 'shortcut') {
      this.card.show(shortcutCardSpec(this.platform), this.pinned);
      requestAnimationFrame(() => this.positionCard());
    }
  }

  /** Close any open card (session teardown, orientation flip). */
  closeCard(): void {
    this.stopGlide();
    this.hideScrollTag();
    this.layerPointers.clear();
    this.buttonsHeld = 0;
    this.padDrag = false;
    this.openCategory = null;
    this.card.hide();
    this.dock.setActive(null);
  }

  /** Route one touchpad intent. Glide pixels become normalized
   * pointer deltas through the pad's acceleration gain, scaled by
   * the stage size; scroll pixels quantize into whole wheel steps
   * (natural direction: the content follows the fingers). */
  private handlePadIntent(intent: TouchpadIntent): void {
    const host = this.host;
    if (!host) return;
    switch (intent.type) {
      case 'glide': {
        const box = host.stageBox();
        if (box.width === 0 || box.height === 0) return;
        const gain = padGain(intent.speed);
        host.pointerGlide((intent.dx * gain) / box.width, (intent.dy * gain) / box.height);
        return;
      }
      case 'scroll': {
        const vertical = this.padScrollV.add(intent.dy);
        if (vertical !== 0) host.wheel('vertical', vertical);
        const horizontal = this.padScrollH.add(intent.dx);
        if (horizontal !== 0) host.wheel('horizontal', horizontal);
        if (vertical !== 0 || horizontal !== 0) this.flashScrollTag();
        return;
      }
      case 'tap':
        host.click();
        return;
      case 'twoFingerTap':
        host.rightClick();
        return;
      case 'dragStart':
        this.padDrag = true;
        host.pointerButton(1, 'down');
        return;
      case 'dragEnd':
        this.padDrag = false;
        host.pointerButton(1, 'up');
        this.evaluateSide();
        return;
      case 'fingers':
        return;
    }
  }

  /** Show the "scrolling" capsule while pad scroll steps land; it
   * fades shortly after the last one. The protocol carries no
   * focused-window title, so the capsule stays generic. */
  private flashScrollTag(): void {
    if (!this.scrollTag) return;
    this.scrollTag.hidden = false;
    clearTimeout(this.scrollTagTimer);
    this.scrollTagTimer = window.setTimeout(() => this.hideScrollTag(), 900);
  }

  private hideScrollTag(): void {
    clearTimeout(this.scrollTagTimer);
    if (this.scrollTag) this.scrollTag.hidden = true;
  }

  /** One glide key phase: a fresh press nudges one tap step, then the
   * glide engine takes over for as long as any direction stays held. */
  private glidePhase(dir: PadDirection, phase: 'down' | 'up'): void {
    if (phase === 'down') {
      const wasActive = this.pad.active;
      if (!this.pad.press(dir)) return;
      if (!wasActive) {
        const v = PAD_VECTORS[dir];
        this.host?.pointerGlide(v.x * PAD_TAP_STEP, v.y * PAD_TAP_STEP);
      }
      this.retargetGlide();
      return;
    }
    if (this.pad.release(dir)) this.retargetGlide();
    if (!this.pad.active) this.stopGlide();
  }

  /** Point the glide engine at the pad's current combined vector. */
  private retargetGlide(): void {
    const { x, y } = this.pad.vector();
    this.glide.press(x, y, performance.now());
    if (this.pad.active && !this.glideFrame) {
      const step = () => {
        const { dx, dy } = this.glide.tick(performance.now());
        if (dx !== 0 || dy !== 0) this.host?.pointerGlide(dx, dy);
        this.glideFrame = this.glide.held ? requestAnimationFrame(step) : 0;
      };
      this.glideFrame = requestAnimationFrame(step);
    }
  }

  private stopGlide(): void {
    cancelAnimationFrame(this.glideFrame);
    this.glideFrame = 0;
    this.glide.release();
    this.pad.releaseAll();
  }

  /** Re-render the badge, the held bar and an open modifier card. */
  refreshModifiers(): void {
    const states = this.host?.modifierStates() ?? [];
    const held = states.filter((mod) => mod.state !== 'off');
    this.dock.setModBadge(held.length);
    this.heldBar.render(
      held.map((mod) => ({ label: mod.label, locked: mod.state === 'locked' })),
    );
    if (this.openCategory === 'mod') {
      for (const [action, mod] of Object.entries(MOD_ACTIONS)) {
        const info = states.find((entry) => entry.code === mod.code);
        this.card.setKeyState(
          action,
          info?.state === 'armed' ? 'latch' : info?.state === 'locked' ? 'lock' : 'off',
        );
      }
    }
  }

  private readonly onStageTap = (event: PointerEvent): void => {
    if (this.layoutMode !== 'overlay') return;
    if (!this.openCategory || this.pinned) return;
    if (event.target instanceof Node && this.contains(event.target)) return;
    this.closeCard();
    event.stopPropagation();
    event.preventDefault();
  };

  private toggleCategory(category: KeyCategory): void {
    if (category === 'keyboard') {
      this.closeCard();
      this.host?.openKeyboard();
      return;
    }
    if (this.openCategory === category) {
      this.closeCard();
      return;
    }
    this.openCategory = category;
    this.card.show(
      category === 'shortcut' ? shortcutCardSpec(this.platform) : CARD_SPECS[category],
      this.pinned,
    );
    this.dock.setActive(category);
    this.refreshModifiers();
    requestAnimationFrame(() => this.positionCard());
  }

  /** Place the card beside the dock, tail aimed at the open category.
   * Overlay mode only: in the split layouts the card is in flow and
   * the deck's own geometry places it. */
  private positionCard(): void {
    if (this.layoutMode !== 'overlay') return;
    if (!this.openCategory) return;
    const anchor = this.dock.anchorFor(this.openCategory);
    if (!anchor) return;
    const hostBox = this.getBoundingClientRect();
    const anchorBox = anchor.getBoundingClientRect();
    const cardBox = this.card.getBoundingClientRect();
    const side = this.dock.dockSide;
    this.card.dataset.side = side;
    this.card.style.left = side === 'left' ? '74px' : 'auto';
    this.card.style.right = side === 'right' ? '74px' : 'auto';
    const anchorCentre = hostBox.bottom - (anchorBox.top + anchorBox.height / 2);
    const maxBottom = Math.max(8, hostBox.height - cardBox.height - 8);
    const bottom = Math.max(8, Math.min(anchorCentre - 46, maxBottom));
    this.card.style.bottom = `${bottom}px`;
    this.card.style.setProperty('--kd-tail-bottom', `${anchorCentre - bottom - 6}px`);
  }

  private dispatch(action: string): void {
    const host = this.host;
    if (!host) return;
    if (action === 'mouse-double') {
      host.doubleClick();
      return;
    }
    if (action === 'wheel-up' || action === 'wheel-down') {
      // The input pipeline's wheel sign follows the stage: negative
      // steps scroll down, positive steps scroll up.
      host.wheel('vertical', action === 'wheel-up' ? 1 : -1);
      return;
    }
    const mod = MOD_ACTIONS[action];
    if (mod) {
      host.toggleModifier(mod.code);
      return;
    }
    const nav = NAV_ACTIONS[action];
    if (nav) {
      const chord = chordById(nav);
      if (chord) host.chord(chord.codes);
      else if (HID_KEYS[nav] !== undefined) host.chord([HID_KEYS[nav]!]);
      return;
    }
    const letter = LETTER_ACTIONS[action];
    if (letter) {
      if (HID_KEYS[letter] !== undefined) host.chord([HID_KEYS[letter]!]);
      return;
    }
    const shortcut = SHORTCUT_ACTIONS[action];
    if (shortcut) {
      const chord = shortcutChord(shortcut, this.platform);
      if (chord) host.chord(chord.codes);
    }
  }
}

type CardCategory = Exclude<KeyCategory, 'keyboard'>;

define('ra-key-layer', ViewerKeyLayer);
