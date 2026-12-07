import type { Volume } from './volume';

export type RenderMode = 'mip' | 'iso' | 'dvr';
/** Transfer-function control point: real value, then RGBA in 0..1. */
export type TFPoint = [number, number, number, number, number];

export interface RenderParams {
  mode: RenderMode;
  /** Real-unit window for MIP, and the value range the transfer function spans for DVR. */
  range: [number, number];
  /** Surface threshold (real units) for ISO. */
  iso: number;
  color: [number, number, number];
  tf: TFPoint[];
}

const VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
out vec4 outColor;
uniform sampler3D uVol;
uniform sampler2D uTF;
uniform mat3 uMinv;
uniform mat3 uMinvT;
uniform vec3 uRight, uUp, uForward;
uniform vec2 uPan;
uniform float uScale, uAspect;
uniform vec3 uBoxMin, uBoxMax, uTexel;
uniform float uStep, uVoxel;
uniform int uMode;
uniform float uIso;
uniform vec2 uRange;
uniform vec3 uColor;

float val(vec3 p) { return texture(uVol, p).r; }
vec3 grad(vec3 p) {
  // A 1.5-voxel stencil: trilinear gradients are piecewise constant per voxel, and a 1-voxel
  // stencil shows that as contour rings on smooth surfaces.
  vec3 e = uTexel * 1.5;
  return vec3(val(p + vec3(e.x, 0, 0)) - val(p - vec3(e.x, 0, 0)),
              val(p + vec3(0, e.y, 0)) - val(p - vec3(0, e.y, 0)),
              val(p + vec3(0, 0, e.z)) - val(p - vec3(0, 0, e.z))) / 1.5;
}
vec3 shade(vec3 base, vec3 p) {
  vec3 g = uMinvT * grad(p);
  float len = length(g);
  if (len < 1e-4) return base * 0.55;
  vec3 n = -g / len;
  vec3 v = -uForward;
  if (dot(n, v) < 0.0) n = -n;
  vec3 l = normalize(v + 0.35 * uUp + 0.2 * uRight);
  vec3 h = normalize(l + v);
  float diff = max(dot(n, l), 0.0);
  float spec = pow(max(dot(n, h), 0.0), 40.0);
  return base * (0.22 + 0.78 * diff) + vec3(0.28 * spec);
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 ro = (uRight * (ndc.x * uAspect - uPan.x) + uUp * (ndc.y - uPan.y)) * uScale - uForward * 2.0;
  vec3 o = uMinv * ro + 0.5;
  vec3 d = uMinv * uForward;
  d = mix(d, vec3(1e-6), lessThan(abs(d), vec3(1e-6)));
  vec3 inv = 1.0 / d;
  vec3 t0 = (uBoxMin - o) * inv;
  vec3 t1 = (uBoxMax - o) * inv;
  vec3 tmn = min(t0, t1);
  vec3 tmx = max(t0, t1);
  float tn = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
  float tf = min(min(tmx.x, tmx.y), tmx.z);
  vec3 bg = mix(vec3(0.02, 0.025, 0.03), vec3(0.07, 0.09, 0.11), vUv.y);
  if (tn >= tf) { outColor = vec4(bg, 1.0); return; }

  // Jitter the first sample per pixel: turns wood-grain banding into fine noise.
  tn += uStep * fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float lo = uRange.x, hi = uRange.y;
  if (uMode == 0) {
    float m = -1e9;
    for (int i = 0; i < 8192; i++) {
      float t = tn + float(i) * uStep;
      if (t > tf) break;
      m = max(m, val(o + d * t));
    }
    float g = clamp((m - lo) / (hi - lo), 0.0, 1.0);
    outColor = vec4(vec3(g) + bg * (1.0 - g), 1.0);
  } else if (uMode == 1) {
    vec3 color = bg;
    float prevT = tn;
    for (int i = 0; i < 8192; i++) {
      float t = tn + float(i) * uStep;
      if (t > tf) break;
      if (val(o + d * t) >= uIso) {
        float a = prevT, b = t;
        for (int k = 0; k < 6; k++) {
          float m = 0.5 * (a + b);
          if (val(o + d * m) >= uIso) b = m; else a = m;
        }
        color = shade(uColor, o + d * b);
        break;
      }
      prevT = t;
    }
    outColor = vec4(color, 1.0);
  } else {
    vec4 acc = vec4(0.0);
    float k = uStep / uVoxel;
    for (int i = 0; i < 8192; i++) {
      float t = tn + float(i) * uStep;
      if (t > tf) break;
      vec3 p = o + d * t;
      float v = val(p);
      vec4 c = texture(uTF, vec2(clamp((v - lo) / (hi - lo), 0.0, 1.0), 0.5));
      if (c.a > 0.002) {
        float a = 1.0 - pow(1.0 - c.a, k);
        vec3 rgb = shade(c.rgb, p);
        acc.rgb += (1.0 - acc.a) * a * rgb;
        acc.a += (1.0 - acc.a) * a;
        if (acc.a > 0.97) break;
      }
    }
    outColor = vec4(acc.rgb + bg * (1.0 - acc.a), 1.0);
  }
}`;

/** IEEE half-float bits of a number (round to nearest), for R16F textures. */
export function toHalf(value: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp >= 31) return sign | 0x7c00; // overflow → inf
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >> (1 - exp);
    return sign | ((mant + 0x1000) >> 13);
  }
  const h = sign | (exp << 10) | (mant >> 13);
  return h + ((mant >> 12) & 1); // round
}

/** Bakes control points into a 256×1 RGBA lookup over [lo, hi]. */
export function bakeTF(points: TFPoint[], lo: number, hi: number): Uint8Array {
  const out = new Uint8Array(256 * 4);
  const pts = [...points].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < 256; i++) {
    const v = lo + ((hi - lo) * i) / 255;
    let c = pts[0].slice(1);
    if (v >= pts[pts.length - 1][0]) c = pts[pts.length - 1].slice(1);
    else {
      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k], b = pts[k + 1];
        if (v >= a[0] && v <= b[0]) {
          const t = (v - a[0]) / (b[0] - a[0] || 1);
          c = [1, 2, 3, 4].map((n) => a[n] + (b[n] - a[n]) * t);
          break;
        }
      }
    }
    for (let n = 0; n < 4; n++) out[i * 4 + n] = Math.round(Math.min(1, Math.max(0, c[n])) * 255);
  }
  return out;
}

type Vec3 = [number, number, number];
const norm = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const crossV = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** Rodrigues rotation of v about unit axis k. */
function rotateV(v: Vec3, k: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle), s = Math.sin(angle);
  const d = v[0] * k[0] + v[1] * k[1] + v[2] * k[2];
  const x = crossV(k, v);
  return [v[0] * c + x[0] * s + k[0] * d * (1 - c), v[1] * c + x[1] * s + k[1] * d * (1 - c), v[2] * c + x[2] * s + k[2] * d * (1 - c)];
}

/** Inverse of a 3×3 matrix given as columns. */
function inverse3(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m; // column-major: col0 = a,b,c
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const r = [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d];
  return r.map((x) => x / det);
}

/** Ray-marched volume rendering (WebGL2): MIP, shaded iso-surface and composited DVR. */
export class VolumeRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private volTex: WebGLTexture | null = null;
  private tfTex: WebGLTexture;
  private uniforms = new Map<string, WebGLUniformLocation | null>();
  private texDims: Vec3 = [1, 1, 1];
  private minv: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  private voxel = 0.01;
  private params: RenderParams = { mode: 'iso', range: [0, 1], iso: 0, color: [1, 1, 1], tf: [[0, 0, 0, 0, 0], [1, 1, 1, 1, 1]] };
  right: Vec3 = [1, 0, 0];
  up: Vec3 = [0, 0, 1];
  forward: Vec3 = [0, 1, 0];
  zoom = 1;
  pan: [number, number] = [0, 0];
  boxMin: Vec3 = [0, 0, 0];
  boxMax: Vec3 = [1, 1, 1];
  /** Frames drawn (tests check rendering happened). */
  frames = 0;
  private pending = 0;
  private interactive = false;
  private idleTimer = 0;

  constructor(private host: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'render3d-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '3D rendering');
    host.append(this.canvas);
    const gl = this.canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false });
    if (!gl) throw new Error('3D needs WebGL2, which this browser or device does not provide.');
    this.gl = gl;
    this.program = this.compile();
    this.tfTex = gl.createTexture()!;
    new ResizeObserver(() => this.resize()).observe(host);
    this.bind();
    this.resize();
  }

  private compile(): WebGLProgram {
    const gl = this.gl;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`Program: ${gl.getProgramInfoLog(p)}`);
    return p;
  }

  private u(name: string) {
    if (!this.uniforms.has(name)) this.uniforms.set(name, this.gl.getUniformLocation(this.program, name));
    return this.uniforms.get(name)!;
  }

  /** Uploads a volume; returns the GPU downsampling factor used (1 = full resolution). */
  setVolume(v: Volume): number {
    const gl = this.gl;
    const maxSize = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
    let f = 1;
    const fits = () => v.dims.every((d) => Math.ceil(d / f) <= maxSize) && (v.dims[0] / f) * (v.dims[1] / f) * (v.dims[2] / f) <= 128e6;
    while (!fits()) f *= 2;
    const [nx, ny, nz] = v.dims;
    const dims: Vec3 = [Math.ceil(nx / f), Math.ceil(ny / f), Math.ceil(nz / f)];
    // Stored Int16 → real value → half float, via a 64k lookup table.
    const lut = new Uint16Array(65536);
    for (let s = -32768; s < 32768; s++) lut[s + 32768] = toHalf(s * v.scale + v.offset);
    const half = new Uint16Array(dims[0] * dims[1] * dims[2]);
    let o = 0;
    for (let k = 0; k < dims[2]; k++)
      for (let j = 0; j < dims[1]; j++)
        for (let i = 0; i < dims[0]; i++) half[o++] = lut[v.data[k * f * nx * ny + j * f * nx + i * f] + 32768];

    if (this.volTex) gl.deleteTexture(this.volTex);
    this.volTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.volTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R16F, dims[0], dims[1], dims[2], 0, gl.RED, gl.HALF_FLOAT, half);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    if (gl.getError() === gl.OUT_OF_MEMORY) throw new Error('Not enough GPU memory for this volume.');
    this.texDims = dims;

    // Texture (0..1, centred) → world: each axis is its patient direction × physical length.
    const a = v.affine;
    const len = [0, 1, 2].map((c) => Math.hypot(a[c * 4], a[c * 4 + 1], a[c * 4 + 2]));
    const size = [nx * len[0], ny * len[1], nz * len[2]];
    const scale = Math.max(...size);
    const cols: number[] = [];
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) cols.push((a[c * 4 + r] / len[c]) * (size[c] / scale));
    this.minv = inverse3(cols);
    this.voxel = Math.min(...size.map((s, c) => s / scale / dims[c]));
    this.resetView();
    return f;
  }

  setParams(p: Partial<RenderParams>) {
    this.params = { ...this.params, ...p };
    if (p.tf || p.range) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.tfTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, bakeTF(this.params.tf, ...this.params.range));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    this.requestRender();
  }

  setCrop(min: Vec3, max: Vec3) {
    this.boxMin = min;
    this.boxMax = max;
    this.requestRender();
  }

  /** Standard views: from the front (anterior), the patient's left side, or above. */
  view(name: 'front' | 'side' | 'top') {
    if (name === 'front') [this.right, this.up, this.forward] = [[1, 0, 0], [0, 0, 1], [0, 1, 0]];
    // right = forward × up throughout, so nothing is mirrored.
    else if (name === 'side') [this.right, this.up, this.forward] = [[0, 1, 0], [0, 0, 1], [-1, 0, 0]];
    else [this.right, this.up, this.forward] = [[-1, 0, 0], [0, -1, 0], [0, 0, -1]];
    this.requestRender();
  }

  resetView() {
    this.zoom = 1;
    this.pan = [0, 0];
    this.view('front');
  }

  orbit(dx: number, dy: number) {
    this.forward = norm(rotateV(this.forward, this.up, -dx));
    this.right = norm(rotateV(this.right, this.up, -dx));
    this.forward = norm(rotateV(this.forward, this.right, -dy));
    this.up = norm(crossV(this.right, this.forward));
    this.right = norm(crossV(this.forward, this.up));
  }

  toBlob(): Promise<Blob | null> {
    this.draw();
    return new Promise((resolve) => this.canvas.toBlob(resolve, 'image/png'));
  }

  private resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const { width, height } = this.host.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.requestRender();
  }

  requestRender() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      this.draw();
    });
  }

  draw() {
    const gl = this.gl;
    const { canvas } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.02, 0.025, 0.03, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.volTex) return;
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.volTex);
    gl.uniform1i(this.u('uVol'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tfTex);
    gl.uniform1i(this.u('uTF'), 1);
    const m = this.minv;
    gl.uniformMatrix3fv(this.u('uMinv'), false, m);
    gl.uniformMatrix3fv(this.u('uMinvT'), true, m);
    gl.uniform3fv(this.u('uRight'), this.right);
    gl.uniform3fv(this.u('uUp'), this.up);
    gl.uniform3fv(this.u('uForward'), this.forward);
    gl.uniform2fv(this.u('uPan'), this.pan);
    gl.uniform1f(this.u('uScale'), 0.62 / this.zoom);
    gl.uniform1f(this.u('uAspect'), canvas.width / canvas.height);
    gl.uniform3fv(this.u('uBoxMin'), this.boxMin);
    gl.uniform3fv(this.u('uBoxMax'), this.boxMax);
    gl.uniform3fv(this.u('uTexel'), this.texDims.map((d) => 1 / d));
    gl.uniform1f(this.u('uStep'), this.voxel * (this.interactive ? 1.6 : 0.6));
    gl.uniform1f(this.u('uVoxel'), this.voxel);
    gl.uniform1i(this.u('uMode'), { mip: 0, iso: 1, dvr: 2 }[this.params.mode]);
    gl.uniform1f(this.u('uIso'), this.params.iso);
    gl.uniform2fv(this.u('uRange'), this.params.range);
    gl.uniform3fv(this.u('uColor'), this.params.color);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.frames++;
  }

  /** Coarser steps while dragging, full quality shortly after. */
  private beginInteraction() {
    this.interactive = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.interactive = false;
      this.requestRender();
    }, 160);
  }

  private bind() {
    const c = this.canvas;
    let last: { x: number; y: number } | null = null;
    let panning = false;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      c.focus();
      last = { x: e.clientX, y: e.clientY };
      panning = e.button !== 0 || e.shiftKey;
    });
    c.addEventListener('pointermove', (e) => {
      if (!last) return;
      const dx = e.clientX - last.x;
      const dy = e.clientY - last.y;
      last = { x: e.clientX, y: e.clientY };
      this.beginInteraction();
      if (panning) {
        const h = c.getBoundingClientRect().height;
        this.pan = [this.pan[0] + (2 * dx) / h, this.pan[1] - (2 * dy) / h];
      } else {
        this.orbit(dx * 0.008, dy * 0.008);
      }
      this.requestRender();
    });
    const end = () => {
      last = null;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.beginInteraction();
        this.zoom = Math.min(20, Math.max(0.3, this.zoom * Math.exp(-e.deltaY / 400)));
        this.requestRender();
      },
      { passive: false },
    );
  }

  dispose() {
    const gl = this.gl;
    if (this.volTex) gl.deleteTexture(this.volTex);
    this.volTex = null;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.canvas.remove();
  }
}
