// Visual element detection adapter (Set-of-Mark layer).
//
// DOM and accessibility lists cannot see canvas-drawn or unnamed
// controls. This adapter runs the OmniParser icon_detect detector
// (Microsoft, MIT weights; ONNX export, ~12 MB) locally on a screen
// capture and returns numbered marks with exact centers, so the agent
// clicks by number instead of guessing coordinates from a screenshot.
// The capture itself is never returned unless the agent explicitly
// asks for the annotated image.
//
// Model resolution order: RELAY_MARKS_MODEL env, then
// <stateDir>/models/icon-detect.onnx (fetched by install.sh). When the
// model is absent the adapter throws MARKS_MODEL_MISSING with the fix,
// and every other tool keeps working.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { AdapterError } from "./agent-desktop.js";

export interface Mark {
  mark: string;
  center: { x: number; y: number };
  box: [number, number, number, number];
  confidence: number;
  source: "vision";
}

const SIZE = 640;
const CONFIDENCE = 0.25;

type OrtModule = typeof import("onnxruntime-node");
type PngModule = typeof import("pngjs");

export class MarksAdapter {
  private sessionPromise: Promise<unknown> | null = null;
  private lastMarks: Mark[] = [];

  constructor(private readonly stateDir: string) {}

  private modelPath(): string {
    const fromEnv = process.env.RELAY_MARKS_MODEL;
    if (fromEnv) return fromEnv;
    return join(this.stateDir, "models", "icon-detect.onnx");
  }

  private async session(): Promise<{ ort: OrtModule; session: never }> {
    const path = this.modelPath();
    if (!existsSync(path)) {
      throw new AdapterError(
        "MARKS_MODEL_MISSING",
        `visual detection model not found at ${path}; run install.sh again or set RELAY_MARKS_MODEL`,
      );
    }
    if (!this.sessionPromise) {
      this.sessionPromise = (async () => {
        const ort = (await import("onnxruntime-node")) as OrtModule;
        const session = await ort.InferenceSession.create(path, { executionProviders: ["cpu"] });
        return { ort, session };
      })();
    }
    return this.sessionPromise as Promise<{ ort: OrtModule; session: never }>;
  }

  /** Detect clickable marks in a PNG screen capture. */
  async detect(pngBytes: Uint8Array): Promise<Mark[]> {
    const { PNG } = (await import("pngjs")) as PngModule;
    const png = PNG.sync.read(Buffer.from(pngBytes));
    const { width: W, height: H, data } = png;
    const scale = Math.min(SIZE / W, SIZE / H);
    const nw = Math.round(W * scale);
    const nh = Math.round(H * scale);
    const padX = Math.floor((SIZE - nw) / 2);
    const padY = Math.floor((SIZE - nh) / 2);
    const input = new Float32Array(3 * SIZE * SIZE).fill(114 / 255);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(H - 1, Math.floor(y / scale));
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(W - 1, Math.floor(x / scale));
        const si = (sy * W + sx) * 4;
        const dx = x + padX;
        const dy = y + padY;
        input[dy * SIZE + dx] = data[si] / 255;
        input[SIZE * SIZE + dy * SIZE + dx] = data[si + 1] / 255;
        input[2 * SIZE * SIZE + dy * SIZE + dx] = data[si + 2] / 255;
      }
    }
    const { ort, session } = (await this.session()) as {
      ort: OrtModule;
      session: {
        inputNames: string[];
        outputNames: string[];
        run(feeds: Record<string, unknown>): Promise<Record<string, { dims: number[]; data: Float32Array }>>;
      };
    };
    const out = await session.run({
      [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]),
    });
    const o = out[session.outputNames[0]];
    const n = o.dims[2];
    const d = o.data;
    interface Box { x1: number; y1: number; x2: number; y2: number; conf: number }
    const boxes: Box[] = [];
    for (let i = 0; i < n; i++) {
      const conf = d[4 * n + i];
      if (conf < CONFIDENCE) continue;
      const cx = d[i];
      const cy = d[n + i];
      const w = d[2 * n + i];
      const h = d[3 * n + i];
      boxes.push({
        x1: (cx - w / 2 - padX) / scale / W,
        y1: (cy - h / 2 - padY) / scale / H,
        x2: (cx + w / 2 - padX) / scale / W,
        y2: (cy + h / 2 - padY) / scale / H,
        conf,
      });
    }
    boxes.sort((a, b) => b.conf - a.conf);
    const kept: Box[] = [];
    for (const b of boxes) {
      const area = (b.x2 - b.x1) * (b.y2 - b.y1);
      if (area <= 0 || area > 0.9) continue;
      let dup = false;
      for (const k of kept) {
        const ix = Math.max(0, Math.min(b.x2, k.x2) - Math.max(b.x1, k.x1));
        const iy = Math.max(0, Math.min(b.y2, k.y2) - Math.max(b.y1, k.y1));
        const inter = ix * iy;
        const union = area + (k.x2 - k.x1) * (k.y2 - k.y1) - inter;
        if (inter / union > 0.5) {
          dup = true;
          break;
        }
      }
      if (!dup) kept.push(b);
    }
    // Reading order (top-to-bottom, left-to-right) so numbers are stable
    // for a human comparing with the annotated image.
    kept.sort((a, b) => (Math.abs(a.y1 - b.y1) > 0.03 ? a.y1 - b.y1 : a.x1 - b.x1));
    this.lastMarks = kept.map((b, i) => ({
      mark: `@m${i + 1}`,
      center: { x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 },
      box: [b.x1, b.y1, b.x2, b.y2],
      confidence: Math.round(b.conf * 100) / 100,
      source: "vision" as const,
    }));
    return this.lastMarks;
  }

  /** Resolve a mark id from the latest detection to its center. */
  resolve(mark: string): Mark {
    const found = this.lastMarks.find((m) => m.mark === mark);
    if (!found) {
      throw new AdapterError(
        "STALE_MARK",
        `mark ${mark} is not in the latest screen_marks result; run screen_marks again`,
      );
    }
    return found;
  }

  /** Draw numbered boxes over the capture (only on explicit request). */
  async annotate(pngBytes: Uint8Array, marks: Mark[]): Promise<Uint8Array> {
    const { PNG } = (await import("pngjs")) as PngModule;
    const png = PNG.sync.read(Buffer.from(pngBytes));
    const { width: W, height: H, data } = png;
    const setPx = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = (y * W + x) * 4;
      data[i] = 255;
      data[i + 1] = 0;
      data[i + 2] = 128;
      data[i + 3] = 255;
    };
    // 3x5 digit glyphs, scaled x3.
    const glyphs: Record<string, string[]> = {
      "0": ["111", "101", "101", "101", "111"], "1": ["010", "110", "010", "010", "111"],
      "2": ["111", "001", "111", "100", "111"], "3": ["111", "001", "111", "001", "111"],
      "4": ["101", "101", "111", "001", "001"], "5": ["111", "100", "111", "001", "111"],
      "6": ["111", "100", "111", "101", "111"], "7": ["111", "001", "010", "010", "010"],
      "8": ["111", "101", "111", "101", "111"], "9": ["111", "101", "111", "001", "111"],
    };
    for (const m of marks) {
      const x1 = Math.round(m.box[0] * W);
      const y1 = Math.round(m.box[1] * H);
      const x2 = Math.round(m.box[2] * W);
      const y2 = Math.round(m.box[3] * H);
      for (let t = 0; t < 3; t++) {
        for (let x = x1; x <= x2; x++) { setPx(x, y1 + t); setPx(x, y2 - t); }
        for (let y = y1; y <= y2; y++) { setPx(x1 + t, y); setPx(x2 - t, y); }
      }
      const label = m.mark.slice(2);
      let lx = x1;
      const ly = Math.max(0, y1 - 18);
      for (const ch of label) {
        const g = glyphs[ch];
        if (!g) continue;
        g.forEach((row, gy) =>
          row.split("").forEach((bit, gx) => {
            if (bit !== "1") return;
            for (let dy = 0; dy < 3; dy++)
              for (let dx = 0; dx < 3; dx++) setPx(lx + gx * 3 + dx, ly + gy * 3 + dy);
          }),
        );
        lx += 12;
      }
    }
    return PNG.sync.write(png);
  }
}
