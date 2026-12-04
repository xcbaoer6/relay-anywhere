// Idle mascot overlay: while the session is connected and untouched
// the plush bunny badge sits in the middle of the stage, playing its
// idle clip; the moment the user operates it disappears entirely, and
// it comes back to the middle once the session is watching and idle
// again. This component is display only — the app owns the state
// inputs (session frame, idle clock) and sets the mode. Nothing of
// the mascot stays on screen while the user works: a badge parked in
// a corner still covers the picture's content, so there is no corner
// mode.
//
// The still image is always painted under the video, and the video
// only fades in once it can play, so mode changes and loop restarts
// never show a hard cut; hiding is a fade plus visibility, never
// display:none on the video (which restarted playback with a flash).
import { define } from '../shared/dom.js';

export type MascotMode = 'center' | 'hidden';

export class ViewerMascot extends HTMLElement {
  private video: HTMLVideoElement | null = null;
  private currentMode: MascotMode = 'hidden';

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
  }

  disconnectedCallback(): void {
    this.video?.pause();
  }

  get mode(): MascotMode {
    return this.currentMode;
  }

  /** Center plays the idle clip; hidden pauses it (nothing shows). */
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
