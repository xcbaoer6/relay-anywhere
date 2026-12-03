import {
  FULLSCREEN_VERTEX,
  compileProgram,
  createTexture,
  destroyTexture,
  fullscreenVao,
  type GlTexture,
} from './gl-util.js';

/**
 * Tier-1 enhancement on WebGL2: a Lanczos-2 multi-tap scale followed by
 * contrast-adaptive sharpening (CAS). The sharpening stage implements
 * the algorithm AMD published as FidelityFX CAS (MIT License,
 * Copyright (c) 2021 Advanced Micro Devices) — a 5-tap cross whose
 * weight adapts to the local min/max so edges are lifted without
 * ringing or inventing detail: it only re-weights existing samples.
 * The same module measures inter-frame motion on a 16x9 luma thumbnail
 * (a 576-byte readback) for the scheduling policy.
 */

const SCALE_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uSrcSize;
uniform vec2 uOutSize;
in vec2 vUv;
out vec4 oColor;
float lanczos2(float x) {
  x = abs(x);
  if (x < 0.0001) return 1.0;
  if (x >= 2.0) return 0.0;
  float px = 3.14159265 * x;
  return sin(px) / px * (sin(px * 0.5) / (px * 0.5));
}
void main() {
  vec2 srcPos = vUv * uSrcSize - 0.5;
  vec2 base = floor(srcPos);
  vec2 f = srcPos - base;
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  for (int j = -1; j <= 2; j++) {
    for (int i = -1; i <= 2; i++) {
      float w = lanczos2(f.x - float(i)) * lanczos2(f.y - float(j));
      vec2 tap = (base + vec2(float(i), float(j)) + 0.5) / uSrcSize;
      sum += texture(uSrc, tap).rgb * w;
      wsum += w;
    }
  }
  oColor = vec4(sum / max(wsum, 0.0001), 1.0);
}`;

const CAS_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uStrength;
in vec2 vUv;
out vec4 oColor;
void main() {
  vec3 a = texture(uSrc, vUv + vec2(0.0, -uTexel.y)).rgb;
  vec3 b = texture(uSrc, vUv + vec2(-uTexel.x, 0.0)).rgb;
  vec3 c = texture(uSrc, vUv).rgb;
  vec3 d = texture(uSrc, vUv + vec2(uTexel.x, 0.0)).rgb;
  vec3 e = texture(uSrc, vUv + vec2(0.0, uTexel.y)).rgb;
  vec3 minRgb = min(a, min(b, min(c, min(d, e))));
  vec3 maxRgb = max(a, max(b, max(c, max(d, e))));
  vec3 amp = clamp(min(minRgb, 1.0 - maxRgb) / max(maxRgb, vec3(0.00001)), 0.0, 1.0);
  amp = sqrt(amp);
  float peak = mix(-0.125, -0.2, uStrength);
  vec3 w = amp * peak;
  vec3 rcpWeight = 1.0 / (1.0 + 4.0 * w);
  oColor = vec4(clamp(((a + b + d + e) * w + c) * rcpWeight, 0.0, 1.0), 1.0);
}`;

const THUMB_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uPrev;
uniform int uMode;
in vec2 vUv;
out vec4 oColor;
float luma(vec3 rgb) { return dot(rgb, vec3(0.299, 0.587, 0.114)); }
void main() {
  if (uMode == 1) {
    oColor = vec4(texture(uPrev, vUv).r, 0.0, 0.0, 1.0);
    return;
  }
  float cur = luma(texture(uSrc, vUv).rgb);
  float prev = texture(uPrev, vUv).r;
  oColor = vec4(cur, abs(cur - prev), 0.0, 1.0);
}`;

const THUMB_W = 16;
const THUMB_H = 9;

export class SharpenPipeline {
  private readonly scaleProgram: WebGLProgram;
  private readonly casProgram: WebGLProgram;
  private readonly thumbProgram: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private scaleTarget: GlTexture | null = null;
  private thumbA: GlTexture | null = null;
  private thumbB: GlTexture | null = null;
  private readonly thumbPixels = new Uint8Array(THUMB_W * THUMB_H * 4);
  private hasPrev = false;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.scaleProgram = compileProgram(gl, FULLSCREEN_VERTEX, SCALE_FRAGMENT);
    this.casProgram = compileProgram(gl, FULLSCREEN_VERTEX, CAS_FRAGMENT);
    this.thumbProgram = compileProgram(gl, FULLSCREEN_VERTEX, THUMB_FRAGMENT);
    this.vao = fullscreenVao(gl);
  }

  /**
   * Mean absolute luma difference between the source texture and the
   * previously sampled frame (0..1); null on the first frame.
   */
  measureMotion(source: WebGLTexture): number | null {
    const gl = this.gl;
    if (!this.thumbA) {
      this.thumbA = createTexture(gl, THUMB_W, THUMB_H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
      this.thumbB = createTexture(gl, THUMB_W, THUMB_H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
    }
    const thumbA = this.thumbA;
    const thumbB = this.thumbB;
    if (!thumbA?.fbo || !thumbB?.fbo) return null;
    gl.bindVertexArray(this.vao);
    gl.useProgram(this.thumbProgram);
    gl.uniform1i(gl.getUniformLocation(this.thumbProgram, 'uSrc'), 0);
    gl.uniform1i(gl.getUniformLocation(this.thumbProgram, 'uPrev'), 1);
    // Produce luma + diff into thumbA.
    gl.bindFramebuffer(gl.FRAMEBUFFER, thumbA.fbo);
    gl.viewport(0, 0, THUMB_W, THUMB_H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, thumbB.texture);
    gl.uniform1i(gl.getUniformLocation(this.thumbProgram, 'uMode'), 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    let motion: number | null = null;
    if (this.hasPrev) {
      gl.readPixels(0, 0, THUMB_W, THUMB_H, gl.RGBA, gl.UNSIGNED_BYTE, this.thumbPixels);
      let sum = 0;
      for (let i = 1; i < this.thumbPixels.length; i += 4) sum += this.thumbPixels[i] ?? 0;
      motion = sum / (THUMB_W * THUMB_H) / 255;
    }
    // Copy the fresh luma into thumbB for the next comparison.
    gl.bindFramebuffer(gl.FRAMEBUFFER, thumbB.fbo);
    gl.viewport(0, 0, THUMB_W, THUMB_H);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, thumbA.texture);
    gl.uniform1i(gl.getUniformLocation(this.thumbProgram, 'uMode'), 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.hasPrev = true;
    return motion;
  }

  /** Lanczos-scale the source to the output size, then CAS to screen.
   * The caller sizes the drawing buffer and viewport beforehand. */
  presentScaled(
    source: WebGLTexture,
    srcW: number,
    srcH: number,
    outW: number,
    outH: number,
    strength: number,
  ): void {
    const gl = this.gl;
    if (
      !this.scaleTarget ||
      this.scaleTarget.width !== outW ||
      this.scaleTarget.height !== outH
    ) {
      destroyTexture(gl, this.scaleTarget);
      this.scaleTarget = createTexture(gl, outW, outH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
    }
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scaleTarget.fbo);
    gl.viewport(0, 0, outW, outH);
    gl.useProgram(this.scaleProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(gl.getUniformLocation(this.scaleProgram, 'uSrc'), 0);
    gl.uniform2f(gl.getUniformLocation(this.scaleProgram, 'uSrcSize'), srcW, srcH);
    gl.uniform2f(gl.getUniformLocation(this.scaleProgram, 'uOutSize'), outW, outH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.presentSharpened(this.scaleTarget.texture, outW, outH, strength);
  }

  /** CAS-sharpen a texture that is already at output size, to screen. */
  presentSharpened(source: WebGLTexture, width: number, height: number, strength: number): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.casProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(gl.getUniformLocation(this.casProgram, 'uSrc'), 0);
    gl.uniform2f(gl.getUniformLocation(this.casProgram, 'uTexel'), 1 / width, 1 / height);
    gl.uniform1f(gl.getUniformLocation(this.casProgram, 'uStrength'), strength);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  dispose(): void {
    const gl = this.gl;
    destroyTexture(gl, this.scaleTarget);
    destroyTexture(gl, this.thumbA);
    destroyTexture(gl, this.thumbB);
    gl.deleteProgram(this.scaleProgram);
    gl.deleteProgram(this.casProgram);
    gl.deleteProgram(this.thumbProgram);
    gl.deleteVertexArray(this.vao);
  }
}
