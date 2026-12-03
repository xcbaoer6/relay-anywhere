import type { FsrcnnModel } from './fsrcnn-model.js';
import {
  FULLSCREEN_VERTEX,
  compileProgram,
  createTexture,
  destroyTexture,
  fullscreenVao,
  type GlTexture,
} from './gl-util.js';

/**
 * Tier-2 super-resolution on WebGL2 (the fallback when WebGPU is
 * unavailable): the FSRCNN-small network from fsrcnn-model.ts executed
 * as fragment-shader convolutions. Feature maps are channel-packed
 * into one wide float texture (a 4x2 grid of channel quads, 4 channels
 * per texel). WebGL texture row 0 is the image bottom while the
 * reference weights assume row 0 at the top, so kernel rows are
 * flipped when the weight texture is built and the depth-to-space
 * parity is mirrored vertically — the composition is exactly the
 * reference network applied to the flipped plane, which the display
 * convention flips back. Luma runs through the network in [0,255];
 * chroma is upsampled bilinearly and recombined in the composite.
 */

const WEIGHT_TEX_W = 128;

const SEED_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform ivec2 uFrame;
in vec2 vUv;
out vec4 oColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (p.x >= uFrame.x || p.y >= uFrame.y) { oColor = vec4(0.0); return; }
  vec3 rgb = texture(uSrc, (vec2(p) + 0.5) / vec2(uFrame)).rgb;
  float y = dot(rgb, vec3(0.299, 0.587, 0.114)) * 255.0;
  oColor = vec4(y, 0.0, 0.0, 0.0);
}`;

const CONV_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uIn;
uniform sampler2D uW;
uniform ivec2 uFrame;
uniform ivec2 uGrid;
uniform int uInCh;
uniform int uOutCh;
uniform int uKernel;
uniform int uWOff;
uniform int uBOff;
uniform int uAOff;
out vec4 oColor;
float wAt(int i) {
  vec4 v = texelFetch(uW, ivec2((i >> 2) % ${WEIGHT_TEX_W}, (i >> 2) / ${WEIGHT_TEX_W}), 0);
  int c = i & 3;
  return c == 0 ? v.r : c == 1 ? v.g : c == 2 ? v.b : v.a;
}
float inAt(int ch, int x, int y) {
  if (x < 0 || y < 0 || x >= uFrame.x || y >= uFrame.y) return 0.0;
  int q = ch >> 2;
  ivec2 p = ivec2((q % uGrid.x) * uFrame.x + x, (q / uGrid.x) * uFrame.y + y);
  vec4 v = texelFetch(uIn, p, 0);
  int c = ch & 3;
  return c == 0 ? v.r : c == 1 ? v.g : c == 2 ? v.b : v.a;
}
void main() {
  ivec2 op = ivec2(gl_FragCoord.xy);
  int quadX = op.x / uFrame.x;
  int quadY = op.y / uFrame.y;
  int outQuad = quadY * uGrid.x + quadX;
  int x = op.x - quadX * uFrame.x;
  int y = op.y - quadY * uFrame.y;
  int pad = uKernel / 2;
  vec4 result = vec4(0.0);
  for (int comp = 0; comp < 4; comp++) {
    int co = outQuad * 4 + comp;
    if (co >= uOutCh) continue;
    float acc = uBOff >= 0 ? wAt(uBOff + co) : 0.0;
    for (int ky = 0; ky < 5; ky++) {
      if (ky >= uKernel) break;
      for (int kx = 0; kx < 5; kx++) {
        if (kx >= uKernel) break;
        for (int ci = 0; ci < 32; ci++) {
          if (ci >= uInCh) break;
          int wi = uWOff + ((ky * uKernel + kx) * uInCh + ci) * uOutCh + co;
          acc += inAt(ci, x + kx - pad, y + ky - pad) * wAt(wi);
        }
      }
    }
    if (uAOff >= 0) {
      float a = wAt(uAOff + co);
      acc = acc >= 0.0 ? acc : acc * a;
    }
    result[comp] = acc;
  }
  oColor = result;
}`;

const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uFeat;
uniform sampler2D uSrc;
uniform ivec2 uFrame;
uniform ivec2 uGrid;
in vec2 vUv;
out vec4 oColor;
void main() {
  ivec2 hp = ivec2(gl_FragCoord.xy);
  int lx = hp.x >> 1;
  int ly = hp.y >> 1;
  // Depth-to-space with the vertical parity mirrored (see header).
  int channel = (1 - (hp.y & 1)) * 2 + (hp.x & 1);
  int q = channel >> 2;
  ivec2 p = ivec2((q % uGrid.x) * uFrame.x + lx, (q / uGrid.x) * uFrame.y + ly);
  vec4 feat = texelFetch(uFeat, p, 0);
  int c = channel & 3;
  float y = (c == 0 ? feat.r : c == 1 ? feat.g : c == 2 ? feat.b : feat.a) / 255.0;
  vec3 src = texture(uSrc, vUv).rgb;
  float cb = -0.14713 * src.r - 0.28886 * src.g + 0.436 * src.b;
  float cr = 0.43999 * src.r - 0.36779 * src.g - 0.0722 * src.b;
  vec3 rgb = vec3(
    y + 1.13983 * cr,
    y - 0.39465 * cb - 0.58060 * cr,
    y + 2.03211 * cb
  );
  oColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;

const GRID = { x: 4, y: 2 };

export class SrGlPipeline {
  private readonly seedProgram: WebGLProgram;
  private readonly convProgram: WebGLProgram;
  private readonly compositeProgram: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly weightTexture: WebGLTexture;
  private featA: GlTexture | null = null;
  private featB: GlTexture | null = null;
  private hrTarget: GlTexture | null = null;
  private frameW = 0;
  private frameH = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly model: FsrcnnModel,
  ) {
    this.seedProgram = compileProgram(gl, FULLSCREEN_VERTEX, SEED_FRAGMENT);
    this.convProgram = compileProgram(gl, FULLSCREEN_VERTEX, CONV_FRAGMENT);
    this.compositeProgram = compileProgram(gl, FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT);
    this.vao = fullscreenVao(gl);
    this.weightTexture = buildWeightTexture(gl, model);
  }

  static supported(gl: WebGL2RenderingContext): boolean {
    return Boolean(
      gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'),
    );
  }

  /**
   * Run the network on the source texture; returns the composited 2x
   * RGB texture (owned by this pipeline) or null when the frame is too
   * large for the packed feature texture.
   */
  present(source: WebGLTexture, srcW: number, srcH: number): GlTexture | null {
    const gl = this.gl;
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (srcW * GRID.x > maxSize || srcH * GRID.y > maxSize) return null;
    this.ensureTargets(srcW, srcH);
    const featW = srcW * GRID.x;
    const featH = srcH * GRID.y;
    let input = this.featA;
    let output = this.featB;
    if (!input?.fbo || !output?.fbo || !this.hrTarget?.fbo) return null;
    gl.bindVertexArray(this.vao);
    // Seed: luma into feature plane A.
    gl.bindFramebuffer(gl.FRAMEBUFFER, input.fbo);
    gl.viewport(0, 0, featW, featH);
    gl.useProgram(this.seedProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(gl.getUniformLocation(this.seedProgram, 'uSrc'), 0);
    gl.uniform2i(gl.getUniformLocation(this.seedProgram, 'uFrame'), srcW, srcH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // Conv layers, ping-ponging between the two feature textures.
    gl.useProgram(this.convProgram);
    gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uIn'), 0);
    gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uW'), 1);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.weightTexture);
    gl.uniform2i(gl.getUniformLocation(this.convProgram, 'uFrame'), srcW, srcH);
    gl.uniform2i(gl.getUniformLocation(this.convProgram, 'uGrid'), GRID.x, GRID.y);
    for (const layer of this.model.layers) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, output.fbo);
      gl.viewport(0, 0, featW, featH);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, input.texture);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uInCh'), layer.inCh);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uOutCh'), layer.outCh);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uKernel'), layer.kernel);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uWOff'), layer.weights);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uBOff'), layer.bias);
      gl.uniform1i(gl.getUniformLocation(this.convProgram, 'uAOff'), layer.alpha);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [input, output] = [output, input];
    }
    // Composite: pixel-shuffle luma + source chroma into the HR target.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.hrTarget.fbo);
    gl.viewport(0, 0, srcW * 2, srcH * 2);
    gl.useProgram(this.compositeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(gl.getUniformLocation(this.compositeProgram, 'uFeat'), 0);
    gl.uniform1i(gl.getUniformLocation(this.compositeProgram, 'uSrc'), 1);
    gl.uniform2i(gl.getUniformLocation(this.compositeProgram, 'uFrame'), srcW, srcH);
    gl.uniform2i(gl.getUniformLocation(this.compositeProgram, 'uGrid'), GRID.x, GRID.y);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.hrTarget;
  }

  private ensureTargets(srcW: number, srcH: number): void {
    if (this.frameW === srcW && this.frameH === srcH && this.featA) return;
    const gl = this.gl;
    destroyTexture(gl, this.featA);
    destroyTexture(gl, this.featB);
    destroyTexture(gl, this.hrTarget);
    const featW = srcW * GRID.x;
    const featH = srcH * GRID.y;
    this.featA = createTexture(gl, featW, featH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, true);
    this.featB = createTexture(gl, featW, featH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, true);
    this.hrTarget = createTexture(gl, srcW * 2, srcH * 2, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
    this.frameW = srcW;
    this.frameH = srcH;
  }

  dispose(): void {
    const gl = this.gl;
    destroyTexture(gl, this.featA);
    destroyTexture(gl, this.featB);
    destroyTexture(gl, this.hrTarget);
    gl.deleteTexture(this.weightTexture);
    gl.deleteProgram(this.seedProgram);
    gl.deleteProgram(this.convProgram);
    gl.deleteProgram(this.compositeProgram);
    gl.deleteVertexArray(this.vao);
  }
}

/** Pack the model weights into an RGBA32F texture, flipping each
 * filter's kernel rows (see the orientation note in the header). */
function buildWeightTexture(gl: WebGL2RenderingContext, model: FsrcnnModel): WebGLTexture {
  const floats = model.weights;
  const texels = Math.ceil(floats.length / 4);
  const height = Math.ceil(texels / WEIGHT_TEX_W);
  const data = new Float32Array(WEIGHT_TEX_W * height * 4);
  data.set(floats);
  // Flip kernel rows per filter: source row ky is stored at row K-1-ky.
  for (const layer of model.layers) {
    const { kernel: k, inCh, outCh, weights: off } = layer;
    if (k <= 1) continue;
    const layerFloats = k * k * inCh * outCh;
    const copy = floats.slice(off, off + layerFloats);
    for (let ky = 0; ky < k; ky++) {
      const srcRow = ky * k * inCh * outCh;
      const dstRow = (k - 1 - ky) * k * inCh * outCh;
      data.set(copy.subarray(srcRow, srcRow + k * inCh * outCh), off + dstRow);
    }
  }
  const texture = gl.createTexture();
  if (!texture) throw new Error('weight texture allocation failed');
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32F,
    WEIGHT_TEX_W,
    height,
    0,
    gl.RGBA,
    gl.FLOAT,
    data,
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}
