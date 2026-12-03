import type { FrameEnhancer } from '../../ports/frame-enhancer.js';
import { loadFsrcnnModel, type FsrcnnModel } from './fsrcnn-model.js';
import { SrGlPipeline } from './webgl-sr.js';
import { SrGpuPipeline } from './webgpu-sr.js';
import { SharpenPipeline } from './webgl-sharpen.js';

/**
 * Browser FrameEnhancer: owns the overlay canvases and the three
 * rendering engines — the WebGL2 Lanczos+CAS pipeline (tier 1), the
 * WebGPU FSRCNN engine and its WebGL2 fallback (tier 2). The source
 * frame is uploaded once per sampled frame and shared by the motion
 * measurement and whichever tier presents it. SR engines initialise
 * lazily on first use; until one is ready, an SR request is served by
 * the sharpen pipeline so the picture never waits on the model.
 */

const SHARPEN_STRENGTH = 0.65;
const MAX_DPR = 2;

export function createFrameEnhancer(modelUrl: string): FrameEnhancer | null {
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;
  return new BrowserFrameEnhancer(gl, glCanvas, modelUrl);
}

class BrowserFrameEnhancer implements FrameEnhancer {
  readonly element: HTMLDivElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly gpuCanvas: HTMLCanvasElement;
  private readonly sharpen: SharpenPipeline;
  private srcTexture: WebGLTexture | null = null;
  private srcW = 0;
  private srcH = 0;
  private outW = 0;
  private outH = 0;
  private lastSource: HTMLCanvasElement | null = null;
  private srState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  private srReason = '';
  private srGpu: SrGpuPipeline | null = null;
  private srGl: SrGlPipeline | null = null;
  private activeSurface: 'gl' | 'gpu' = 'gl';

  constructor(
    private readonly gl: WebGL2RenderingContext,
    glCanvas: HTMLCanvasElement,
    private readonly modelUrl: string,
  ) {
    this.glCanvas = glCanvas;
    this.gpuCanvas = document.createElement('canvas');
    this.element = document.createElement('div');
    this.element.className = 'stage-enhance';
    this.element.append(glCanvas, this.gpuCanvas);
    this.sharpen = new SharpenPipeline(gl);
  }

  get srAvailable(): boolean {
    return this.srState !== 'failed';
  }

  get srUnavailableReason(): string | null {
    return this.srState === 'failed' ? this.srReason : null;
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    const scale = Math.min(devicePixelRatio || 1, MAX_DPR);
    const width = Math.max(1, Math.round(cssWidth * scale));
    const height = Math.max(1, Math.round(cssHeight * scale));
    if (width === this.outW && height === this.outH) return;
    this.outW = width;
    this.outH = height;
    this.glCanvas.width = width;
    this.glCanvas.height = height;
  }

  sample(source: HTMLCanvasElement): number | null {
    const gl = this.gl;
    const width = source.width;
    const height = source.height;
    if (width === 0 || height === 0) return null;
    this.lastSource = source;
    if (!this.srcTexture || width !== this.srcW || height !== this.srcH) {
      if (this.srcTexture) gl.deleteTexture(this.srcTexture);
      this.srcTexture = gl.createTexture();
      this.srcW = width;
      this.srcH = height;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.srcTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    return this.sharpen.measureMotion(this.srcTexture);
  }

  present(tier: 'sharpen' | 'sr'): number | null {
    if (!this.srcTexture || this.outW === 0) return null;
    const started = performance.now();
    if (tier === 'sr' && this.presentSr()) {
      return performance.now() - started;
    }
    this.showSurface('gl');
    this.sharpen.presentScaled(
      this.srcTexture,
      this.srcW,
      this.srcH,
      this.outW,
      this.outH,
      SHARPEN_STRENGTH,
    );
    return performance.now() - started;
  }

  private presentSr(): boolean {
    if (this.srState === 'idle') void this.initSr();
    if (this.srState !== 'ready') return false;
    if (this.srGpu && this.lastSource) {
      const ok = this.srGpu.present(
        this.lastSource,
        this.srcW,
        this.srcH,
        this.outW,
        this.outH,
        SHARPEN_STRENGTH,
      );
      if (ok) this.showSurface('gpu');
      return ok;
    }
    if (this.srGl && this.srcTexture) {
      const hr = this.srGl.present(this.srcTexture, this.srcW, this.srcH);
      if (!hr) return false;
      this.showSurface('gl');
      this.sharpen.presentScaled(hr.texture, hr.width, hr.height, this.outW, this.outH, SHARPEN_STRENGTH);
      return true;
    }
    return false;
  }

  private async initSr(): Promise<void> {
    this.srState = 'loading';
    let model: FsrcnnModel;
    try {
      model = await loadFsrcnnModel(this.modelUrl);
    } catch {
      this.srState = 'failed';
      this.srReason = '超分模型加载失败';
      return;
    }
    const gpu = await SrGpuPipeline.create(this.gpuCanvas, model);
    if (gpu) {
      this.srGpu = gpu;
      this.srState = 'ready';
      return;
    }
    if (SrGlPipeline.supported(this.gl)) {
      try {
        this.srGl = new SrGlPipeline(this.gl, model);
        this.srState = 'ready';
        return;
      } catch {
        // fall through to the failure state below
      }
    }
    this.srState = 'failed';
    this.srReason = '此浏览器不支持 WebGPU / WebGL2 浮点渲染，超分不可用';
  }

  private showSurface(which: 'gl' | 'gpu'): void {
    if (this.activeSurface === which) return;
    this.activeSurface = which;
    this.glCanvas.style.display = which === 'gl' ? '' : 'none';
    this.gpuCanvas.style.display = which === 'gpu' ? '' : 'none';
  }

  dispose(): void {
    this.sharpen.dispose();
    this.srGl?.dispose();
    this.srGpu?.dispose();
    if (this.srcTexture) this.gl.deleteTexture(this.srcTexture);
    this.element.remove();
  }
}
