/**
 * WGSL shader sources for the WebGPU super-resolution engine
 * (webgpu-sr.ts). Pure data: seed/conv compute shaders, the
 * pixel-shuffle composite, the Lanczos scale and the CAS sharpen
 * (AMD FidelityFX CAS reference math, MIT License).
 */

export const GRID_X = 4;
export const GRID_Y = 2;

export const SEED_WGSL = `
struct Params { frameW: u32, frameH: u32 }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: Params;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.frameW * ${GRID_X}u || gid.y >= params.frameH * ${GRID_Y}u) { return; }
  var value = vec4<f32>(0.0);
  if (gid.x < params.frameW && gid.y < params.frameH) {
    let rgb = textureLoad(src, gid.xy, 0).rgb;
    value = vec4<f32>(dot(rgb, vec3<f32>(0.299, 0.587, 0.114)) * 255.0, 0.0, 0.0, 0.0);
  }
  textureStore(out, gid.xy, value);
}`;

export const CONV_WGSL = `
struct Params {
  frameW: u32, frameH: u32, gridX: u32, inCh: u32,
  outCh: u32, kernel: u32, wOff: u32, bOff: i32, aOff: i32,
}
@group(0) @binding(0) var inTex: texture_2d<f32>;
@group(0) @binding(1) var outTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read> weights: array<f32>;
@group(0) @binding(3) var<uniform> params: Params;
fn inAt(ch: u32, x: i32, y: i32) -> f32 {
  if (x < 0 || y < 0 || x >= i32(params.frameW) || y >= i32(params.frameH)) { return 0.0; }
  let q = ch / 4u;
  let px = (q % params.gridX) * params.frameW + u32(x);
  let py = (q / params.gridX) * params.frameH + u32(y);
  let v = textureLoad(inTex, vec2<u32>(px, py), 0);
  let parts = array<f32, 4>(v.r, v.g, v.b, v.a);
  return parts[ch % 4u];
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let fw = params.frameW;
  let fh = params.frameH;
  if (gid.x >= fw * params.gridX || gid.y >= fh * ${GRID_Y}u) { return; }
  let quadX = gid.x / fw;
  let quadY = gid.y / fh;
  let outQuad = quadY * params.gridX + quadX;
  let x = i32(gid.x - quadX * fw);
  let y = i32(gid.y - quadY * fh);
  let pad = i32(params.kernel / 2u);
  var comps = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  for (var comp = 0u; comp < 4u; comp = comp + 1u) {
    let co = outQuad * 4u + comp;
    if (co >= params.outCh) { continue; }
    var acc = 0.0;
    if (params.bOff >= 0) { acc = weights[u32(params.bOff) + co]; }
    for (var ky = 0u; ky < params.kernel; ky = ky + 1u) {
      for (var kx = 0u; kx < params.kernel; kx = kx + 1u) {
        for (var ci = 0u; ci < params.inCh; ci = ci + 1u) {
          let wi = params.wOff + ((ky * params.kernel + kx) * params.inCh + ci) * params.outCh + co;
          acc = acc + inAt(ci, x + i32(kx) - pad, y + i32(ky) - pad) * weights[wi];
        }
      }
    }
    if (params.aOff >= 0) {
      let a = weights[u32(params.aOff) + co];
      acc = select(acc * a, acc, acc >= 0.0);
    }
    comps[comp] = acc;
  }
  textureStore(outTex, gid.xy, vec4<f32>(comps[0], comps[1], comps[2], comps[3]));
}`;

const VERTEX_WGSL = `
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var out: VsOut;
  out.pos = vec4<f32>(p[i], 0.0, 1.0);
  out.uv = vec2<f32>(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return out;
}`;

export const COMPOSITE_WGSL = `
${VERTEX_WGSL}
@group(0) @binding(0) var feat: texture_2d<f32>;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
struct CParams { frameW: u32, frameH: u32, gridX: u32 }
@group(0) @binding(3) var<uniform> cparams: CParams;
@fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let hp = vec2<u32>(u32(in.pos.x), u32(in.pos.y));
  let lx = hp.x >> 1u;
  let ly = hp.y >> 1u;
  let channel = (hp.y & 1u) * 2u + (hp.x & 1u);
  let q = channel >> 2u;
  let px = (q % cparams.gridX) * cparams.frameW + lx;
  let py = (q / cparams.gridX) * cparams.frameH + ly;
  let fv = textureLoad(feat, vec2<u32>(px, py), 0);
  let parts = array<f32, 4>(fv.r, fv.g, fv.b, fv.a);
  let y = parts[channel % 4u] / 255.0;
  let s = textureSample(src, samp, in.uv).rgb;
  let cb = -0.14713 * s.r - 0.28886 * s.g + 0.436 * s.b;
  let cr = 0.43999 * s.r - 0.36779 * s.g - 0.0722 * s.b;
  let rgb = vec3<f32>(y + 1.13983 * cr, y - 0.39465 * cb - 0.58060 * cr, y + 2.03211 * cb);
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}`;

export const SCALE_WGSL = `
${VERTEX_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
struct SParams { srcW: f32, srcH: f32 }
@group(0) @binding(2) var<uniform> sparams: SParams;
fn lanczos2(x: f32) -> f32 {
  let ax = abs(x);
  if (ax < 0.0001) { return 1.0; }
  if (ax >= 2.0) { return 0.0; }
  let px = 3.14159265 * ax;
  return (sin(px) / px) * (sin(px * 0.5) / (px * 0.5));
}
@fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let srcSize = vec2<f32>(sparams.srcW, sparams.srcH);
  let srcPos = in.uv * srcSize - 0.5;
  let base = floor(srcPos);
  let f = srcPos - base;
  var sum = vec3<f32>(0.0);
  var wsum = 0.0;
  for (var j = -1; j <= 2; j = j + 1) {
    for (var i = -1; i <= 2; i = i + 1) {
      let w = lanczos2(f.x - f32(i)) * lanczos2(f.y - f32(j));
      let tap = (base + vec2<f32>(f32(i), f32(j)) + 0.5) / srcSize;
      sum = sum + textureSample(src, samp, tap).rgb * w;
      wsum = wsum + w;
    }
  }
  return vec4<f32>(sum / max(wsum, 0.0001), 1.0);
}`;

export const CAS_WGSL = `
${VERTEX_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
struct KParams { texelX: f32, texelY: f32, strength: f32 }
@group(0) @binding(2) var<uniform> kparams: KParams;
@fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let t = vec2<f32>(kparams.texelX, kparams.texelY);
  let a = textureSample(src, samp, in.uv + vec2<f32>(0.0, -t.y)).rgb;
  let b = textureSample(src, samp, in.uv + vec2<f32>(-t.x, 0.0)).rgb;
  let c = textureSample(src, samp, in.uv).rgb;
  let d = textureSample(src, samp, in.uv + vec2<f32>(t.x, 0.0)).rgb;
  let e = textureSample(src, samp, in.uv + vec2<f32>(0.0, t.y)).rgb;
  let minRgb = min(a, min(b, min(c, min(d, e))));
  let maxRgb = max(a, max(b, max(c, max(d, e))));
  var amp = clamp(min(minRgb, vec3<f32>(1.0) - maxRgb) / max(maxRgb, vec3<f32>(0.00001)), vec3<f32>(0.0), vec3<f32>(1.0));
  amp = sqrt(amp);
  let peak = mix(-0.125, -0.2, kparams.strength);
  let w = amp * peak;
  let rcp = vec3<f32>(1.0) / (vec3<f32>(1.0) + 4.0 * w);
  return vec4<f32>(clamp(((a + b + d + e) * w + c) * rcp, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}`;

