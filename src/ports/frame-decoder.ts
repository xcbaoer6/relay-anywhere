// The decoder capability core needs: access units in, presented frames out.
// Adapters implement it (WebCodecs in the browser); core never touches a codec.
export interface FrameDecoder {
  /** (Re)configure for a new stream generation / resolution. */
  configure(codec: string, width: number, height: number): void;
  /** Feed one access unit in arrival order. */
  decode(data: Uint8Array, keyframe: boolean, timestampMicros: number): void;
  /** Drop decoder state ahead of a fresh keyframe (generation change, resize). */
  reset(): void;
  close(): void;
  /** Adapter hook: called for every frame actually presented. */
  setPresentListener(listener: ((presentedAtMs: number) => void) | null): void;
}
