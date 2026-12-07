import dicomParser from 'dicom-parser';
import { decodeJ2K, decodeJpegBaseline, decodeJpegLossless, decodeJpegLS } from './codecs';
import { TS, type Instance } from './parse';

export type GrayArray = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array;

/** A decoded frame: stored values (before rescale) for grayscale, or interleaved RGB bytes. */
export type Frame =
  | { kind: 'gray'; rows: number; cols: number; data: GrayArray; min: number; max: number }
  | { kind: 'rgb'; rows: number; cols: number; data: Uint8Array };

export class UnsupportedError extends Error {}

const NATIVE = new Set<string>([TS.implicitLE, TS.explicitLE, TS.deflatedLE, TS.explicitBE]);
const SUPPORTED = new Set<string>([
  ...NATIVE, TS.rle, TS.jpegBaseline, TS.jpegExtended, TS.jpegLossless, TS.jpegLosslessSV1,
  TS.jpegLS, TS.jpegLSNearLossless, TS.j2kLossless, TS.j2k,
]);

export const isSupportedSyntax = (uid: string) => SUPPORTED.has(uid);

/** Copies bytes into a fresh, aligned buffer (typed-array views need aligned offsets). */
const copy = (bytes: Uint8Array) => new Uint8Array(bytes);

function encapsulatedFrame(inst: Instance, index: number): Uint8Array {
  const { ds } = inst;
  const el = ds.elements.x7fe00010;
  if (!el.fragments?.length) throw new Error('Pixel data has no fragments');
  if (inst.frames === 1) {
    return dicomParser.readEncapsulatedPixelDataFromFragments(ds, el, 0, el.fragments.length) as Uint8Array;
  }
  if (el.basicOffsetTable?.length) {
    return dicomParser.readEncapsulatedImageFrame(ds, el, index) as Uint8Array;
  }
  if (el.fragments.length === inst.frames) {
    return dicomParser.readEncapsulatedPixelDataFromFragments(ds, el, index, 1) as Uint8Array;
  }
  const table = dicomParser.createJPEGBasicOffsetTable(ds, el);
  return dicomParser.readEncapsulatedImageFrame(ds, el, index, table) as Uint8Array;
}

function nativeFrame(inst: Instance, index: number): Uint8Array {
  const el = inst.ds.elements.x7fe00010;
  const bytes = inst.ds.byteArray as Uint8Array;
  const pixels = inst.rows * inst.cols * inst.samplesPerPixel;
  if (inst.bitsAllocated === 1) {
    const bitOffset = pixels * index;
    const out = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
      const bit = bitOffset + i;
      out[i] = (bytes[el.dataOffset + (bit >> 3)] >> (bit & 7)) & 1;
    }
    return out;
  }
  const size = (pixels * inst.bitsAllocated) / 8;
  const start = el.dataOffset + size * index;
  if (start + size > bytes.length) throw new Error('Pixel data is shorter than the image size');
  const out = copy(bytes.subarray(start, start + size));
  if (inst.transferSyntax === TS.explicitBE && inst.bitsAllocated > 8) {
    const width = inst.bitsAllocated / 8;
    for (let i = 0; i < out.length; i += width) out.subarray(i, i + width).reverse();
  }
  return out;
}

/** DICOM RLE (PS3.5 Annex G). Output is planar by sample, little-endian within a sample. */
export function decodeRLE(encoded: Uint8Array, rows: number, cols: number, samples: number, bitsAllocated: number): Uint8Array {
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const segments = view.getUint32(0, true);
  const bytesPerSample = bitsAllocated / 8;
  if (segments !== samples * bytesPerSample) throw new Error('RLE segment count does not match the image');
  const pixels = rows * cols;
  const out = new Uint8Array(pixels * samples * bytesPerSample);
  for (let s = 0; s < segments; s++) {
    const start = view.getUint32(4 + s * 4, true);
    const end = s + 1 < segments ? view.getUint32(8 + s * 4, true) : encoded.length;
    const sample = Math.floor(s / bytesPerSample);
    // Segments run most significant byte first; little-endian output puts it last.
    const byteIndex = bytesPerSample - 1 - (s % bytesPerSample);
    let o = sample * pixels * bytesPerSample + byteIndex;
    const stop = (sample + 1) * pixels * bytesPerSample;
    let i = start;
    while (i < end && o < stop) {
      const n = (encoded[i++] << 24) >> 24;
      if (n >= 0) {
        for (let k = 0; k <= n && i < end && o < stop; k++, o += bytesPerSample) out[o] = encoded[i++];
      } else if (n > -128) {
        const value = encoded[i++];
        for (let k = 0; k < 1 - n && o < stop; k++, o += bytesPerSample) out[o] = value;
      }
    }
  }
  return out;
}

function grayArray(bytes: Uint8Array, bitsAllocated: number, signed: boolean): GrayArray {
  const b = bytes.byteOffset % 4 === 0 ? bytes : copy(bytes);
  switch (bitsAllocated) {
    case 1:
    case 8:
      return signed ? new Int8Array(b.buffer, b.byteOffset, b.length) : b;
    case 16:
      return signed ? new Int16Array(b.buffer, b.byteOffset, b.length >> 1) : new Uint16Array(b.buffer, b.byteOffset, b.length >> 1);
    case 32:
      return signed ? new Int32Array(b.buffer, b.byteOffset, b.length >> 2) : new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
    default:
      throw new UnsupportedError(`${bitsAllocated}-bit pixels are not supported`);
  }
}

/** Masks unused high bits and sign-extends values whose BitsStored is below BitsAllocated. */
export function normalizeStored(data: GrayArray, bitsStored: number, signed: boolean): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  const fix = bitsStored < data.BYTES_PER_ELEMENT * 8;
  const shift = 32 - bitsStored;
  const mask = bitsStored >= 32 ? 0xffffffff : (1 << bitsStored) - 1;
  for (let i = 0; i < data.length; i++) {
    let v = data[i];
    if (fix) {
      v = signed ? ((v << shift) >> shift) : (v & mask) >>> 0;
      data[i] = v;
    }
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) min = max = 0;
  return { min, max };
}

function toRGB(bytes: Uint8Array, pixels: number, planar: boolean): Uint8Array {
  if (!planar) return bytes.length === pixels * 3 ? bytes : bytes.subarray(0, pixels * 3);
  const out = new Uint8Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    out[i * 3] = bytes[i];
    out[i * 3 + 1] = bytes[i + pixels];
    out[i * 3 + 2] = bytes[i + 2 * pixels];
  }
  return out;
}

function ybrToRgbClamped(bytes: Uint8Array, pixels: number, planar: boolean): Uint8Array {
  const out = new Uint8ClampedArray(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    const y = planar ? bytes[i] : bytes[i * 3];
    const cb = (planar ? bytes[i + pixels] : bytes[i * 3 + 1]) - 128;
    const cr = (planar ? bytes[i + 2 * pixels] : bytes[i * 3 + 2]) - 128;
    out[i * 3] = y + 1.402 * cr;
    out[i * 3 + 1] = y - 0.344136 * cb - 0.714136 * cr;
    out[i * 3 + 2] = y + 1.772 * cb;
  }
  return new Uint8Array(out.buffer);
}

function paletteToRGB(inst: Instance, data: GrayArray): Uint8Array {
  const { ds } = inst;
  const lut = (descTag: string, dataTag: string) => {
    const count = ds.uint16(descTag, 0) || 65536;
    const first = ds.uint16(descTag, 1) ?? 0;
    const bits = ds.uint16(descTag, 2) ?? 16;
    const el = ds.elements[dataTag];
    if (!el) throw new UnsupportedError('Palette color image without a palette');
    const raw = (ds.byteArray as Uint8Array).subarray(el.dataOffset, el.dataOffset + el.length);
    // 16-bit entries are scaled down to 8 bits; 8-bit tables may be stored packed or one per 16-bit word.
    const packed8 = bits === 8 && el.length === count;
    const values = packed8 ? copy(raw) : new Uint16Array(copy(raw).buffer, 0, raw.length >> 1);
    return { count, first, values, shift: bits === 8 ? 0 : 8, bits };
  };
  const r = lut('x00281101', 'x00281201');
  const g = lut('x00281102', 'x00281202');
  const b = lut('x00281103', 'x00281203');
  const out = new Uint8Array(data.length * 3);
  const pick = (l: typeof r, v: number) => {
    const i = Math.min(Math.max(v - l.first, 0), l.count - 1);
    const x = l.values[i] ?? 0;
    return l.bits === 8 ? x & 0xff : x >> l.shift;
  };
  for (let i = 0; i < data.length; i++) {
    out[i * 3] = pick(r, data[i]);
    out[i * 3 + 1] = pick(g, data[i]);
    out[i * 3 + 2] = pick(b, data[i]);
  }
  return out;
}

async function rawFrame(inst: Instance, index: number): Promise<{ bytes: Uint8Array; planar: boolean; rgbReady?: boolean; signed?: boolean }> {
  const ts = inst.transferSyntax;
  if (NATIVE.has(ts)) return { bytes: nativeFrame(inst, index), planar: inst.planarConfiguration === 1 };
  const encoded = encapsulatedFrame(inst, index);
  switch (ts) {
    case TS.rle:
      return { bytes: decodeRLE(encoded, inst.rows, inst.cols, inst.samplesPerPixel, inst.bitsAllocated), planar: true };
    case TS.jpegLossless:
    case TS.jpegLosslessSV1:
      return { bytes: await decodeJpegLossless(encoded, inst.bitsAllocated <= 8 ? 1 : 2), planar: false };
    case TS.jpegLS:
    case TS.jpegLSNearLossless: {
      const d = await decodeJpegLS(encoded);
      return { bytes: d.pixels, planar: false, rgbReady: inst.samplesPerPixel === 3 };
    }
    case TS.j2kLossless:
    case TS.j2k: {
      const d = await decodeJ2K(encoded);
      return { bytes: d.pixels, planar: false, rgbReady: inst.samplesPerPixel === 3, signed: d.isSigned };
    }
    case TS.jpegBaseline:
    case TS.jpegExtended: {
      if (inst.bitsStored > 8) throw new UnsupportedError('12-bit lossy JPEG is not supported yet');
      const { rgba } = await decodeJpegBaseline(encoded);
      const pixels = inst.rows * inst.cols;
      const channels = inst.samplesPerPixel === 3 ? 3 : 1;
      const out = new Uint8Array(pixels * channels);
      for (let i = 0; i < pixels; i++) for (let c = 0; c < channels; c++) out[i * channels + c] = rgba[i * 4 + c];
      return { bytes: out, planar: false, rgbReady: true };
    }
    default:
      throw new UnsupportedError(`Compression not supported: ${ts}`);
  }
}

/** Decodes one frame of an instance. */
export async function decodeFrame(inst: Instance, index = 0): Promise<Frame> {
  if (!inst.hasPixels) throw new UnsupportedError('This file has no image');
  if (!isSupportedSyntax(inst.transferSyntax)) throw new UnsupportedError(`Compression not supported: ${inst.transferSyntax}`);
  const { rows, cols } = inst;
  const pixels = rows * cols;
  const raw = await rawFrame(inst, index);
  const photometric = inst.photometric.toUpperCase();

  if (inst.samplesPerPixel === 3) {
    if (inst.bitsAllocated !== 8) throw new UnsupportedError('Only 8-bit color images are supported');
    const ybr = !raw.rgbReady && photometric.startsWith('YBR_FULL');
    const data = ybr ? ybrToRgbClamped(raw.bytes, pixels, raw.planar) : toRGB(raw.bytes, pixels, raw.planar);
    return { kind: 'rgb', rows, cols, data };
  }

  const signed = inst.pixelRepresentation === 1;
  const data = grayArray(raw.bytes, inst.bitsAllocated, signed).subarray(0, pixels) as GrayArray;
  const { min, max } = normalizeStored(data, Math.min(inst.bitsStored, inst.bitsAllocated), signed);
  if (photometric === 'PALETTE COLOR') return { kind: 'rgb', rows, cols, data: paletteToRGB(inst, data) };
  return { kind: 'gray', rows, cols, data, min, max };
}
