import type { MeshRequest, MeshResponse } from '../volume/mesh.worker';
import { planeName } from '../volume/mpr';
import { VolumeRenderer, type RenderParams, type TFPoint } from '../volume/render3d';
import { cropVolume, realValue, storedValue, type Crop, type Volume } from '../volume/volume';
import { download } from './export';

interface Preset {
  id: string;
  name: string;
  /** Builds render params; `t` is the slider value in real units. */
  params: (v: Volume, t: number) => Partial<RenderParams>;
  /** Default slider value and what the slider means. */
  initial: (v: Volume) => number;
  slider: string;
}

const BONE: [number, number, number] = [0.93, 0.89, 0.8];
const SKIN: [number, number, number] = [0.93, 0.73, 0.62];
const NEUTRAL: [number, number, number] = [0.84, 0.86, 0.9];

/** Shifts transfer-function points by `d` (the slider moves the whole curve). */
const shift = (tf: TFPoint[], d: number): TFPoint[] => tf.map(([v, ...rgba]) => [v + d, ...rgba] as TFPoint);

const CT_TISSUE: TFPoint[] = [
  [-1000, 0, 0, 0, 0],
  [-600, 0, 0, 0, 0],
  [-420, 0.75, 0.45, 0.38, 0.012],
  [-50, 0.86, 0.56, 0.47, 0.03],
  [150, 0.9, 0.62, 0.52, 0.045],
  [250, 0.95, 0.88, 0.78, 0.25],
  [700, 1, 0.98, 0.92, 0.7],
  [2500, 1, 1, 1, 0.9],
];

const CT_PRESETS: Preset[] = [
  { id: 'bone', name: 'Bone', slider: 'Threshold', initial: () => 300, params: (_, t) => ({ mode: 'iso', iso: t, color: BONE }) },
  { id: 'skin', name: 'Skin', slider: 'Threshold', initial: () => -300, params: (_, t) => ({ mode: 'iso', iso: t, color: SKIN }) },
  { id: 'tissue', name: 'Tissue', slider: 'Shift', initial: () => 0, params: (_, t) => ({ mode: 'dvr', range: [-1100, 2600], tf: shift(CT_TISSUE, t) }) },
  { id: 'mip', name: 'MIP', slider: 'Level', initial: () => 1000, params: (_, t) => ({ mode: 'mip', range: [t - 900, t + 900] }) },
];

const range = (v: Volume): [number, number] => [realValue(v, v.dataMin), realValue(v, v.dataMax)];

const OTHER_PRESETS: Preset[] = [
  { id: 'surface', name: 'Surface', slider: 'Threshold', initial: (v) => v.surface, params: (_, t) => ({ mode: 'iso', iso: t, color: NEUTRAL }) },
  {
    id: 'volume', name: 'Volume', slider: 'Threshold', initial: (v) => v.surface,
    params: (v, t) => {
      const [, hi] = range(v);
      return { mode: 'dvr', range: range(v), tf: [[t - (hi - t) * 0.1, 0, 0, 0, 0], [t, 0.7, 0.72, 0.78, 0.03], [hi, 1, 1, 1, 0.5]] };
    },
  },
  {
    id: 'mip', name: 'MIP', slider: 'Level', initial: (v) => (v.surface + range(v)[1]) / 2,
    params: (v, t) => {
      const w = (range(v)[1] - range(v)[0]) / 2;
      return { mode: 'mip', range: [t - w / 2, t + w / 2] };
    },
  },
];

export interface ThreeEvents {
  toast: (message: string, ms?: number) => void;
}

/** The 3D mode: renderer plus its side panel (presets, threshold, crop, mesh export). */
export class ThreeView {
  readonly renderer: VolumeRenderer;
  private volume: Volume | null = null;
  private presets: Preset[] = CT_PRESETS;
  private preset: Preset = CT_PRESETS[0];
  private crop: [[number, number], [number, number], [number, number]] = [[0, 1], [0, 1], [0, 1]];
  private iso: HTMLInputElement;
  private worker: Worker | null = null;
  exporting = false;

  constructor(private root: HTMLElement, private events: ThreeEvents) {
    this.iso = root.querySelector<HTMLInputElement>('#iso')!;
    this.renderer = new VolumeRenderer(root.querySelector('#three-view')!);
    this.iso.addEventListener('input', () => this.apply());
    root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) =>
      b.addEventListener('click', () => this.renderer.view(b.dataset.view as 'front' | 'side' | 'top')),
    );
    root.querySelector('#view-reset')!.addEventListener('click', () => this.resetView());
    root.querySelector('#crop-reset')!.addEventListener('click', () => this.resetCrop());
    root.querySelector('#mesh-export')!.addEventListener('click', () => this.exportMesh());
  }

  setVolume(v: Volume) {
    if (v === this.volume) {
      this.renderer.requestRender();
      return;
    }
    this.volume = v;
    const f = this.renderer.setVolume(v);
    this.presets = v.modality === 'CT' ? CT_PRESETS : OTHER_PRESETS;
    this.renderPresets();
    this.buildCrop(v);
    const [lo, hi] = range(v);
    this.iso.min = String(Math.floor(lo));
    this.iso.max = String(Math.ceil(hi));
    this.iso.step = String(v.scale === 1 ? 1 : (hi - lo) / 1000);
    this.selectPreset(this.presets[0]);
    const warnings = [...v.warnings, ...(f > 1 ? [`Shown at 1/${f} resolution to fit in GPU memory; exported models use full resolution.`] : [])];
    this.root.querySelector('#volume-warnings')!.innerHTML = warnings.map((w) => `<li>${w}</li>`).join('');
    (this.root.querySelector('#mesh-status') as HTMLElement).textContent = '';
  }

  private renderPresets() {
    const host = this.root.querySelector('#render-presets')!;
    host.innerHTML = this.presets.map((p) => `<button type="button" data-preset="${p.id}" aria-pressed="false">${p.name}</button>`).join('');
    host.querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
      b.addEventListener('click', () => this.selectPreset(this.presets.find((p) => p.id === b.dataset.preset)!)),
    );
  }

  selectPreset(p: Preset) {
    this.preset = p;
    this.root.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === p.id)));
    this.root.querySelector('#iso-label')!.textContent = p.slider;
    this.iso.value = String(p.initial(this.volume!));
    if (p.slider === 'Shift') {
      this.iso.min = '-600';
      this.iso.max = '600';
      this.iso.step = '5';
    } else {
      const [lo, hi] = range(this.volume!);
      this.iso.min = String(Math.floor(lo));
      this.iso.max = String(Math.ceil(hi));
    }
    this.iso.value = String(p.initial(this.volume!));
    this.apply();
  }

  /** Surface threshold currently set (real units), when the preset is a surface. */
  get threshold(): number | null {
    return this.preset.slider === 'Threshold' && this.preset.params(this.volume!, 0).mode !== 'dvr' ? +this.iso.value : null;
  }

  private apply() {
    if (!this.volume) return;
    const t = +this.iso.value;
    const unit = this.volume.unit;
    const out = this.root.querySelector('#iso-value')!;
    out.textContent = this.preset.slider === 'Shift' ? `${t > 0 ? '+' : ''}${Math.round(t)}${unit}` : `${Math.round(t * 10) / 10}${unit}`;
    this.renderer.setParams({ tf: [[0, 0, 0, 0, 0], [1, 1, 1, 1, 1]], range: [0, 1], ...this.preset.params(this.volume, t) });
    const exportBtn = this.root.querySelector<HTMLButtonElement>('#mesh-export')!;
    const isSurface = this.preset.params(this.volume, t).mode === 'iso';
    exportBtn.title = isSurface ? '' : 'Exports the surface at the threshold of the Bone/Surface preset';
  }

  private buildCrop(v: Volume) {
    const label = (axis: 'i' | 'j' | 'k') => ({ Sagittal: 'Right – Left', Coronal: 'Front – Back', Axial: 'Head – Feet' })[planeName(v, axis)];
    const host = this.root.querySelector('#crop')!;
    host.innerHTML = (['i', 'j', 'k'] as const)
      .map(
        (axis, n) => `<div class="crop-row"><span>${label(axis)}</span>
          <input type="range" min="0" max="1000" value="0" data-axis="${n}" data-end="0" aria-label="${label(axis)} start" />
          <input type="range" min="0" max="1000" value="1000" data-axis="${n}" data-end="1" aria-label="${label(axis)} end" /></div>`,
      )
      .join('');
    host.querySelectorAll<HTMLInputElement>('input').forEach((input) =>
      input.addEventListener('input', () => {
        const a = +input.dataset.axis!;
        const e = +input.dataset.end!;
        let value = +input.value / 1000;
        // Keep at least 2% between the two handles.
        if (e === 0) value = Math.min(value, this.crop[a][1] - 0.02);
        else value = Math.max(value, this.crop[a][0] + 0.02);
        input.value = String(Math.round(value * 1000));
        this.crop[a][e] = value;
        this.renderer.setCrop(
          [this.crop[0][0], this.crop[1][0], this.crop[2][0]],
          [this.crop[0][1], this.crop[1][1], this.crop[2][1]],
        );
      }),
    );
    this.resetCrop();
  }

  resetCrop() {
    this.crop = [[0, 1], [0, 1], [0, 1]];
    this.root.querySelectorAll<HTMLInputElement>('#crop input').forEach((i) => (i.value = i.dataset.end === '0' ? '0' : '1000'));
    this.renderer.setCrop([0, 0, 0], [1, 1, 1]);
  }

  resetView() {
    this.renderer.resetView();
  }

  toBlob() {
    return this.renderer.toBlob();
  }

  /** Voxel ranges of the crop box. */
  private voxelCrop(v: Volume): Crop {
    return this.crop.map(([a, b], n) => {
      const d = v.dims[n];
      return [Math.max(0, Math.floor(a * d)), Math.min(d - 1, Math.ceil(b * d) - 1)];
    }) as Crop;
  }

  async exportMesh() {
    const v = this.volume;
    if (!v || this.exporting) return;
    const status = this.root.querySelector<HTMLElement>('#mesh-status')!;
    const button = this.root.querySelector<HTMLButtonElement>('#mesh-export')!;
    const format = (this.root.querySelector('#mesh-format') as HTMLSelectElement).value as 'stl' | 'obj';
    let step = +(this.root.querySelector('#mesh-step') as HTMLSelectElement).value;
    const crop = this.voxelCrop(v);
    const voxels = crop.reduce((n, [a, b]) => n * (b - a + 1), 1);
    if (!step) step = Math.max(1, Math.ceil(Math.cbrt(voxels / 24e6)));
    // DVR/MIP have no surface: fall back to the preset's natural threshold.
    const threshold = this.threshold ?? (v.modality === 'CT' ? 300 : v.surface);
    const sub = cropVolume(v, crop);

    this.exporting = true;
    button.disabled = true;
    status.classList.remove('error');
    status.textContent = `Building surface at ${Math.round(threshold)}${v.unit}…`;
    const started = performance.now();
    try {
      this.worker ??= new Worker(new URL('../volume/mesh.worker.ts', import.meta.url), { type: 'module' });
      const request: MeshRequest = {
        data: sub.data,
        dims: sub.dims,
        affine: sub.affine,
        format,
        options: {
          iso: storedValue(v, threshold),
          step,
          keepLargest: (this.root.querySelector('#mesh-largest') as HTMLInputElement).checked,
          smooth: (this.root.querySelector('#mesh-smooth') as HTMLInputElement).checked ? 6 : 0,
        },
      };
      const res = await new Promise<MeshResponse>((resolve, reject) => {
        this.worker!.onmessage = (e) => resolve(e.data);
        this.worker!.onerror = (e) => reject(new Error(e.message || 'Mesh worker failed'));
        this.worker!.postMessage(request, [sub.data.buffer]);
      });
      if (!res.ok) throw new Error(res.error);
      const name = `${v.label.replace(/[^\w.-]+/g, '_')}-${Math.round(threshold)}.${format}`;
      download(new Blob([res.file], { type: format === 'stl' ? 'model/stl' : 'model/obj' }), name);
      const mb = (res.file.byteLength / 1e6).toFixed(1);
      status.textContent = `Saved ${res.triangles.toLocaleString()} triangles (${mb} MB) in ${((performance.now() - started) / 1000).toFixed(1)} s.`;
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : String(err);
      status.classList.add('error');
      this.events.toast('3D model export failed');
      this.worker?.terminate();
      this.worker = null;
    } finally {
      this.exporting = false;
      button.disabled = false;
    }
  }
}
