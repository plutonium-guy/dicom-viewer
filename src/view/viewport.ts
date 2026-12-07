import type { Frame } from '../dicom/pixels';
import { formatDate, type Series, type Slice } from '../dicom/series';
import { FrameCache } from './cache';
import { defaultWindow, paint, type Window } from './render';

export type Tool = 'window' | 'pan' | 'zoom' | 'measure';

interface Point {
  x: number;
  y: number;
}
interface Measurement {
  a: Point;
  b: Point;
}

export interface ViewportEvents {
  onChange?: () => void;
  onError?: (message: string | null) => void;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Canvas image viewer: one series, window/level, zoom/pan, rotate/flip, measurements and cine. */
export class Viewport {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private image = document.createElement('canvas');
  private imageCtx = this.image.getContext('2d')!;
  private overlay: HTMLElement;
  private cache = new FrameCache();

  series: Series | null = null;
  index = 0;
  tool: Tool = 'window';
  window: Window | null = null;
  invert = false;
  zoom = 1;
  pan: Point = { x: 0, y: 0 };
  rotation = 0;
  flipH = false;
  flipV = false;
  showOverlay = true;
  playing = false;
  fps = 12;

  private frame: Frame | null = null;
  private frameSlice: Slice | null = null;
  private measurements = new Map<string, Measurement[]>();
  private draft: Measurement | null = null;
  private cursor: Point | null = null;
  private renderToken = 0;
  private timer = 0;
  private wheelAccum = 0;
  private pointers = new Map<number, Point>();
  private resizeObserver: ResizeObserver;

  constructor(private host: HTMLElement, private events: ViewportEvents = {}) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'viewport-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', 'Image viewport');
    this.ctx = this.canvas.getContext('2d')!;
    this.overlay = document.createElement('div');
    this.overlay.className = 'overlay';
    host.append(this.canvas, this.overlay);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.bind();
    this.resize();
  }

  get slice(): Slice | null {
    return this.series?.slices[this.index] ?? null;
  }

  get count() {
    return this.series?.slices.length ?? 0;
  }

  setSeries(series: Series | null) {
    this.stop();
    this.series = series;
    this.index = series ? Math.floor((series.slices.length - 1) / 2) : 0;
    this.window = null;
    this.frame = null;
    this.frameSlice = null;
    this.resetView();
    this.update();
  }

  clear() {
    this.cache.clear();
    this.measurements.clear();
    this.setSeries(null);
  }

  setIndex(i: number) {
    if (!this.series) return;
    const n = this.count;
    const next = Math.min(Math.max(Math.round(i), 0), n - 1);
    if (next === this.index) return;
    this.index = next;
    this.update();
  }

  step(delta: number, wrap = false) {
    if (!this.series) return;
    const n = this.count;
    this.setIndex(wrap ? (((this.index + delta) % n) + n) % n : this.index + delta);
  }

  setWindow(w: Window) {
    this.window = { center: w.center, width: Math.max(1, w.width) };
    this.draw();
  }

  /** Back to the file's own window (or the full range). */
  autoWindow() {
    this.window = null;
    this.draw();
  }

  resetView() {
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.rotation = 0;
    this.flipH = this.flipV = false;
    this.invert = false;
    this.draw();
  }

  rotate() {
    this.rotation = (this.rotation + 1) % 4;
    this.draw();
  }

  clearMeasurements() {
    this.measurements.clear();
    this.draw();
  }

  get measurementCount() {
    let n = 0;
    for (const list of this.measurements.values()) n += list.length;
    return n;
  }

  play() {
    if (!this.series || this.count < 2) return;
    this.stop();
    this.playing = true;
    this.timer = window.setInterval(() => this.step(1, true), 1000 / this.fps);
    this.events.onChange?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = 0;
    if (this.playing) {
      this.playing = false;
      this.events.onChange?.();
    }
  }

  setFps(fps: number) {
    this.fps = fps;
    if (this.playing) this.play();
  }

  /** The current image as drawn (no patient text), for PNG export. */
  toBlob(): Promise<Blob | null> {
    return new Promise((resolve) => this.canvas.toBlob(resolve, 'image/png'));
  }

  /** Decodes the current slice and redraws; stale decodes are dropped. */
  private async update() {
    const slice = this.slice;
    const token = ++this.renderToken;
    this.events.onChange?.();
    if (!slice) {
      this.frame = null;
      this.draw();
      return;
    }
    try {
      const frame = await this.cache.get(slice);
      if (token !== this.renderToken) return;
      this.frame = frame;
      this.frameSlice = slice;
      this.events.onError?.(null);
      this.draw();
      this.prefetch();
    } catch (err) {
      if (token !== this.renderToken) return;
      this.frame = null;
      this.frameSlice = slice;
      this.draw();
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  private prefetch() {
    const series = this.series;
    if (!series) return;
    for (const d of [1, -1, 2, -2, 3, -3]) {
      const s = series.slices[this.index + d];
      if (s && !this.cache.has(s)) this.cache.get(s).catch(() => {});
    }
  }

  private modality() {
    const inst = this.frameSlice?.inst;
    return {
      slope: inst?.slope ?? 1,
      intercept: inst?.intercept ?? 0,
      inverted: inst?.photometric.toUpperCase() === 'MONOCHROME1',
    };
  }

  /** Effective window (the user's, else the file's, else the frame's range). */
  get effectiveWindow(): Window | null {
    if (this.window) return this.window;
    if (!this.frame || !this.frameSlice) return null;
    const inst = this.frameSlice.inst;
    return defaultWindow(this.frame, this.modality(), { center: inst.windowCenter, width: inst.windowWidth });
  }

  private resize() {
    const dpr = window.devicePixelRatio || 1;
    const { width, height } = this.host.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.draw();
  }

  /** Image → canvas-pixel transform. */
  private matrix(): DOMMatrix {
    const frame = this.frame!;
    const inst = this.frameSlice!.inst;
    const [rowSp, colSp] = inst.pixelSpacing ?? [1, 1];
    const aspect = rowSp / colSp;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const quarter = this.rotation % 2 === 1;
    const iw = quarter ? frame.rows * aspect : frame.cols;
    const ih = quarter ? frame.cols : frame.rows * aspect;
    const fit = Math.min(w / iw, h / ih) * 0.96;
    const s = fit * this.zoom;
    return new DOMMatrix()
      .translate(w / 2 + this.pan.x * dpr, h / 2 + this.pan.y * dpr)
      .rotate(this.rotation * 90)
      .scale(this.flipH ? -1 : 1, this.flipV ? -1 : 1)
      .scale(s, s * aspect)
      .translate(-frame.cols / 2, -frame.rows / 2);
  }

  /** Client (CSS px) → image pixel coordinates. */
  toImage(clientX: number, clientY: number): Point | null {
    if (!this.frame) return null;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const p = this.matrix().inverse().transformPoint(new DOMPoint((clientX - rect.left) * dpr, (clientY - rect.top) * dpr));
    return { x: p.x, y: p.y };
  }

  draw() {
    const { ctx, canvas } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const frame = this.frame;
    const win = this.effectiveWindow;
    if (frame && win) {
      if (this.image.width !== frame.cols || this.image.height !== frame.rows) {
        this.image.width = frame.cols;
        this.image.height = frame.rows;
      }
      const data = this.imageCtx.createImageData(frame.cols, frame.rows);
      paint(frame, this.modality(), win, this.invert, data.data);
      this.imageCtx.putImageData(data, 0, 0);
      const m = this.matrix();
      ctx.setTransform(m);
      ctx.imageSmoothingEnabled = m.a * m.a + m.b * m.b < 9; // show pixels past 3× magnification
      ctx.drawImage(this.image, 0, 0);
      this.drawMeasurements(m);
    }
    this.drawOverlay(win);
  }

  private measureKey() {
    const s = this.slice;
    return s ? `${s.inst.sopInstanceUID}#${s.frame}` : '';
  }

  /** Length in mm when pixel spacing is known, else in pixels. */
  measureLength(m: Measurement): { value: number; unit: 'mm' | 'px' } {
    const sp = this.frameSlice?.inst.pixelSpacing;
    const dx = (m.b.x - m.a.x) * (sp ? sp[1] : 1);
    const dy = (m.b.y - m.a.y) * (sp ? sp[0] : 1);
    return { value: Math.hypot(dx, dy), unit: sp ? 'mm' : 'px' };
  }

  private drawMeasurements(m: DOMMatrix) {
    const list = [...(this.measurements.get(this.measureKey()) ?? []), ...(this.draft ? [this.draft] : [])];
    if (!list.length) return;
    const { ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.lineWidth = 1.5 * dpr;
    ctx.font = `${12 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    for (const item of list) {
      const a = m.transformPoint(new DOMPoint(item.a.x, item.a.y));
      const b = m.transformPoint(new DOMPoint(item.b.x, item.b.y));
      ctx.strokeStyle = '#ffd54a';
      ctx.fillStyle = '#ffd54a';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      for (const p of [a, b]) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
      const { value, unit } = this.measureLength(item);
      const label = `${value.toFixed(1)} ${unit}`;
      const tx = Math.max(a.x, b.x) + 8 * dpr;
      const ty = (a.y + b.y) / 2;
      ctx.lineWidth = 3 * dpr;
      ctx.strokeStyle = 'rgba(0,0,0,.8)';
      ctx.strokeText(label, tx, ty);
      ctx.fillText(label, tx, ty);
      ctx.lineWidth = 1.5 * dpr;
    }
  }

  /** Value under the cursor: rescaled (e.g. HU) for grayscale, RGB for color. */
  valueAt(p: Point): string | null {
    const frame = this.frame;
    if (!frame) return null;
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= frame.cols || y >= frame.rows) return null;
    const i = y * frame.cols + x;
    if (frame.kind === 'rgb') return `RGB ${frame.data[i * 3]}, ${frame.data[i * 3 + 1]}, ${frame.data[i * 3 + 2]}`;
    const m = this.modality();
    const v = frame.data[i] * m.slope + m.intercept;
    const unit = this.frameSlice?.inst.modality === 'CT' ? ' HU' : '';
    return `${Number.isInteger(v) ? v : v.toFixed(2)}${unit}`;
  }

  private drawOverlay(win: Window | null) {
    const slice = this.slice;
    this.overlay.hidden = !this.showOverlay || !slice;
    if (!slice || !this.showOverlay) return;
    const inst = slice.inst;
    const n = this.count;
    const cursor = this.cursor && this.valueAt(this.cursor);
    const loc = inst.position && inst.orientation ? `Loc ${inst.position[2].toFixed(1)} mm` : '';
    const thick = inst.sliceThickness ? `Thk ${inst.sliceThickness} mm` : '';
    const lines = (xs: (string | false | null | undefined)[]) => xs.filter(Boolean).map((x) => `<div>${escapeHtml(String(x))}</div>`).join('');
    this.overlay.innerHTML = `
      <div class="tl">${lines([inst.patientName || 'Unnamed', inst.patientID && `ID ${inst.patientID}`, formatDate(inst.studyDate)])}</div>
      <div class="tr">${lines([inst.modality + (inst.seriesDescription ? ` · ${inst.seriesDescription}` : ''), `Im ${this.index + 1} / ${n}`, inst.frames > 1 && `Frame ${slice.frame + 1}`])}</div>
      <div class="bl">${lines([win && `W ${Math.round(win.width)}  L ${Math.round(win.center)}`, `Zoom ${Math.round(this.zoom * 100)}%`, this.invert && 'Inverted'])}</div>
      <div class="br">${lines([cursor && this.cursor && `(${Math.floor(this.cursor.x)}, ${Math.floor(this.cursor.y)})  ${cursor}`, loc, thick])}</div>`;
  }

  private bind() {
    const c = this.canvas;
    c.addEventListener('contextmenu', (e) => e.preventDefault());

    let last: Point | null = null;
    let mode: Tool | null = null;
    let pinch: { dist: number; zoom: number; mid: Point; pan: Point } | null = null;

    c.addEventListener('pointerdown', (e) => {
      if (!this.frame) return;
      c.focus();
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 2) {
        const [p, q] = [...this.pointers.values()];
        pinch = { dist: Math.hypot(p.x - q.x, p.y - q.y), zoom: this.zoom, mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, pan: { ...this.pan } };
        this.draft = null;
        mode = null;
        return;
      }
      mode = e.button === 2 ? 'window' : e.button === 1 || (e.button === 0 && e.shiftKey) ? 'pan' : this.tool;
      last = { x: e.clientX, y: e.clientY };
      if (mode === 'measure') {
        const p = this.toImage(e.clientX, e.clientY);
        if (p) this.draft = { a: p, b: p };
      }
    });

    c.addEventListener('pointermove', (e) => {
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.cursor = this.toImage(e.clientX, e.clientY);
      if (pinch && this.pointers.size === 2) {
        const [p, q] = [...this.pointers.values()];
        this.zoom = Math.min(40, Math.max(0.1, (pinch.zoom * Math.hypot(p.x - q.x, p.y - q.y)) / pinch.dist));
        this.pan = { x: pinch.pan.x + (p.x + q.x) / 2 - pinch.mid.x, y: pinch.pan.y + (p.y + q.y) / 2 - pinch.mid.y };
        this.draw();
        return;
      }
      if (!mode || !last) {
        this.draw();
        return;
      }
      const dx = e.clientX - last.x;
      const dy = e.clientY - last.y;
      last = { x: e.clientX, y: e.clientY };
      if (mode === 'window') {
        const w = this.effectiveWindow;
        if (w) {
          const frame = this.frame;
          const range = frame?.kind === 'gray' ? Math.abs((frame.max - frame.min) * this.modality().slope) : 256;
          const k = Math.max(range / 600, 0.25);
          this.window = { center: w.center + dy * k, width: Math.max(1, w.width + dx * k) };
        }
      } else if (mode === 'pan') {
        this.pan = { x: this.pan.x + dx, y: this.pan.y + dy };
      } else if (mode === 'zoom') {
        this.zoom = Math.min(40, Math.max(0.1, this.zoom * Math.exp(-dy / 200)));
      } else if (mode === 'measure' && this.draft) {
        const p = this.toImage(e.clientX, e.clientY);
        if (p) this.draft.b = p;
      }
      this.draw();
    });

    const end = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) pinch = null;
      if (mode === 'measure' && this.draft) {
        const { value } = this.measureLength(this.draft);
        if (value > 0) {
          const key = this.measureKey();
          this.measurements.set(key, [...(this.measurements.get(key) ?? []), this.draft]);
        }
        this.draft = null;
        this.events.onChange?.();
      }
      mode = null;
      last = null;
      this.draw();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => {
      if (!mode) {
        this.cursor = null;
        this.draw();
      }
    });

    c.addEventListener(
      'wheel',
      (e) => {
        if (!this.series) return;
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          // Zoom about the cursor (also trackpad pinch, which arrives as ctrl+wheel).
          const rect = c.getBoundingClientRect();
          const before = this.zoom;
          this.zoom = Math.min(40, Math.max(0.1, this.zoom * Math.exp(-e.deltaY / 300)));
          const f = this.zoom / before;
          const ox = e.clientX - rect.left - rect.width / 2;
          const oy = e.clientY - rect.top - rect.height / 2;
          this.pan = { x: ox - (ox - this.pan.x) * f, y: oy - (oy - this.pan.y) * f };
          this.draw();
          return;
        }
        const delta = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
        if (Math.abs(delta) >= 50) {
          // A mouse-wheel notch: exactly one slice.
          this.wheelAccum = 0;
          this.step(Math.sign(delta));
          return;
        }
        // Trackpads send many small deltas.
        this.wheelAccum += delta;
        const steps = Math.trunc(this.wheelAccum / 40);
        if (steps) {
          this.wheelAccum -= steps * 40;
          this.step(steps);
        }
      },
      { passive: false },
    );
  }
}
