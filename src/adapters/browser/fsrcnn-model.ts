/**
 * FSRCNN-small (x2) weights, loaded from the packed binary in
 * public/models (see ATTRIBUTION.txt there for provenance: Saafke's
 * FSRCNN_Tensorflow, MIT License; architecture after Dong et al.,
 * ECCV 2016). The network runs on the luma plane in [0,255]:
 *
 *   conv 5x5  1->32 + PReLU    conv 1x1 32->5 + PReLU
 *   conv 3x3  5->5  + PReLU    conv 1x1  5->32 + PReLU
 *   conv 1x1 32->4, then depth-to-space x2 (no bias)
 *
 * Filters keep the frozen graph's [kh][kw][in][out] order; the binary
 * stores every tensor's floats sequentially in the order below, and
 * each layer descriptor records the flat offsets of its tensors.
 */
export interface FsrcnnLayer {
  kernel: number;
  inCh: number;
  outCh: number;
  /** Flat offsets into the shared weight array. alpha is -1 on the
   * final layer (no PReLU, no bias: bias then unused). */
  weights: number;
  bias: number;
  alpha: number;
}

export interface FsrcnnModel {
  weights: Float32Array;
  layers: FsrcnnLayer[];
}

const ORDER: ReadonlyArray<{ name: string; count: number }> = [
  { name: 'f1', count: 800 },
  { name: 'b1', count: 32 },
  { name: 'alpha1', count: 32 },
  { name: 'f2', count: 160 },
  { name: 'b2', count: 5 },
  { name: 'alpha2', count: 5 },
  { name: 'f3', count: 225 },
  { name: 'b3', count: 5 },
  { name: 'alpha3', count: 5 },
  { name: 'f4', count: 160 },
  { name: 'b4', count: 32 },
  { name: 'alpha4', count: 32 },
  { name: 'f5', count: 128 },
];

const LAYER_DEFS: ReadonlyArray<{
  kernel: number;
  inCh: number;
  outCh: number;
  f: string;
  b: string | null;
  a: string | null;
}> = [
  { kernel: 5, inCh: 1, outCh: 32, f: 'f1', b: 'b1', a: 'alpha1' },
  { kernel: 1, inCh: 32, outCh: 5, f: 'f2', b: 'b2', a: 'alpha2' },
  { kernel: 3, inCh: 5, outCh: 5, f: 'f3', b: 'b3', a: 'alpha3' },
  { kernel: 1, inCh: 5, outCh: 32, f: 'f4', b: 'b4', a: 'alpha4' },
  { kernel: 1, inCh: 32, outCh: 4, f: 'f5', b: null, a: null },
];

export function parseFsrcnnWeights(data: ArrayBuffer): FsrcnnModel {
  const view = new DataView(data);
  const magic = String.fromCharCode(...new Uint8Array(data, 0, 4));
  if (magic !== 'FSR1') throw new Error('fsrcnn weights: bad magic');
  if (view.getUint32(4, true) !== 1) throw new Error('fsrcnn weights: bad version');
  let offset = 8;
  const tensors = new Map<string, number>();
  const total = ORDER.reduce((sum, t) => sum + t.count, 0);
  const weights = new Float32Array(total);
  let cursor = 0;
  for (const { name, count } of ORDER) {
    const stored = view.getUint32(offset, true);
    offset += 4;
    if (stored !== count) throw new Error(`fsrcnn weights: ${name} has ${stored}, want ${count}`);
    tensors.set(name, cursor);
    for (let i = 0; i < count; i++) {
      weights[cursor + i] = view.getFloat32(offset, true);
      offset += 4;
    }
    cursor += count;
  }
  const at = (name: string | null) => (name === null ? -1 : (tensors.get(name) ?? -1));
  return {
    weights,
    layers: LAYER_DEFS.map((def) => ({
      kernel: def.kernel,
      inCh: def.inCh,
      outCh: def.outCh,
      weights: at(def.f),
      bias: at(def.b),
      alpha: at(def.a),
    })),
  };
}

export async function loadFsrcnnModel(url: string): Promise<FsrcnnModel> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`fsrcnn weights: HTTP ${response.status}`);
  return parseFsrcnnWeights(await response.arrayBuffer());
}
