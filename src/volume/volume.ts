import { decodeFrame } from '../dicom/pixels';
import type { Series } from '../dicom/series';
import type { Window } from '../view/render';

/**
 * A series stacked into a 3D grid. Voxel (i, j, k) is column i, row j of slice k (in series order).
 * Values are stored as Int16 so a 512³ CT stays at 256 MB: real = data * scale + offset.
 */
export interface Volume {
  dims: [number, number, number];
  /** mm between voxel centres along i (columns), j (rows) and k (slices). */
  spacing: [number, number, number];
  data: Int16Array;
  scale: number;
  offset: number;
  /** Stored-value range actually present. */
  dataMin: number;
  dataMax: number;
  /** Voxel → patient (LPS, mm), column-major 4×4 (as WebGL expects). */
  affine: Float64Array;
  modality: string;
  unit: string;
  window: Window;
  /** Suggested surface threshold in real units (bone for CT, Otsu otherwise). */
  surface: number;
  warnings: string[];
  label: string;
}

export class VolumeError extends Error {}

const MIN_SLICES = 3;

function sub(a: number[], b: number[]) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Why this series can't become a volume, or null if it can. Header-only, so cheap. */
export function volumeProblem(series: Series | null): string | null {
  if (!series) return 'Open a series first';
  const slices = series.slices;
  if (slices.length < MIN_SLICES) return `3D needs a stack of at least ${MIN_SLICES} slices`;
  const first = slices[0].inst;
  if (first.samplesPerPixel !== 1 || first.photometric.toUpperCase() === 'PALETTE COLOR') return '3D works on grayscale scans (CT, MR, PET)';
  for (const s of slices) {
    if (s.inst.rows !== first.rows || s.inst.cols !== first.cols) return 'Slices have different sizes';
    if (s.inst.orientation && first.orientation && s.inst.orientation.some((v, i) => Math.abs(v - first.orientation![i]) > 1e-3)) {
      return 'Slices have different orientations (e.g. a scout or mixed series)';
    }
  }
  if (first.orientation && slices.every((s) => s.inst.position)) {
    const n = cross(first.orientation.slice(0, 3), first.orientation.slice(3));
    const z = slices.map((s) => dot(s.inst.position!, n));
    for (let k = 1; k < z.length; k++) if (Math.abs(z[k] - z[k - 1]) < 1e-3) return 'Several images share one position (not a single stack)';
  }
  return null;
}

/** Slice geometry: spacing between slices and the voxel → patient transform. */
function geometry(series: Series, rowSpacing: number, colSpacing: number) {
  const slices = series.slices;
  const first = slices[0].inst;
  const warnings: string[] = [];
  const o = first.orientation ?? [1, 0, 0, 0, 1, 0];
  const row = o.slice(0, 3); // direction of increasing column index
  const col = o.slice(3); // direction of increasing row index
  const normal = cross(row, col);
  let step: number[];
  let dz: number;
  if (slices.every((s) => s.inst.position) && first.orientation) {
    const p = slices.map((s) => s.inst.position as unknown as number[]);
    const gaps = p.slice(1).map((q, k) => dot(sub(q, p[k]), normal));
    const sorted = gaps.map(Math.abs).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (sorted[sorted.length - 1] - sorted[0] > median * 0.25) {
      warnings.push('Slice spacing is uneven (missing or overlapping slices); 3D shapes may be distorted.');
    }
    dz = median;
    const sign = Math.sign(gaps.reduce((a, b) => a + b, 0)) || 1;
    step = normal.map((v) => v * sign * dz);
  } else {
    dz = first.sliceThickness && first.sliceThickness > 0 ? first.sliceThickness : 1;
    warnings.push(`No slice positions in the files; assuming ${dz} mm between slices.`);
    step = normal.map((v) => v * dz);
  }
  const origin = first.position ?? [0, 0, 0];
  // Column-major 4×4: columns are the i, j, k axes in mm, then the origin.
  const affine = new Float64Array([
    row[0] * colSpacing, row[1] * colSpacing, row[2] * colSpacing, 0,
    col[0] * rowSpacing, col[1] * rowSpacing, col[2] * rowSpacing, 0,
    step[0], step[1], step[2], 0,
    origin[0], origin[1], origin[2], 1,
  ]);
  return { dz, affine, warnings };
}

/** Otsu's threshold over a 256-bin histogram of stored values. */
export function otsu(data: Int16Array, min: number, max: number): number {
  const bins = 256;
  const hist = new Float64Array(bins);
  const span = Math.max(1, max - min);
  const stride = Math.max(1, Math.floor(data.length / 2_000_000));
  for (let i = 0; i < data.length; i += stride) hist[Math.min(bins - 1, Math.floor(((data[i] - min) / span) * bins))]++;
  let total = 0;
  let sum = 0;
  for (let b = 0; b < bins; b++) {
    total += hist[b];
    sum += b * hist[b];
  }
  let wB = 0;
  let sumB = 0;
  let best = 0;
  let threshold = 0;
  for (let b = 0; b < bins; b++) {
    wB += hist[b];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += b * hist[b];
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
    if (between > best) {
      best = between;
      threshold = b;
    }
  }
  return min + ((threshold + 1) / bins) * span;
}

export interface BuildOptions {
  /** Downsample in-plane by 2 until the volume has at most this many voxels. */
  maxVoxels?: number;
  onProgress?: (done: number, total: number) => void;
}

/** Decodes every slice of a series into a Volume. */
export async function buildVolume(series: Series, { maxVoxels = 200e6, onProgress }: BuildOptions = {}): Promise<Volume> {
  const problem = volumeProblem(series);
  if (problem) throw new VolumeError(problem);
  const slices = series.slices;
  const first = slices[0].inst;
  const nz = slices.length;
  let f = 1;
  while ((first.cols / f) * (first.rows / f) * nz > maxVoxels) f *= 2;
  const nx = Math.floor(first.cols / f);
  const ny = Math.floor(first.rows / f);
  const [rowSp, colSp] = first.pixelSpacing ?? [1, 1];
  const { dz, affine, warnings } = geometry(series, rowSp * f, colSp * f);
  if (f > 1) warnings.push(`Downsampled ${f}× in-plane to fit in memory.`);
  if (!first.pixelSpacing) warnings.push('No pixel spacing in the files; sizes are in pixels, not mm.');

  // Map real values into Int16. Integer rescales that fit keep exact values (HU stay exact).
  let lo = Infinity;
  let hi = -Infinity;
  let integer = true;
  for (const s of slices) {
    const { bitsStored: bs, pixelRepresentation: pr, slope, intercept } = s.inst;
    const smin = pr ? -(2 ** (bs - 1)) : 0;
    const smax = pr ? 2 ** (bs - 1) - 1 : 2 ** bs - 1;
    const a = smin * slope + intercept;
    const b = smax * slope + intercept;
    lo = Math.min(lo, a, b);
    hi = Math.max(hi, a, b);
    if (!Number.isInteger(slope) || !Number.isInteger(intercept)) integer = false;
  }
  const exact = integer && hi - lo <= 65535;
  const scale = exact ? 1 : Math.max((hi - lo) / 65534, 1e-12);
  const offset = exact ? Math.floor((lo + hi) / 2) : (lo + hi) / 2;

  const data = new Int16Array(nx * ny * nz);
  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (let k = 0; k < nz; k++) {
    const s = slices[k];
    const frame = await decodeFrame(s.inst, s.frame);
    if (frame.kind !== 'gray') throw new VolumeError('3D works on grayscale scans');
    const { slope, intercept } = s.inst;
    const base = k * nx * ny;
    for (let j = 0; j < ny; j++) {
      const srcRow = j * f * frame.cols;
      for (let i = 0; i < nx; i++) {
        const v = Math.round((frame.data[srcRow + i * f] * slope + intercept - offset) / scale);
        const c = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
        data[base + j * nx + i] = c;
        if (c < dataMin) dataMin = c;
        if (c > dataMax) dataMax = c;
      }
    }
    if (onProgress && (k % 8 === 0 || k === nz - 1)) {
      onProgress(k + 1, nz);
      await new Promise((r) => setTimeout(r));
    }
  }

  const real = (v: number) => v * scale + offset;
  const isCT = first.modality === 'CT';
  const surface = isCT && real(dataMax) > 300 ? 300 : otsu(data, dataMin, dataMax) * scale + offset;
  const window = first.windowCenter !== undefined && first.windowWidth !== undefined
    ? { center: first.windowCenter, width: first.windowWidth }
    : { center: (real(dataMin) + real(dataMax)) / 2, width: Math.max(1, real(dataMax) - real(dataMin)) };
  return {
    dims: [nx, ny, nz],
    spacing: [colSp * f, rowSp * f, dz],
    data,
    scale,
    offset,
    dataMin,
    dataMax,
    affine,
    modality: first.modality,
    unit: isCT ? ' HU' : '',
    window,
    surface,
    warnings,
    label: series.description || `Series ${series.number}`,
  };
}

/** Real-unit value of a stored voxel value. */
export const realValue = (v: Volume, stored: number) => stored * v.scale + v.offset;
/** Stored value for a real-unit value (clamped to Int16). */
export const storedValue = (v: Volume, real: number) => Math.max(-32768, Math.min(32767, Math.round((real - v.offset) / v.scale)));

export type Crop = [[number, number], [number, number], [number, number]];

/** Copies a voxel box out of the volume, with the affine moved to the box's corner. */
export function cropVolume(v: Volume, crop: Crop): { data: Int16Array; dims: [number, number, number]; affine: Float64Array } {
  const [nx, ny] = v.dims;
  const [[x0, x1], [y0, y1], [z0, z1]] = crop;
  const dims: [number, number, number] = [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1];
  const data = new Int16Array(dims[0] * dims[1] * dims[2]);
  let o = 0;
  for (let k = z0; k <= z1; k++)
    for (let j = y0; j <= y1; j++) {
      const row = k * nx * ny + j * nx;
      data.set(v.data.subarray(row + x0, row + x1 + 1), o);
      o += dims[0];
    }
  return { data, dims, affine: shiftAffine(v, x0, y0, z0) };
}

/** The volume's affine with its origin moved to voxel (x0, y0, z0). */
export function shiftAffine(v: Volume, x0: number, y0: number, z0: number): Float64Array {
  const a = Float64Array.from(v.affine);
  for (let r = 0; r < 3; r++) a[12 + r] += v.affine[r] * x0 + v.affine[4 + r] * y0 + v.affine[8 + r] * z0;
  return a;
}
