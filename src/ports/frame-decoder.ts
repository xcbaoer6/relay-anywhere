export interface FrameDecoder {
  configure(codec: string, width: number, height: number): void;
  decode(data: Uint8Array, keyframe: boolean, timestamp: number): boolean;
  reset(): void;
  clear(): void;
  close(): void;
  setListeners(settled: (timestamp: number, presented: boolean) => void, error: () => void): void;
}
