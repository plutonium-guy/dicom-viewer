import type { Frame } from '../dicom/pixels';
import type { Segmentation } from '../seg/segmentation';
import type { ImageInfo, ImageSource, Overlay } from '../view/source';
import type { Point } from '../view/viewport';
import type { Volume } from './volume';

/** Which volume index a plane steps through: k (the acquired slices), j (rows) or i (columns). */
export type PlaneAxis = 'k' | 'j' | 'i';

/** Anatomical name of a plane from the direction it faces in patient space. */
export function planeName(v: Volume, axis: PlaneAxis): 'Axial' | 'Coronal' | 'Sagittal' {
  const a = v.affine;
  // Normal of the plane = the volume axis it steps along (column of the affine).
  const col = axis === 'i' ? 0 : axis === 'j' ? 1 : 2;
  const n = [Math.abs(a[col * 4]), Math.abs(a[col * 4 + 1]), Math.abs(a[col * 4 + 2])];
  const m = Math.max(...n);
  return n[2] === m ? 'Axial' : n[1] === m ? 'Coronal' : 'Sagittal';
}

/** Image size and in-plane mapping of each plane. */
function layout(v: Volume, axis: PlaneAxis) {
  const [nx, ny, nz] = v.dims;
  const [sx, sy, sz] = v.spacing;
  switch (axis) {
    case 'k': return { cols: nx, rows: ny, count: nz, spacing: [sy, sx] as [number, number] };
    case 'j': return { cols: nx, rows: nz, count: ny, spacing: [sz, sx] as [number, number] };
    case 'i': return { cols: ny, rows: nz, count: nx, spacing: [sz, sy] as [number, number] };
  }
}

/** Voxel coordinates (continuous) of a point on a plane image. */
export function toVoxel(axis: PlaneAxis, index: number, p: Point): [number, number, number] {
  switch (axis) {
    case 'k': return [p.x, p.y, index + 0.5];
    case 'j': return [p.x, index + 0.5, p.y];
    case 'i': return [index + 0.5, p.x, p.y];
  }
}

/** Plane index and image point showing a voxel position. */
export function fromVoxel(axis: PlaneAxis, [i, j, k]: [number, number, number]): { index: number; point: Point } {
  switch (axis) {
    case 'k': return { index: Math.floor(k), point: { x: i, y: j } };
    case 'j': return { index: Math.floor(j), point: { x: i, y: k } };
    case 'i': return { index: Math.floor(i), point: { x: j, y: k } };
  }
}

/** Extracts one plane from voxel data laid out like the volume (stored values, or a label map). */
export function extractPlane<T extends Int16Array | Uint8Array>(v: Volume, axis: PlaneAxis, index: number, data?: T): T {
  const d = (data ?? v.data) as T;
  const [nx, ny] = v.dims;
  const { cols, rows } = layout(v, axis);
  const out = new (d.constructor as { new (n: number): T })(cols * rows);
  if (axis === 'k') {
    out.set(d.subarray(index * nx * ny, (index + 1) * nx * ny));
  } else if (axis === 'j') {
    for (let k = 0; k < rows; k++) out.set(d.subarray(k * nx * ny + index * nx, k * nx * ny + index * nx + nx), k * cols);
  } else {
    for (let k = 0; k < rows; k++) {
      const base = k * nx * ny + index;
      for (let j = 0; j < cols; j++) out[k * cols + j] = d[base + j * nx];
    }
  }
  return out;
}

/**
 * Writes a plane mask into a label map: mask pixels become `label` where the voxel is free (or
 * already this label); this label's voxels outside the mask on that plane are cleared.
 * Returns the number of voxels now labelled on the plane.
 */
export function writePlane(v: Volume, labels: Uint8Array, axis: PlaneAxis, index: number, mask: Uint8Array, label: number): number {
  const [nx, ny] = v.dims;
  const { cols, rows } = layout(v, axis);
  let n = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const o = axis === 'k' ? index * nx * ny + r * nx + c : axis === 'j' ? r * nx * ny + index * nx + c : r * nx * ny + c * nx + index;
      const cur = labels[o];
      if (mask[r * cols + c]) {
        if (cur === 0 || cur === label) {
          labels[o] = label;
          n++;
        }
      } else if (cur === label) {
        labels[o] = 0;
      }
    }
  }
  return n;
}

/** One plane of a volume as a scrollable image source. */
export class PlaneSource implements ImageSource {
  /** Label map shown as a coloured overlay (segmentation). */
  segmentation: Segmentation | null = null;
  readonly cols: number;
  readonly rows: number;
  readonly count: number;
  readonly name: string;
  private spacing: [number, number];

  constructor(readonly volume: Volume, readonly axis: PlaneAxis) {
    const l = layout(volume, axis);
    this.cols = l.cols;
    this.rows = l.rows;
    this.count = l.count;
    this.spacing = l.spacing;
    this.name = planeName(volume, axis);
  }

  get initial() {
    return Math.floor((this.count - 1) / 2);
  }

  async frame(i: number): Promise<Frame> {
    return { kind: 'gray', rows: this.rows, cols: this.cols, data: extractPlane(this.volume, this.axis, i), min: this.volume.dataMin, max: this.volume.dataMax };
  }

  overlay(i: number): Overlay | null {
    const seg = this.segmentation;
    if (!seg || !seg.segments.length) return null;
    return { labels: extractPlane(this.volume, this.axis, i, seg.labels), colors: seg.colorTable() };
  }

  info(i: number): ImageInfo {
    const v = this.volume;
    return {
      key: `${this.axis}:${i}`,
      slope: v.scale,
      intercept: v.offset,
      inverted: false,
      spacing: this.spacing,
      window: v.window,
      unit: v.unit,
      text: { tl: [], tr: [`${v.modality} · ${v.label}`], br: [] },
    };
  }
}
