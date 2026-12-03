import type { FsrcnnModel } from './fsrcnn-model.js';
import {
  CAS_WGSL,
  COMPOSITE_WGSL,
  CONV_WGSL,
  GRID_X,
  GRID_Y,
  SCALE_WGSL,
  SEED_WGSL,
} from './webgpu-sr-shaders.js';

/**
 * Tier-2 super-resolution on WebGPU: the FSRCNN-small network from
 * fsrcnn-model.ts executed as compute-shader convolutions over a
 * channel-packed feature texture (same 4x2 quad layout as the WebGL2
 * fallback, but WebGPU texture row 0 is the image top, so weights are
 * used exactly as published — no kernel flip). Luma runs through the
 * network in [0,255]; the composite pass pixel-shuffles luma and
 * recombines it with bilinearly upsampled chroma, then a Lanczos
 * scale + CAS sharpen (same math as the WebGL2 tier-1, AMD FidelityFX
 * CAS reference, MIT License) presents it. When WebGPU is missing or
 * pipeline creation fails, `create` returns null and the caller falls
 * back to the WebGL2 engine.
 *
 * The WebGPU surface used here is typed structurally (the repo does
 * not depend on @webgpu/types); every object is the real platform
 * object at runtime.
 *
 * Split review (file length): this module is one class with one job —
 * the WebGPU SR engine. Its shader sources already live in
 * webgpu-sr-shaders.ts; what remains is the structural platform types
 * plus the pipeline orchestration, which share one lifecycle and are
 * not separable without inventing a second interface.
 */

interface GpuTextureLike {
  createView(): unknown;
  destroy(): void;
}
interface GpuBufferLike {
  destroy(): void;
}
interface GpuPassLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, group: unknown): void;
  dispatchWorkgroups(x: number, y: number): void;
  draw(vertices: number): void;
  end(): void;
}
interface GpuEncoderLike {
  beginComputePass(): GpuPassLike;
  beginRenderPass(descriptor: unknown): GpuPassLike;
  finish(): unknown;
}
interface GpuDeviceLike {
  queue: {
    submit(commands: unknown[]): void;
    writeBuffer(buffer: GpuBufferLike, offset: number, data: ArrayBuffer): void;
    copyExternalImageToTexture(source: unknown, destination: unknown, size: number[]): void;
  };
  createTexture(descriptor: unknown): GpuTextureLike;
  createBuffer(descriptor: unknown): GpuBufferLike;
  createSampler(descriptor: unknown): unknown;
  createShaderModule(descriptor: { code: string }): unknown;
  createComputePipeline(descriptor: unknown): unknown;
  createRenderPipeline(descriptor: unknown): unknown;
  createBindGroup(descriptor: unknown): unknown;
  createCommandEncoder(): GpuEncoderLike;
}
interface GpuCanvasContextLike {
  configure(descriptor: unknown): void;
  getCurrentTexture(): GpuTextureLike;
}

// WebGPU usage flags (GPUTextureUsage / GPUBufferUsage values).
const TEXTURE_BINDING = 0x04;
const TEX_COPY_DST = 0x02;
const TEX_STORAGE = 0x08;
const RENDER_ATTACHMENT = 0x10;
const BUF_UNIFORM = 0x40;
const BUF_COPY_DST = 0x08;
const BUF_STORAGE = 0x80;

interface SizedTextures {
  src: GpuTextureLike;
  featA: GpuTextureLike;
  featB: GpuTextureLike;
  hr: GpuTextureLike;
  out: GpuTextureLike;
  frameW: number;
  frameH: number;
  outW: number;
  outH: number;
}

export class SrGpuPipeline {
  private textures: SizedTextures | null = null;
  private readonly seedPipeline: unknown;
  private readonly convPipeline: unknown;
  private readonly compositePipeline: unknown;
  private readonly scalePipeline: unknown;
  private readonly casPipeline: unknown;
  private readonly sampler: unknown;
  private readonly weightsBuffer: GpuBufferLike;
  private readonly uniformBuffers: GpuBufferLike[] = [];
  private readonly format: string;

  private constructor(
    private readonly device: GpuDeviceLike,
    private readonly context: GpuCanvasContextLike,
    private readonly canvas: HTMLCanvasElement,
    private readonly model: FsrcnnModel,
  ) {
    this.format = 'bgra8unorm';
    const seedModule = device.createShaderModule({ code: SEED_WGSL });
    const convModule = device.createShaderModule({ code: CONV_WGSL });
    const compositeModule = device.createShaderModule({ code: COMPOSITE_WGSL });
    const scaleModule = device.createShaderModule({ code: SCALE_WGSL });
    const casModule = device.createShaderModule({ code: CAS_WGSL });
    this.seedPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: seedModule, entryPoint: 'main' },
    });
    this.convPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: convModule, entryPoint: 'main' },
    });
    const render = (module: unknown) =>
      device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
      });
    this.compositePipeline = render(compositeModule);
    this.scalePipeline = render(scaleModule);
    this.casPipeline = render(casModule);
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.weightsBuffer = device.createBuffer({
      size: model.weights.byteLength,
      usage: BUF_STORAGE | BUF_COPY_DST,
    });
    const weightsCopy = new ArrayBuffer(model.weights.byteLength);
    new Float32Array(weightsCopy).set(model.weights);
    device.queue.writeBuffer(this.weightsBuffer, 0, weightsCopy);
    for (let i = 0; i < 9; i++) {
      this.uniformBuffers.push(
        device.createBuffer({ size: 64, usage: BUF_UNIFORM | BUF_COPY_DST }),
      );
    }
    context.configure({ device, format: this.format, alphaMode: 'opaque' });
  }

  static async create(
    canvas: HTMLCanvasElement,
    model: FsrcnnModel,
  ): Promise<SrGpuPipeline | null> {
    try {
      const gpu = (navigator as unknown as { gpu?: {
        requestAdapter(): Promise<{ requestDevice(): Promise<GpuDeviceLike> } | null>;
      } }).gpu;
      if (!gpu) return null;
      const adapter = await gpu.requestAdapter();
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      const context = canvas.getContext('webgpu') as unknown as GpuCanvasContextLike | null;
      if (!context) return null;
      return new SrGpuPipeline(device, context, canvas, model);
    } catch {
      return null;
    }
  }

  /** Run the network on the source canvas and present at outW x outH. */
  present(
    source: HTMLCanvasElement,
    srcW: number,
    srcH: number,
    outW: number,
    outH: number,
    strength: number,
  ): boolean {
    const device = this.device;
    const tex = this.ensureTextures(srcW, srcH, outW, outH);
    if (!tex) return false;
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
    device.queue.copyExternalImageToTexture(
      { source },
      { texture: tex.src },
      [srcW, srcH],
    );
    const encoder = device.createCommandEncoder();
    const writeUniform = (slot: number, values: ArrayBuffer) => {
      const buffer = this.uniformBuffers[slot];
      if (buffer) device.queue.writeBuffer(buffer, 0, values);
      return buffer;
    };
    const uniform = (slot: number, fill: (view: DataView) => void) => {
      const data = new ArrayBuffer(64);
      fill(new DataView(data));
      return writeUniform(slot, data);
    };
    // Seed.
    {
      const params = uniform(0, (v) => {
        v.setUint32(0, srcW, true);
        v.setUint32(4, srcH, true);
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.seedPipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: (this.seedPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: tex.src.createView() },
          { binding: 1, resource: tex.featA.createView() },
          { binding: 2, resource: { buffer: params } },
        ],
      }));
      pass.dispatchWorkgroups(Math.ceil((srcW * GRID_X) / 8), Math.ceil((srcH * GRID_Y) / 8));
      pass.end();
    }
    // Convolutions, ping-ponging.
    let input = tex.featA;
    let output = tex.featB;
    this.model.layers.forEach((layer, index) => {
      const params = uniform(1 + index, (v) => {
        v.setUint32(0, srcW, true);
        v.setUint32(4, srcH, true);
        v.setUint32(8, GRID_X, true);
        v.setUint32(12, layer.inCh, true);
        v.setUint32(16, layer.outCh, true);
        v.setUint32(20, layer.kernel, true);
        v.setUint32(24, layer.weights, true);
        v.setInt32(28, layer.bias, true);
        v.setInt32(32, layer.alpha, true);
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.convPipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: (this.convPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: input.createView() },
          { binding: 1, resource: output.createView() },
          { binding: 2, resource: { buffer: this.weightsBuffer } },
          { binding: 3, resource: { buffer: params } },
        ],
      }));
      pass.dispatchWorkgroups(Math.ceil((srcW * GRID_X) / 8), Math.ceil((srcH * GRID_Y) / 8));
      pass.end();
      [input, output] = [output, input];
    });
    const renderPass = (
      pipeline: unknown,
      target: GpuTextureLike,
      entries: unknown[],
    ) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: target.createView(),
          loadOp: 'clear',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: (pipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
        entries,
      }));
      pass.draw(3);
      pass.end();
    };
    // Composite into the HR texture.
    {
      const params = uniform(6, (v) => {
        v.setUint32(0, srcW, true);
        v.setUint32(4, srcH, true);
        v.setUint32(8, GRID_X, true);
      });
      renderPass(this.compositePipeline, tex.hr, [
        { binding: 0, resource: input.createView() },
        { binding: 1, resource: tex.src.createView() },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: { buffer: params } },
      ]);
    }
    // Lanczos scale HR -> output size.
    {
      const params = uniform(7, (v) => {
        v.setFloat32(0, srcW * 2, true);
        v.setFloat32(4, srcH * 2, true);
      });
      renderPass(this.scalePipeline, tex.out, [
        { binding: 0, resource: tex.hr.createView() },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: params } },
      ]);
    }
    // CAS straight to the canvas.
    {
      const params = uniform(8, (v) => {
        v.setFloat32(0, 1 / outW, true);
        v.setFloat32(4, 1 / outH, true);
        v.setFloat32(8, strength, true);
      });
      renderPass(this.casPipeline, this.context.getCurrentTexture(), [
        { binding: 0, resource: tex.out.createView() },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: params } },
      ]);
    }
    device.queue.submit([encoder.finish()]);
    return true;
  }

  private ensureTextures(
    srcW: number,
    srcH: number,
    outW: number,
    outH: number,
  ): SizedTextures | null {
    const cur = this.textures;
    if (
      cur && cur.frameW === srcW && cur.frameH === srcH && cur.outW === outW && cur.outH === outH
    ) {
      return cur;
    }
    if (cur) {
      cur.src.destroy();
      cur.featA.destroy();
      cur.featB.destroy();
      cur.hr.destroy();
      cur.out.destroy();
    }
    const device = this.device;
    const feature = () =>
      device.createTexture({
        size: [srcW * GRID_X, srcH * GRID_Y],
        format: 'rgba16float',
        usage: TEXTURE_BINDING | TEX_STORAGE,
      });
    const next: SizedTextures = {
      src: device.createTexture({
        size: [srcW, srcH],
        format: this.format,
        usage: TEXTURE_BINDING | TEX_COPY_DST | RENDER_ATTACHMENT,
      }),
      featA: feature(),
      featB: feature(),
      hr: device.createTexture({
        size: [srcW * 2, srcH * 2],
        format: this.format,
        usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
      }),
      out: device.createTexture({
        size: [outW, outH],
        format: this.format,
        usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
      }),
      frameW: srcW,
      frameH: srcH,
      outW,
      outH,
    };
    this.textures = next;
    return next;
  }

  dispose(): void {
    if (this.textures) {
      this.textures.src.destroy();
      this.textures.featA.destroy();
      this.textures.featB.destroy();
      this.textures.hr.destroy();
      this.textures.out.destroy();
      this.textures = null;
    }
    this.weightsBuffer.destroy();
    for (const buffer of this.uniformBuffers) buffer.destroy();
  }
}
