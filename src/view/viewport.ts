import type { Frame } from '../dicom/pixels';
import { defaultWindow, paint, type Window } from './render';
import type { ImageInfo, ImageSource } from './source';

export type Tool = 'window' | 'pan' | 'zoom' | 'measure' | 'crosshair' | 'grow' | 'box';

export interface Point {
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
  /** Crosshair tool: an image point was picked (image pixel coordinates). */
  onPick?: (p: Point) => void;
  /** The user changed the window by dragging. */
  onWindow?: (w: Window) => void;
  /** The user interacted with this viewport. */
  onActivate?: () => void;
  /** Grow tool: a seed point was clicked (image pixel coordinates). */
  onSeed?: (p: Point) => void;
  /** Box tool: a box was drawn (image pixel coordinates). */
  onBox?: (a: Point, b: Point) => void;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Canvas image viewer for one image source: window/level, zoom/pan, rotate/flip, measurements, cine. */
export class Viewport {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private image = document.createElement('canvas');
  private imageCtx = this.image.getContext('2d')!;
  private overlay: HTMLElement;

  source: ImageSource | null = null;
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
  /** Optional plane name shown in the overlay (e.g. "Sagittal"). */
  label = '';
  /** Crosshair position in image pixel coordinates (MPR). */
  crosshair: Point | null = null;

  private frame: Frame | null = null;
  private frameInfo: ImageInfo | null = null;
  private measurements = new Map<string, Measurement[]>();
  private draft: Measurement | null = null;
  private boxDraft: Measurement | null = null;
  private overlayCanvas = document.createElement('canvas');
  private overlayCtx = this.overlayCanvas.getContext('2d')!;
  /** Opacity of the segmentation overlay. */
  overlayAlpha = 0.45;
  private cursor: Point | null = null;
  private renderToken = 0;
  private timer = 0;
  private wheelAccum = 0;
  private pointers = new Map<number, Point>();

  constructor(private host: HTMLElement, private events: ViewportEvents = {}) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'viewport-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', 'Image viewport');
    this.ctx = this.canvas.getContext('2d')!;
    this.overlay = document.createElement('div');
    this.overlay.className = 'overlay';
    host.append(this.canvas, this.overlay);
    new ResizeObserver(() => this.resize()).observe(host);
    this.bind();
    this.resize();
  }

  get count() {
    return this.source?.count ?? 0;
  }

  setSource(source: ImageSource | null, keepView = false) {
    this.stop();
    this.source = source;
    this.index = source ? source.initial : 0;
    this.frame = null;
    this.frameInfo = null;
    if (!keepView) {
      this.window = null;
      this.crosshair = null;
      this.resetView();
    }
    this.update();
  }

  clear() {
    this.measurements.clear();
    this.setSource(null);
  }

  setIndex(i: number) {
    if (!this.source) return;
    const next = Math.min(Math.max(Math.round(i), 0), this.count - 1);
    if (next === this.index) return;
    this.index = next;
    this.update();
  }

  step(delta: number, wrap = false) {
    if (!this.source) return;
    const n = this.count;
    this.setIndex(wrap ? (((this.index + delta) % n) + n) % n : this.index + delta);
  }

  setWindow(w: Window) {
    this.window = { center: w.center, width: Math.max(1, w.width) };
    this.draw();
  }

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
    if (!this.source || this.count < 2) return;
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

  toBlob(): Promise<Blob | null> {
    return new Promise((resolve) => this.canvas.toBlob(resolve, 'image/png'));
  }

  /** Decodes the current image and redraws; stale decodes are dropped. */
  private async update() {
    const source = this.source;
    const token = ++this.renderToken;
    this.events.onChange?.();
    if (!source) {
      this.frame = null;
      this.draw();
      return;
    }
    const index = this.index;
    try {
      const frame = await source.frame(index);
      if (token !== this.renderToken) return;
      this.frame = frame;
      this.frameInfo = source.info(index);
      this.events.onError?.(null);
      this.draw();
      source.prefetch?.(index);
    } catch (err) {
      if (token !== this.renderToken) return;
      this.frame = null;
      this.frameInfo = source.info(index);
      this.draw();
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  private modality() {
    const info = this.frameInfo;
    return { slope: info?.slope ?? 1, intercept: info?.intercept ?? 0, inverted: info?.inverted ?? false };
  }

  get effectiveWindow(): Window | null {
    if (this.window) return this.window;
    if (!this.frame || !this.frameInfo) return null;
    return defaultWindow(this.frame, this.modality(), this.frameInfo.window);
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
    const [rowSp, colSp] = this.frameInfo?.spacing ?? [1, 1];
    const aspect = rowSp / colSp;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const quarter = this.rotation % 2 === 1;
    const iw = quarter ? frame.rows * aspect : frame.cols;
    const ih = quarter ? frame.cols : frame.rows * aspect;
    const s = Math.min(w / iw, h / ih) * 0.96 * this.zoom;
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

  /** Image pixel coordinates → client (CSS px). */
  toClient(p: Point): Point | null {
    if (!this.frame) return null;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const q = this.matrix().transformPoint(new DOMPoint(p.x, p.y));
    return { x: rect.left + q.x / dpr, y: rect.top + q.y / dpr };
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
      this.drawLabels(frame);
      this.drawCrosshair(m, frame);
      this.drawBoxDraft(m);
      this.drawMeasurements(m);
    }
    this.drawOverlay(win);
  }

  /** Segmentation overlay: label ids → translucent colours, drawn with the image transform. */
  private drawLabels(frame: Frame) {
    const ov = this.source?.overlay?.(this.index);
    if (!ov) return;
    const { labels, colors } = ov;
    if (this.overlayCanvas.width !== frame.cols || this.overlayCanvas.height !== frame.rows) {
      this.overlayCanvas.width = frame.cols;
      this.overlayCanvas.height = frame.rows;
    }
    const img = this.overlayCtx.createImageData(frame.cols, frame.rows);
    const px = new Uint32Array(img.data.buffer);
    const lut = new Uint32Array(256);
    const a = Math.round(this.overlayAlpha * 255);
    for (let id = 1; id < 256; id++) {
      if (colors[id * 4 + 3]) lut[id] = ((a << 24) | (colors[id * 4 + 2] << 16) | (colors[id * 4 + 1] << 8) | colors[id * 4]) >>> 0;
    }
    let any = false;
    for (let i = 0; i < labels.length; i++) {
      const l = labels[i];
      if (l) {
        px[i] = lut[l];
        any = true;
      }
    }
    if (!any) return;
    this.overlayCtx.putImageData(img, 0, 0);
    const smooth = this.ctx.imageSmoothingEnabled;
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(this.overlayCanvas, 0, 0);
    this.ctx.imageSmoothingEnabled = smooth;
  }

  private drawBoxDraft(m: DOMMatrix) {
    if (!this.boxDraft) return;
    const { a, b } = this.boxDraft;
    const corners = [
      [a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y],
    ].map(([x, y]) => m.transformPoint(new DOMPoint(x, y)));
    const { ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.strokeStyle = '#56d6c9';
    ctx.lineWidth = 1.5 * dpr;
    ctx.setLineDash([5 * dpr, 3 * dpr]);
    ctx.beginPath();
    corners.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
  }

  private drawCrosshair(m: DOMMatrix, frame: Frame) {
    if (!this.crosshair) return;
    const { ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const { x, y } = this.crosshair;
    const seg = (ax: number, ay: number, bx: number, by: number) => {
      const a = m.transformPoint(new DOMPoint(ax, ay));
      const b = m.transformPoint(new DOMPoint(bx, by));
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.strokeStyle = 'rgba(86, 214, 201, .75)';
    ctx.lineWidth = 1 * dpr;
    ctx.setLineDash([6 * dpr, 4 * dpr]);
    ctx.beginPath();
    seg(0, y, frame.cols, y);
    seg(x, 0, x, frame.rows);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Length in mm when pixel spacing is known, else in pixels. */
  measureLength(m: Measurement): { value: number; unit: 'mm' | 'px' } {
    const sp = this.frameInfo?.spacing;
    const dx = (m.b.x - m.a.x) * (sp ? sp[1] : 1);
    const dy = (m.b.y - m.a.y) * (sp ? sp[0] : 1);
    return { value: Math.hypot(dx, dy), unit: sp ? 'mm' : 'px' };
  }

  private measureKey() {
    return this.source ? this.source.info(this.index).key : '';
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
    return `${Number.isInteger(v) ? v : v.toFixed(2)}${this.frameInfo?.unit ?? ''}`;
  }

  private drawOverlay(win: Window | null) {
    const info = this.frameInfo;
    this.overlay.hidden = !this.showOverlay || !this.source || !info;
    if (!info || !this.showOverlay || !this.source) return;
    const cursor = this.cursor && this.valueAt(this.cursor);
    const lines = (xs: (string | false | null | undefined)[]) => xs.filter(Boolean).map((x) => `<div>${escapeHtml(String(x))}</div>`).join('');
    this.overlay.innerHTML = `
      <div class="tl${this.label ? ' labelled' : ''}">${lines([this.label, ...info.text.tl])}</div>
      <div class="tr">${lines([...info.text.tr.slice(0, 1), `Im ${this.index + 1} / ${this.count}`, ...info.text.tr.slice(1)])}</div>
      <div class="bl">${lines([win && `W ${Math.round(win.width)}  L ${Math.round(win.center)}`, `Zoom ${Math.round(this.zoom * 100)}%`, this.invert && 'Inverted'])}</div>
      <div class="br">${lines([cursor && this.cursor && `(${Math.floor(this.cursor.x)}, ${Math.floor(this.cursor.y)})  ${cursor}`, ...info.text.br])}</div>`;
  }

  private bind() {
    const c = this.canvas;
    c.addEventListener('contextmenu', (e) => e.preventDefault());

    let last: Point | null = null;
    let mode: Tool | null = null;
    let pinch: { dist: number; zoom: number; mid: Point; pan: Point } | null = null;

    const pick = (e: PointerEvent) => {
      const p = this.toImage(e.clientX, e.clientY);
      if (p && this.frame) {
        this.crosshair = { x: Math.min(Math.max(p.x, 0), this.frame.cols - 0.001), y: Math.min(Math.max(p.y, 0), this.frame.rows - 0.001) };
        this.events.onPick?.(this.crosshair);
      }
    };

    c.addEventListener('pointerdown', (e) => {
      if (!this.frame) return;
      c.focus();
      this.events.onActivate?.();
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
      } else if (mode === 'crosshair') {
        pick(e);
      } else if (mode === 'box') {
        const p = this.toImage(e.clientX, e.clientY);
        if (p) this.boxDraft = { a: p, b: p };
      } else if (mode === 'grow') {
        const p = this.toImage(e.clientX, e.clientY);
        if (p && this.frame && p.x >= 0 && p.y >= 0 && p.x < this.frame.cols && p.y < this.frame.rows) this.events.onSeed?.(p);
        mode = null;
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
          this.events.onWindow?.(this.window);
        }
      } else if (mode === 'pan') {
        this.pan = { x: this.pan.x + dx, y: this.pan.y + dy };
      } else if (mode === 'zoom') {
        this.zoom = Math.min(40, Math.max(0.1, this.zoom * Math.exp(-dy / 200)));
      } else if (mode === 'measure' && this.draft) {
        const p = this.toImage(e.clientX, e.clientY);
        if (p) this.draft.b = p;
      } else if (mode === 'crosshair') {
        pick(e);
      } else if (mode === 'box' && this.boxDraft) {
        const p = this.toImage(e.clientX, e.clientY);
        if (p) this.boxDraft.b = p;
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
      if (mode === 'box' && this.boxDraft && this.frame) {
        const { a, b } = this.boxDraft;
        const clamp = (p: Point) => ({ x: Math.min(Math.max(p.x, 0), this.frame!.cols), y: Math.min(Math.max(p.y, 0), this.frame!.rows) });
        const [p, q] = [clamp(a), clamp(b)];
        this.boxDraft = null;
        if (Math.abs(p.x - q.x) >= 3 && Math.abs(p.y - q.y) >= 3) this.events.onBox?.(p, q);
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
        if (!this.source) return;
        e.preventDefault();
        this.events.onActivate?.();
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
