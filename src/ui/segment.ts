import { MedSamClient, MODEL_MB } from '../ml/medsam';
import { maskContrast, stillVisible, type Box } from '../ml/medsam-core';
import { LeakError, neighbourhoodMean, regionGrow, Segmentation, type Segment } from '../seg/segmentation';
import type { Window } from '../view/render';
import type { Point } from '../view/viewport';
import { buildMesh } from '../volume/mesher';
import { extractPlane, toVoxel, writePlane, type PlaneSource } from '../volume/mpr';
import { shiftAffine, type Volume } from '../volume/volume';
import { download } from './export';

export type SegTool = 'grow' | 'box';

export interface SegmentEvents {
  /** Something changed that the viewports should redraw. */
  redraw: () => void;
  toast: (message: string, ms?: number) => void;
  /** The user picked a tool in the panel. */
  setTool: (tool: SegTool) => void;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Click-to-segment: region growing and LiteMedSAM box prompts on MPR planes. */
export class SegmentPanel {
  readonly model = new MedSamClient();
  private segs = new WeakMap<Volume, Segmentation>();
  seg: Segmentation | null = null;
  private busy = false;
  private cancelled = false;
  private $ = <T extends HTMLElement = HTMLElement>(sel: string) => this.root.querySelector(sel) as T;

  constructor(private root: HTMLElement, private events: SegmentEvents) {
    root.querySelectorAll<HTMLButtonElement>('[data-seg-tool]').forEach((b) => b.addEventListener('click', () => events.setTool(b.dataset.segTool as SegTool)));
    this.$<HTMLInputElement>('#grow-tol').addEventListener('input', () => this.syncTolerance());
    this.$('#seg-clear').addEventListener('click', () => {
      this.seg?.clear();
      this.render();
      events.redraw();
    });
    this.$('#seg-cancel').addEventListener('click', () => (this.cancelled = true));
    this.$('#model-load').addEventListener('click', () => this.ensureModel().catch(() => {}));
    this.$('#model-status').textContent = `LiteMedSAM (Apache-2.0) · ${MODEL_MB} MB, downloaded once and cached`;
  }

  /** Attaches the label map for a volume (kept per volume while it stays open). */
  setVolume(v: Volume, sources: PlaneSource[]) {
    let seg = this.segs.get(v);
    if (!seg) {
      seg = new Segmentation(v);
      this.segs.set(v, seg);
    }
    this.seg = seg;
    for (const s of sources) s.segmentation = seg;
    const tol = this.$<HTMLInputElement>('#grow-tol');
    const range = (v.dataMax - v.dataMin) * v.scale;
    if (v.unit === ' HU') {
      tol.min = '5';
      tol.max = '500';
      tol.step = '5';
      tol.value = '80';
    } else {
      tol.min = String(Math.max(1, Math.round(range / 200)));
      tol.max = String(Math.round(range / 2));
      tol.step = String(Math.max(1, Math.round(range / 400)));
      tol.value = String(Math.round(range / 10));
    }
    this.syncTolerance();
    this.render();
  }

  showTool(tool: SegTool | null) {
    this.root.querySelectorAll<HTMLButtonElement>('[data-seg-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.segTool === tool)));
    this.$('#grow-opts').hidden = tool !== 'grow';
    this.$('#box-opts').hidden = tool !== 'box';
    this.$('#seg-hint').textContent =
      tool === 'grow'
        ? 'Click inside a structure: neighbouring voxels within the tolerance of its value join it, in 3D.'
        : tool === 'box'
          ? 'Drag a box around one structure. LiteMedSAM outlines it, then follows it slice by slice.'
          : 'Pick a method, then click or drag on any of the three views.';
    if (tool === 'box' && this.model.state === 'idle') this.renderModelState();
  }

  private syncTolerance() {
    const unit = this.seg?.volume.unit ?? '';
    this.$('#grow-tol-value').textContent = `± ${this.$<HTMLInputElement>('#grow-tol').value}${unit}`;
  }

  private status(text: string, error = false) {
    const s = this.$('#seg-status');
    s.textContent = text;
    s.classList.toggle('error', error);
  }

  // ---------- region grow ----------

  grow(src: PlaneSource, index: number, p: Point) {
    const seg = this.seg;
    if (!seg || this.busy) return;
    const v = seg.volume;
    const voxel = toVoxel(src.axis, index, p);
    const seed = neighbourhoodMean(v.data, v.dims, voxel);
    const tol = +this.$<HTMLInputElement>('#grow-tol').value / v.scale;
    const sliceOnly = this.$<HTMLInputElement>('#grow-slice').checked;
    const segment = seg.create('Region grow');
    const t0 = performance.now();
    try {
      const n = regionGrow(v.data, v.dims, seg.labels, voxel, segment.id, {
        lo: Math.floor(seed - tol),
        hi: Math.ceil(seed + tol),
        plane: sliceOnly ? { axis: ({ i: 0, j: 1, k: 2 } as const)[src.axis], index } : undefined,
        maxVoxels: Math.floor(v.data.length * 0.35),
      });
      if (!n) {
        seg.remove(segment.id);
        this.status('That point is already part of a segment.');
      } else {
        seg.recount(segment.id);
        this.status(`Grew ${n.toLocaleString()} voxels in ${Math.round(performance.now() - t0)} ms.`);
      }
    } catch (err) {
      seg.remove(segment.id);
      this.status(err instanceof Error ? err.message : String(err), err instanceof LeakError);
    }
    this.render();
    this.events.redraw();
  }

  // ---------- LiteMedSAM ----------

  private renderModelState(progress?: number) {
    const m = this.model;
    const state = this.$('#model-state');
    const bar = this.$('#model-progress');
    const load = this.$<HTMLButtonElement>('#model-load');
    bar.hidden = m.state !== 'loading';
    if (progress !== undefined) (bar.firstElementChild as HTMLElement).style.width = `${Math.round(progress * 100)}%`;
    load.hidden = m.state === 'ready' || m.state === 'loading';
    load.textContent = m.state === 'error' ? 'Retry loading the model' : 'Load the model';
    state.className = `model-state ${m.state}`;
    state.textContent =
      m.state === 'ready'
        ? m.backend === 'webgpu'
          ? `Ready · GPU (WebGPU${m.adapter ? `, ${m.adapter}` : ''})`
          : 'Ready · CPU (WebAssembly) — WebGPU not available here'
        : m.state === 'loading'
          ? progress !== undefined && progress < 1
            ? `Downloading… ${Math.round(progress * 100)}%`
            : 'Starting the model…'
          : m.state === 'error'
            ? `Could not load: ${m.error}`
            : 'Not loaded yet';
  }

  async ensureModel() {
    if (this.model.state === 'ready') return;
    this.renderModelState(0);
    try {
      await this.model.load((loaded, total) => this.renderModelState(total ? Math.min(0.99, loaded / total) : undefined));
    } finally {
      this.renderModelState();
    }
  }

  /** Converts a plane to 8 bits through the viewport's window (what the user sees). */
  private eightBit(src: PlaneSource, index: number, win: Window): Uint8Array {
    const v = src.volume;
    const plane = extractPlane(v, src.axis, index);
    const lo = win.center - win.width / 2;
    const k = 255 / Math.max(win.width, 1e-6);
    const out = new Uint8Array(plane.length);
    for (let i = 0; i < plane.length; i++) {
      const g = (plane[i] * v.scale + v.offset - lo) * k;
      out[i] = g < 0 ? 0 : g > 255 ? 255 : g;
    }
    return out;
  }

  async box(src: PlaneSource, index: number, a: Point, b: Point, win: Window) {
    const seg = this.seg;
    if (!seg || this.busy) return;
    this.busy = true;
    this.cancelled = false;
    this.$('#seg-cancel').hidden = false;
    let segment: Segment | null = null;
    try {
      await this.ensureModel();
      segment = seg.create('LiteMedSAM');
      this.render();
      const spacing = src.info(index).spacing;
      const run = async (i: number, box: Box) => {
        const img = this.eightBit(src, i, win);
        // The image buffer is transferred to the worker; keep a copy for the contrast check.
        const r = await this.model.segment(img.slice(), src.cols, src.rows, box, spacing);
        const contrast = maskContrast(img, r.mask, src.cols, src.rows);
        return { mask: r.mask, next: r.next, ms: r.ms, iou: r.iou, contrast };
      };
      const write = (i: number, mask: Uint8Array) => writePlane(seg.volume, seg.labels, src.axis, i, mask, segment!.id);
      const first = await run(index, { x0: a.x, y0: a.y, x1: b.x, y1: b.y });
      let slices = write(index, first.mask) > 0 ? 1 : 0;
      let last = first.ms;
      seg.version++;
      this.events.redraw();
      if (this.$<HTMLInputElement>('#box-propagate').checked && first.next) {
        // Follow the structure away from the start slice in both directions (as the reference
        // 3D inference does), until the mask disappears.
        for (const dir of [1, -1]) {
          let box: Box | null = first.next;
          for (let i = index + dir; box && i >= 0 && i < src.count && !this.cancelled; i += dir) {
            const r = await run(i, box);
            last = r.ms;
            let area = 0;
            for (let k = 0; k < r.mask.length; k++) area += r.mask[k];
            // Stop where the structure ends: empty mask, or it no longer stands out from its surroundings.
            if (area < 3 || !stillVisible(r.contrast, first.contrast)) break;
            write(i, r.mask);
            slices++;
            box = r.next;
            seg.version++;
            this.status(`Slice ${i + 1}: ${slices} slices so far · ${Math.round(r.ms)} ms per slice`);
            this.events.redraw();
          }
        }
      }
      const n = seg.recount(segment.id);
      if (!n) {
        seg.remove(segment.id);
        this.status('The model found nothing in that box — try a tighter box around one structure.', true);
      } else {
        this.status(`${this.cancelled ? 'Stopped' : 'Done'}: ${slices} slice${slices === 1 ? '' : 's'}, ${n.toLocaleString()} voxels · ${Math.round(last)} ms per slice on ${this.model.backend === 'webgpu' ? 'GPU' : 'CPU'}.`);
      }
    } catch (err) {
      if (segment) seg.remove(segment.id);
      this.status(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.busy = false;
      this.$('#seg-cancel').hidden = true;
      this.render();
      this.events.redraw();
    }
  }

  // ---------- list ----------

  render() {
    const seg = this.seg;
    const list = this.$('#seg-list');
    const items = seg?.segments ?? [];
    this.$('#seg-empty').hidden = items.length > 0;
    this.$<HTMLButtonElement>('#seg-clear').hidden = !items.length;
    list.innerHTML = items
      .map(
        (s) => `<li data-id="${s.id}">
          <span class="swatch" style="background:${s.color}"></span>
          <div class="seg-text">
            <input class="seg-name" value="${escapeHtml(s.name)}" aria-label="Segment name" maxlength="40" />
            <span class="seg-meta">${seg!.millilitres(s.id).toFixed(s.voxels * seg!.voxelVolume < 10_000 ? 2 : 1)} mL · ${s.method}</span>
          </div>
          <button type="button" class="icon small" data-act="toggle" aria-pressed="${s.visible}" title="Show / hide">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></svg>
          </button>
          <button type="button" class="icon small" data-act="stl" title="Export this segment as STL">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 19h14" /></svg>
          </button>
          <button type="button" class="icon small" data-act="delete" title="Delete">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </li>`,
      )
      .join('');
    list.querySelectorAll<HTMLLIElement>('li').forEach((li) => {
      const id = +li.dataset.id!;
      const s = seg!.get(id)!;
      li.querySelector<HTMLInputElement>('.seg-name')!.addEventListener('change', (e) => (s.name = (e.target as HTMLInputElement).value.trim() || s.name));
      li.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) =>
        b.addEventListener('click', () => {
          const act = b.dataset.act;
          if (act === 'toggle') {
            s.visible = !s.visible;
            seg!.version++;
          } else if (act === 'delete') {
            seg!.remove(id);
          } else if (act === 'stl') {
            this.exportSegment(s);
            return;
          }
          this.render();
          this.events.redraw();
        }),
      );
    });
  }

  async exportSegment(s: Segment) {
    const seg = this.seg;
    const mask = seg?.maskOf(s.id);
    if (!seg || !mask) return;
    const [[x0, x1], [y0, y1], [z0, z1]] = mask.crop;
    this.status(`Building ${s.name}…`);
    try {
      const res = await buildMesh({
        data: mask.data,
        dims: [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1],
        affine: shiftAffine(seg.volume, x0, y0, z0),
        format: 'stl',
        options: { iso: 50, smooth: 6 },
      });
      download(new Blob([res.file], { type: 'model/stl' }), `${s.name.replace(/[^\w.-]+/g, '_')}.stl`);
      this.status(`Saved ${s.name}: ${res.triangles.toLocaleString()} triangles.`);
    } catch (err) {
      this.status(err instanceof Error ? err.message : String(err), true);
    }
  }
}
