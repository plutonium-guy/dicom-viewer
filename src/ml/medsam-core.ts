/**
 * LiteMedSAM pre/post-processing, matching the official inference script
 * (github.com/bowang-lab/MedSAM, branch LiteMedSAM, CVPR24_LiteMedSAM_infer.py):
 * longest side → 256 (area resampling), min-max normalisation, zero padding to 256×256,
 * grey replicated to 3 channels; logits cropped and resized back; next-slice box = previous
 * mask's bounding box ± 3 px at 256 scale.
 *
 * One deliberate difference: images with non-square pixels (coronal/sagittal reformats of thick
 * slices) are resampled to square pixels first, so the model sees true anatomical proportions.
 */

export const SIZE = 256;
const BOX_SHIFT = 3;

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Prepared {
  /** NCHW float32 [1, 3, 256, 256]. */
  input: Float32Array;
  /** Size of the image inside the 256×256 canvas (the rest is padding). */
  newW: number;
  newH: number;
}

/** Size after resizing the physical extent so its longest side is 256 px. */
export function targetSize(cols: number, rows: number, spacing: [number, number] = [1, 1]) {
  const w = cols * spacing[1];
  const h = rows * spacing[0];
  const s = SIZE / Math.max(w, h);
  return { newW: Math.max(1, Math.min(SIZE, Math.round(w * s))), newH: Math.max(1, Math.min(SIZE, Math.round(h * s))) };
}

/**
 * Resamples an 8-bit image to the model input. Downscaling averages a k×k grid of bilinear
 * samples per output pixel (close to OpenCV INTER_AREA); upscaling is bilinear.
 */
export function prepare(img: Uint8Array, cols: number, rows: number, spacing?: [number, number]): Prepared {
  const { newW, newH } = targetSize(cols, rows, spacing);
  const sx = cols / newW;
  const sy = rows / newH;
  const kx = Math.max(1, Math.ceil(sx));
  const ky = Math.max(1, Math.ceil(sy));
  const plane = new Float32Array(newW * newH);
  const at = (x: number, y: number) => {
    x = Math.min(Math.max(x, 0), cols - 1);
    y = Math.min(Math.max(y, 0), rows - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, cols - 1), y1 = Math.min(y0 + 1, rows - 1);
    const fx = x - x0, fy = y - y0;
    const a = img[y0 * cols + x0] * (1 - fx) + img[y0 * cols + x1] * fx;
    const b = img[y1 * cols + x0] * (1 - fx) + img[y1 * cols + x1] * fx;
    return a * (1 - fy) + b * fy;
  };
  let min = Infinity;
  let max = -Infinity;
  for (let y = 0; y < newH; y++) {
    for (let x = 0; x < newW; x++) {
      let sum = 0;
      for (let j = 0; j < ky; j++)
        for (let i = 0; i < kx; i++) sum += at((x + (i + 0.5) / kx) * sx - 0.5, (y + (j + 0.5) / ky) * sy - 0.5);
      const v = sum / (kx * ky);
      plane[y * newW + x] = v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  const range = Math.max(max - min, 1e-8);
  const input = new Float32Array(3 * SIZE * SIZE);
  for (let y = 0; y < newH; y++) {
    for (let x = 0; x < newW; x++) {
      const v = (plane[y * newW + x] - min) / range;
      const o = y * SIZE + x;
      input[o] = v;
      input[SIZE * SIZE + o] = v;
      input[2 * SIZE * SIZE + o] = v;
    }
  }
  return { input, newW, newH };
}

/** Image-pixel box → model box (256 scale), truncated like the reference implementation. */
export function toModelBox(b: Box, cols: number, rows: number, p: Pick<Prepared, 'newW' | 'newH'>): Float32Array {
  const fx = p.newW / cols;
  const fy = p.newH / rows;
  const x0 = Math.min(b.x0, b.x1), x1 = Math.max(b.x0, b.x1);
  const y0 = Math.min(b.y0, b.y1), y1 = Math.max(b.y0, b.y1);
  return Float32Array.from([Math.trunc(x0 * fx), Math.trunc(y0 * fy), Math.trunc(x1 * fx), Math.trunc(y1 * fy)]);
}

/** Logits [256×256] → binary mask at image size (bilinear, align_corners = false, logit > 0). */
export function toMask(logits: Float32Array, cols: number, rows: number, p: Pick<Prepared, 'newW' | 'newH'>): Uint8Array {
  const { newW, newH } = p;
  const out = new Uint8Array(cols * rows);
  const sx = newW / cols;
  const sy = newH / rows;
  for (let y = 0; y < rows; y++) {
    const fyRaw = (y + 0.5) * sy - 0.5;
    const fy = Math.min(Math.max(fyRaw, 0), newH - 1);
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, newH - 1), ty = fy - y0;
    for (let x = 0; x < cols; x++) {
      const fx = Math.min(Math.max((x + 0.5) * sx - 0.5, 0), newW - 1);
      const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, newW - 1), tx = fx - x0;
      const a = logits[y0 * SIZE + x0] * (1 - tx) + logits[y0 * SIZE + x1] * tx;
      const b = logits[y1 * SIZE + x0] * (1 - tx) + logits[y1 * SIZE + x1] * tx;
      if (a * (1 - ty) + b * ty > 0) out[y * cols + x] = 1;
    }
  }
  return out;
}

/**
 * Box for the neighbouring slice: the mask's bounding box at 256 scale, grown by 3 px
 * (as the reference), returned in image pixels. Null when the mask is empty.
 */
export function nextBox(logits: Float32Array, cols: number, rows: number, p: Pick<Prepared, 'newW' | 'newH'>): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let y = 0; y < p.newH; y++) {
    for (let x = 0; x < p.newW; x++) {
      if (logits[y * SIZE + x] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const fx = cols / p.newW;
  const fy = rows / p.newH;
  return {
    x0: Math.max(0, x0 - BOX_SHIFT) * fx,
    y0: Math.max(0, y0 - BOX_SHIFT) * fy,
    x1: Math.min(SIZE, x1 + BOX_SHIFT) * fx,
    y1: Math.min(SIZE, y1 + BOX_SHIFT) * fy,
  };
}

/** Minimal slice of the onnxruntime-web API used here (lets tests pass the Node build). */
export interface OrtLike {
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}
export interface SessionLike {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>>;
}

/** Encoder + decoder pair. */
export class MedSAM {
  constructor(private ort: OrtLike, private encoder: SessionLike, private decoder: SessionLike) {}

  async embed(p: Prepared): Promise<Float32Array> {
    const out = await this.encoder.run({ image: new this.ort.Tensor('float32', p.input, [1, 3, SIZE, SIZE]) });
    return out.embedding.data as Float32Array;
  }

  async decode(embedding: Float32Array, box: Float32Array): Promise<{ logits: Float32Array; iou: number }> {
    const out = await this.decoder.run({
      embedding: new this.ort.Tensor('float32', embedding, [1, 256, 64, 64]),
      box: new this.ort.Tensor('float32', box, [1, 4]),
    });
    return { logits: out.logits.data as Float32Array, iou: (out.iou.data as Float32Array)[0] };
  }

  /** Full 2D segmentation of one 8-bit image with a box prompt in image pixels. */
  async segment(img: Uint8Array, cols: number, rows: number, box: Box, spacing?: [number, number]) {
    const prepared = prepare(img, cols, rows, spacing);
    const embedding = await this.embed(prepared);
    const { logits, iou } = await this.decode(embedding, toModelBox(box, cols, rows, prepared));
    return { mask: toMask(logits, cols, rows, prepared), next: nextBox(logits, cols, rows, prepared), iou };
  }
}

/**
 * Mean brightness inside a mask minus the mean of a ring around it (the mask's bounding box grown
 * by a quarter of its size). Used to stop slice-to-slice propagation when the structure fades:
 * SAM-style models always return a mask for a box, even in uniform tissue.
 */
export function maskContrast(img: Uint8Array, mask: Uint8Array, cols: number, rows: number): number | null {
  let x0 = cols, y0 = rows, x1 = -1, y1 = -1, inSum = 0, inN = 0;
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      if (!mask[y * cols + x]) continue;
      inSum += img[y * cols + x];
      inN++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  if (!inN) return null;
  const mx = Math.max(2, Math.round((x1 - x0 + 1) / 4));
  const my = Math.max(2, Math.round((y1 - y0 + 1) / 4));
  let outSum = 0, outN = 0;
  for (let y = Math.max(0, y0 - my); y <= Math.min(rows - 1, y1 + my); y++)
    for (let x = Math.max(0, x0 - mx); x <= Math.min(cols - 1, x1 + mx); x++) {
      if (mask[y * cols + x]) continue;
      outSum += img[y * cols + x];
      outN++;
    }
  return outN ? inSum / inN - outSum / outN : null;
}

/** Whether propagation should continue, given this slice's contrast and the first slice's. */
export function stillVisible(contrast: number | null, first: number | null, keep = 0.35): boolean {
  if (contrast === null) return false;
  if (first === null || Math.abs(first) < 4) return true; // no reliable reference: rely on the mask
  return Math.sign(contrast) === Math.sign(first) && Math.abs(contrast) >= keep * Math.abs(first);
}
