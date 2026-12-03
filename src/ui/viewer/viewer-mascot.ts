// Idle mascot overlay: while the session is connected and untouched the
// plush bunny badge sits in the middle of the stage, playing its idle
// clip; the moment the user operates it tucks away to a small corner
// avatar, and it comes back to the middle once the session is watching
// and idle again. This component is display only — the app owns the
// state inputs (session frame, idle clock, gestures) and sets the mode;
// clicking the corner avatar asks the app to recall it via onRecall.
//
// The two badges (center, corner) have fixed geometry; a mode change is
// a pure opacity/transform crossfade between them. Animating the badge
// box itself (width/left/top) made the video rescale every frame and
// judder, and hiding the video with display:none restarted playback
// with a visible flash — neither happens here: the still image is
// always painted under the video, and the video only fades in once it
// can play, so mode changes and loop restarts never show a hard cut.
import { define } from '../shared/dom.js';

export type MascotMode = 'center' | 'corner';

export class ViewerMascot extends HTMLElement {
  onRecall: (() => void) | null = null;

  private video: HTMLVideoElement | null = null;
  private currentMode: MascotMode = 'corner';

  connectedCallback(): void {
    this.innerHTML = `
      <div class="mascot mascot--center">
        <img class="mascot__still" src="mascot.webp" alt="" draggable="false" />
        <video
          class="mascot__video"
          src="mascot.mp4"
          poster="mascot.webp"
          muted
          loop
          playsinline
          preload="metadata"
        ></video>
      </div>
      <div class="mascot mascot--corner">
        <img class="mascot__still" src="mascot.webp" alt="" draggable="false" />
      </div>`;
    this.setAttribute('role', 'img');
    this.setAttribute('aria-label', '吉祥物');
    this.dataset.mode = this.currentMode;
    this.video = this.querySelector('video');
    // The still underneath is pixel-identical to the poster, so fading
    // the video in over it once it can play is seamless.
    this.video?.addEventListener('canplay', () => this.video?.classList.add('is-ready'));
    // If the clip cannot load (missing file, unsupported codec) the
    // still image stays as the badge — never a broken frame.
    this.video?.addEventListener('error', () => {
      this.video?.remove();
      this.video = null;
    });
    // The corner avatar is the one interactive spot: its events must not
    // bubble into the app's activity listeners, or the recall click
    // would count as fresh activity and hide the badge it just recalled.
    this.addEventListener('pointerdown', (event) => {
      if (this.currentMode === 'corner') event.stopPropagation();
    });
    this.addEventListener('click', (event) => {
      if (this.currentMode !== 'corner') return;
      event.stopPropagation();
      this.onRecall?.();
    });
  }

  disconnectedCallback(): void {
    this.video?.pause();
  }

  get mode(): MascotMode {
    return this.currentMode;
  }

  /** Center plays the idle clip; corner pauses it (the still shows). */
  set mode(mode: MascotMode) {
    if (this.currentMode === mode) return;
    this.currentMode = mode;
    this.dataset.mode = mode;
    if (!this.video) return;
    if (mode === 'center') void this.video.play().catch(() => {});
    else this.video.pause();
  }
}

define('ra-viewer-mascot', ViewerMascot);
