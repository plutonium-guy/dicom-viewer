import type { Frame } from '../dicom/pixels';

export interface Window {
  center: number;
  width: number;
}

export interface Modality {
  slope: number;
  intercept: number;
  /** MONOCHROME1: low values are white. */
  inverted: boolean;
}

/** DICOM linear VOI function (PS3.3 C.11.2.1.2.1) → 0..255. */
export function voi(value: number, { center, width }: Window): number {
  const w = Math.max(width, 1);
  const lo = center - 0.5 - (w - 1) / 2;
  const hi = center - 0.5 + (w - 1) / 2;
  if (value <= lo) return 0;
  if (value > hi) return 255;
  return Math.round(((value - (center - 0.5)) / (w - 1) + 0.5) * 255);
}

/** Default window: the file's own, else the full range of the frame. */
export function defaultWindow(frame: Frame, m: Modality, fileWindow?: Partial<Window>): Window {
  if (fileWindow?.center !== undefined && fileWindow.width !== undefined) {
    return { center: fileWindow.center, width: fileWindow.width };
  }
  if (frame.kind === 'rgb') return { center: 128, width: 256 }; // identity for 8-bit channels
  const a = frame.min * m.slope + m.intercept;
  const b = frame.max * m.slope + m.intercept;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return { center: (lo + hi) / 2, width: Math.max(hi - lo, 1) };
}

/**
 * Paints a frame into RGBA pixels. Grayscale goes through a lookup table over the stored-value
 * range, so the per-pixel work is one table read.
 */
export function paint(frame: Frame, m: Modality, win: Window, invert: boolean, out: Uint8ClampedArray): void {
  const px = new Uint32Array(out.buffer, out.byteOffset, out.length >> 2);
  const flip = m.inverted !== invert;
  if (frame.kind === 'rgb') {
    const d = frame.data;
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) lut[v] = flip ? 255 - voi(v, win) : voi(v, win);
    for (let i = 0, j = 0; i < px.length; i++, j += 3) {
      px[i] = 0xff000000 | (lut[d[j + 2]] << 16) | (lut[d[j + 1]] << 8) | lut[d[j]];
    }
    return;
  }
  const { data, min, max } = frame;
  const span = max - min + 1;
  if (span <= 1 << 20) {
    const lut = new Uint32Array(span);
    for (let v = 0; v < span; v++) {
      let g = voi((v + min) * m.slope + m.intercept, win);
      if (flip) g = 255 - g;
      lut[v] = 0xff000000 | (g << 16) | (g << 8) | g;
    }
    for (let i = 0; i < px.length; i++) px[i] = lut[data[i] - min];
  } else {
    for (let i = 0; i < px.length; i++) {
      let g = voi(data[i] * m.slope + m.intercept, win);
      if (flip) g = 255 - g;
      px[i] = 0xff000000 | (g << 16) | (g << 8) | g;
    }
  }
}

/** Common CT windows (Hounsfield units). */
export const CT_PRESETS: { name: string; key: string; center: number; width: number }[] = [
  { name: 'Soft tissue', key: '1', center: 40, width: 400 },
  { name: 'Lung', key: '2', center: -600, width: 1500 },
  { name: 'Bone', key: '3', center: 400, width: 1800 },
  { name: 'Brain', key: '4', center: 40, width: 80 },
  { name: 'Liver', key: '5', center: 60, width: 160 },
  { name: 'Mediastinum', key: '6', center: 50, width: 350 },
];
