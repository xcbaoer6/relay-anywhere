// Stage cursor overlay: draws the remote pointer on top of the video
// canvas at the shared pointer position. The engine sends the cursor
// shape out of band and the frames themselves carry no cursor, so the
// browser's CSS cursor is the only rendering for a real mouse — and a
// CSS cursor exists only under a hovering hardware pointer. Touch has
// no hover: without this overlay a touch user steers the remote pointer
// completely blind. The overlay therefore renders whenever the last
// placement came from a virtual source (touch, direction pad) and input is
// enabled; for real-pointer placements it stays hidden and the CSS
// cursor remains the single rendering (no double cursor). A remote
// placement (agent or another controller, reported by the engine)
// renders regardless of input being enabled — watching someone else
// work is exactly when the pointer must be visible.
import type { CursorMessage } from '../../core/protocol/nsl1.js';
import type { PointerOrigin } from '../../core/input/pointer-position.js';

interface CursorShape {
  url: string;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
}

/** Smallest on-screen cursor width, in CSS pixels (see layout()). */
const MIN_CURSOR_PX = 22;

export class StageCursor {
  readonly element = document.createElement('div');
  private shape: CursorShape | null = null;
  private fallback: CursorShape | null = null;
  private point = { x: 0.5, y: 0.5 };
  private origin: PointerOrigin = 'virtual';
  private enabled = false;
  /** Local view pan offset: the canvas is CSS-transformed by this much,
   * so the overlay (laid out from layout geometry) must follow it. */
  private pan = { x: 0, y: 0 };
  private observer: ResizeObserver | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.element.className = 'stage-cursor';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.style.display = 'none';
  }

  attach(parent: HTMLElement): void {
    parent.appendChild(this.element);
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(this.canvas);
  }

  detach(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  /**
   * Rasterize an engine cursor shape for the overlay and return the CSS
   * cursor value the stage applies to the canvas (null when the shape is
   * unusable, in which case the overlay falls back to the default arrow).
   */
  setShape(cursor: CursorMessage): string | null {
    const temp = document.createElement('canvas');
    temp.width = cursor.width;
    temp.height = cursor.height;
    const ctx = temp.getContext('2d');
    if (!ctx || cursor.width === 0 || cursor.height === 0) {
      this.clearShape();
      return null;
    }
    ctx.putImageData(new ImageData(cursor.pixels, cursor.width, cursor.height), 0, 0);
    const url = temp.toDataURL();
    this.shape = {
      url,
      width: cursor.width,
      height: cursor.height,
      hotX: cursor.hotX,
      hotY: cursor.hotY,
    };
    this.layout();
    return `url(${url}) ${cursor.hotX} ${cursor.hotY}, auto`;
  }

  clearShape(): void {
    this.shape = null;
    this.layout();
  }

  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    this.layout();
  }

  /** Record the latest shared pointer placement and redraw. */
  render(x: number, y: number, origin: PointerOrigin): void {
    this.point = { x, y };
    this.origin = origin;
    this.layout();
  }

  /** Follow the stage's local pan transform so the drawn pointer stays
   * glued to the panned frame. */
  setPan(x: number, y: number): void {
    this.pan = { x, y };
    this.layout();
  }

  private layout(): void {
    const shape = this.shape ?? (this.fallback ??= this.buildFallback());
    const { canvas } = this;
    const visible =
      this.origin === 'remote' || (this.enabled && this.origin === 'virtual');
    if (!visible || canvas.width === 0 || canvas.clientWidth === 0) {
      this.element.style.display = 'none';
      return;
    }
    // Faithful scaling shrinks the cursor with the picture: a 24 px
    // host cursor on a phone-width stage lands at ~7 px, which is
    // invisible in practice. Floor the rendered size so the pointer
    // stays findable on small screens; the hotspot scales with the
    // same factor, so the tip still sits exactly on the point.
    let scale = canvas.clientWidth / canvas.width;
    if (shape.width * scale < MIN_CURSOR_PX) scale = MIN_CURSOR_PX / shape.width;
    const width = shape.width * scale;
    const height = shape.height * scale;
    const el = this.element;
    el.style.display = 'block';
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    el.style.backgroundImage = `url(${shape.url})`;
    el.style.backgroundSize = `${width}px ${height}px`;
    const px =
      canvas.offsetLeft + this.point.x * canvas.clientWidth - shape.hotX * scale + this.pan.x;
    const py =
      canvas.offsetTop + this.point.y * canvas.clientHeight - shape.hotY * scale + this.pan.y;
    el.style.transform = `translate(${px}px, ${py}px)`;
  }

  /** Built-in arrow so a cursor is visible before the first engine shape. */
  private buildFallback(): CursorShape {
    const size = 32;
    const temp = document.createElement('canvas');
    temp.width = size;
    temp.height = size;
    const ctx = temp.getContext('2d')!;
    ctx.beginPath();
    ctx.moveTo(8, 3);
    ctx.lineTo(27, 20);
    ctx.lineTo(18.5, 21.5);
    ctx.lineTo(22, 29.5);
    ctx.lineTo(19, 31);
    ctx.lineTo(15, 23);
    ctx.lineTo(8, 28.5);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
    ctx.stroke();
    return { url: temp.toDataURL(), width: size, height: size, hotX: 8, hotY: 3 };
  }
}
