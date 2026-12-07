import type { Volume } from '../volume/volume';

export interface Segment {
  id: number;
  name: string;
  /** CSS colour and the same as RGB bytes for overlays. */
  color: string;
  rgb: [number, number, number];
  visible: boolean;
  voxels: number;
  /** How it was made, for the list. */
  method: 'Region grow' | 'LiteMedSAM';
}

const PALETTE: [number, number, number][] = [
  [255, 99, 71], [64, 196, 255], [255, 202, 40], [124, 236, 130], [206, 147, 216],
  [255, 138, 101], [77, 208, 225], [174, 213, 129], [240, 98, 146], [149, 117, 205],
];

/** A label map over a volume (one byte per voxel; 0 = none) and its segments. */
export class Segmentation {
  readonly labels: Uint8Array;
  segments: Segment[] = [];
  /** Bumped on every change so views can redraw. */
  version = 0;
  private nextId = 1;

  constructor(readonly volume: Volume) {
    this.labels = new Uint8Array(volume.data.length);
  }

  /** mm³ per voxel. */
  get voxelVolume() {
    const [sx, sy, sz] = this.volume.spacing;
    return sx * sy * sz;
  }

  create(method: Segment['method']): Segment {
    if (this.nextId > 255) throw new Error('At most 255 segments');
    const id = this.nextId++;
    const rgb = PALETTE[(id - 1) % PALETTE.length];
    const seg: Segment = { id, name: `Segment ${id}`, rgb, color: `rgb(${rgb.join(',')})`, visible: true, voxels: 0, method };
    this.segments.push(seg);
    return seg;
  }

  get(id: number) {
    return this.segments.find((s) => s.id === id);
  }

  recount(id: number) {
    let n = 0;
    for (let i = 0; i < this.labels.length; i++) if (this.labels[i] === id) n++;
    const s = this.get(id);
    if (s) s.voxels = n;
    this.version++;
    return n;
  }

  remove(id: number) {
    for (let i = 0; i < this.labels.length; i++) if (this.labels[i] === id) this.labels[i] = 0;
    this.segments = this.segments.filter((s) => s.id !== id);
    this.version++;
  }

  clear() {
    this.labels.fill(0);
    this.segments = [];
    this.version++;
  }

  /** Volume of a segment in mL. */
  millilitres(id: number) {
    return ((this.get(id)?.voxels ?? 0) * this.voxelVolume) / 1000;
  }

  /** RGB per label id (alpha 0 for hidden / none), for overlays. */
  colorTable(): Uint8Array {
    const t = new Uint8Array(256 * 4);
    for (const s of this.segments) {
      if (!s.visible) continue;
      t.set([...s.rgb, 255], s.id * 4);
    }
    return t;
  }

  /** Int16 0/100 mask of one segment, cropped to its bounding box (for meshing). */
  maskOf(id: number): { data: Int16Array; crop: [[number, number], [number, number], [number, number]] } | null {
    const [nx, ny, nz] = this.volume.dims;
    let x0 = nx, y0 = ny, z0 = nz, x1 = -1, y1 = -1, z1 = -1;
    for (let k = 0, o = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++, o++) {
          if (this.labels[o] !== id) continue;
          if (i < x0) x0 = i;
          if (i > x1) x1 = i;
          if (j < y0) y0 = j;
          if (j > y1) y1 = j;
          if (k < z0) z0 = k;
          if (k > z1) z1 = k;
        }
    if (x1 < 0) return null;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, d = z1 - z0 + 1;
    const data = new Int16Array(w * h * d);
    for (let k = 0; k < d; k++)
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++) if (this.labels[(z0 + k) * nx * ny + (y0 + j) * nx + x0 + i] === id) data[k * w * h + j * w + i] = 100;
    return { data, crop: [[x0, x1], [y0, y1], [z0, z1]] };
  }
}

export interface GrowOptions {
  /** Inclusive stored-value range accepted. */
  lo: number;
  hi: number;
  /** Restrict to one plane: axis 0 (i), 1 (j) or 2 (k) at index. */
  plane?: { axis: 0 | 1 | 2; index: number };
  /** Stop (and roll back) beyond this many voxels — the region leaked. */
  maxVoxels?: number;
}

export class LeakError extends Error {}

/**
 * 6-connected flood fill from a seed over voxels whose value is in [lo, hi] and that carry no
 * label yet. Writes `label` into `labels`; returns the number of voxels added.
 */
export function regionGrow(data: Int16Array, dims: [number, number, number], labels: Uint8Array, seed: [number, number, number], label: number, opts: GrowOptions): number {
  const [nx, ny, nz] = dims;
  const [si, sj, sk] = seed.map(Math.floor);
  if (si < 0 || sj < 0 || sk < 0 || si >= nx || sj >= ny || sk >= nz) return 0;
  const { lo, hi, plane } = opts;
  const max = opts.maxVoxels ?? Infinity;
  const start = sk * nx * ny + sj * nx + si;
  const ok = (o: number) => labels[o] === 0 && data[o] >= lo && data[o] <= hi;
  if (!ok(start)) return 0;

  let queue = new Int32Array(1 << 16);
  let head = 0;
  let tail = 0;
  const push = (o: number) => {
    labels[o] = label;
    if (tail === queue.length) {
      // Compact, then grow if still full.
      queue.copyWithin(0, head, tail);
      tail -= head;
      head = 0;
      if (tail === queue.length) {
        const bigger = new Int32Array(queue.length * 2);
        bigger.set(queue);
        queue = bigger;
      }
    }
    queue[tail++] = o;
  };
  const added: number[] = [];
  let count = 0;
  push(start);
  added.push(start);
  count++;
  const inPlane = (i: number, j: number, k: number) =>
    !plane || (plane.axis === 0 ? i === plane.index : plane.axis === 1 ? j === plane.index : k === plane.index);

  while (head < tail) {
    const o = queue[head++];
    const k = Math.floor(o / (nx * ny));
    const r = o - k * nx * ny;
    const j = Math.floor(r / nx);
    const i = r - j * nx;
    const visit = (ii: number, jj: number, kk: number) => {
      if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= nz || !inPlane(ii, jj, kk)) return;
      const n = kk * nx * ny + jj * nx + ii;
      if (!ok(n)) return;
      push(n);
      if (added.length < 5_000_000) added.push(n);
      count++;
    };
    visit(i - 1, j, k);
    visit(i + 1, j, k);
    visit(i, j - 1, k);
    visit(i, j + 1, k);
    visit(i, j, k - 1);
    visit(i, j, k + 1);
    if (count > max) {
      // Roll back: clear exactly what this fill labelled.
      if (added.length === count) for (const n of added) labels[n] = 0;
      else for (let n = 0; n < labels.length; n++) if (labels[n] === label) labels[n] = 0;
      throw new LeakError(`The region kept growing past ${max.toLocaleString()} voxels — lower the tolerance or pick a seed inside a clearer structure.`);
    }
  }
  return count;
}

/** Mean of the 3×3×3 neighbourhood around a voxel (seed value robust to noise). */
export function neighbourhoodMean(data: Int16Array, dims: [number, number, number], [i, j, k]: [number, number, number]): number {
  const [nx, ny, nz] = dims;
  let sum = 0;
  let n = 0;
  for (let dk = -1; dk <= 1; dk++)
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const a = Math.floor(i) + di, b = Math.floor(j) + dj, c = Math.floor(k) + dk;
        if (a < 0 || b < 0 || c < 0 || a >= nx || b >= ny || c >= nz) continue;
        sum += data[c * nx * ny + b * nx + a];
        n++;
      }
  return n ? sum / n : 0;
}
