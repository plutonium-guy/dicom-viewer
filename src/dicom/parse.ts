import dicomParser, { type DataSet } from 'dicom-parser';
import { inflateSync } from 'fflate';

/** One DICOM file (an image may hold several frames). */
export interface Instance {
  name: string;
  /** The file exactly as loaded (pixel decoding reads ds.byteArray, which may be inflated). */
  bytes: Uint8Array;
  ds: DataSet;
  transferSyntax: string;
  sopClassUID: string;
  sopInstanceUID: string;
  studyUID: string;
  seriesUID: string;
  patientName: string;
  patientID: string;
  studyDate: string;
  studyDescription: string;
  seriesDescription: string;
  seriesNumber: number;
  modality: string;
  instanceNumber: number;
  rows: number;
  cols: number;
  frames: number;
  bitsAllocated: number;
  bitsStored: number;
  pixelRepresentation: number;
  samplesPerPixel: number;
  planarConfiguration: number;
  photometric: string;
  slope: number;
  intercept: number;
  windowCenter?: number;
  windowWidth?: number;
  /** [row spacing, column spacing] in mm. */
  pixelSpacing?: [number, number];
  position?: [number, number, number];
  orientation?: [number, number, number, number, number, number];
  sliceThickness?: number;
  burnedInAnnotation: boolean;
  hasPixels: boolean;
}

export const TS = {
  implicitLE: '1.2.840.10008.1.2',
  explicitLE: '1.2.840.10008.1.2.1',
  deflatedLE: '1.2.840.10008.1.2.1.99',
  explicitBE: '1.2.840.10008.1.2.2',
  rle: '1.2.840.10008.1.2.5',
  jpegBaseline: '1.2.840.10008.1.2.4.50',
  jpegExtended: '1.2.840.10008.1.2.4.51',
  jpegLossless: '1.2.840.10008.1.2.4.57',
  jpegLosslessSV1: '1.2.840.10008.1.2.4.70',
  jpegLS: '1.2.840.10008.1.2.4.80',
  jpegLSNearLossless: '1.2.840.10008.1.2.4.81',
  j2kLossless: '1.2.840.10008.1.2.4.90',
  j2k: '1.2.840.10008.1.2.4.91',
} as const;

export class NotDicomError extends Error {}

const num = (s: string | undefined, fallback?: number) => {
  const n = s === undefined || s.trim() === '' ? NaN : Number(s);
  return Number.isFinite(n) ? n : fallback;
};

function multi(ds: DataSet, tag: string): number[] | undefined {
  const raw = ds.string(tag);
  if (!raw) return undefined;
  const values = raw.split('\\').map(Number);
  return values.every(Number.isFinite) ? values : undefined;
}

function parse(bytes: Uint8Array): DataSet {
  const inflater = (arr: Uint8Array, position: number) => {
    const inflated = inflateSync(arr.subarray(position));
    const out = new Uint8Array(position + inflated.length);
    out.set(arr.subarray(0, position));
    out.set(inflated, position);
    return out;
  };
  try {
    return dicomParser.parseDicom(bytes, { inflater } as never);
  } catch (err) {
    // Files without the 128-byte preamble + "DICM" (old ACR-NEMA style): try raw implicit VR.
    const message = String((err as Error)?.message ?? err);
    if (!/DICM/.test(message)) throw new NotDicomError(message);
    try {
      const ds = dicomParser.parseDicom(bytes, { TransferSyntaxUID: TS.implicitLE });
      if (!ds.elements.x00080016 && !ds.elements.x7fe00010 && !ds.elements.x00280010) throw new Error('no DICOM tags');
      return ds;
    } catch (e) {
      throw new NotDicomError(String((e as Error)?.message ?? e));
    }
  }
}

/** Parse one file. Throws NotDicomError for anything that is not DICOM. */
export function parseInstance(bytes: Uint8Array, name: string): Instance {
  const ds = parse(bytes);
  const s = (tag: string) => ds.string(tag)?.trim() ?? '';
  const spacing = multi(ds, 'x00280030') ?? multi(ds, 'x00181164');
  const position = multi(ds, 'x00200032');
  const orientation = multi(ds, 'x00200037');
  const wc = multi(ds, 'x00281050');
  const ww = multi(ds, 'x00281051');
  const pixel = ds.elements.x7fe00010;
  const rows = ds.uint16('x00280010') ?? 0;
  const cols = ds.uint16('x00280011') ?? 0;
  return {
    name,
    bytes,
    ds,
    transferSyntax: s('x00020010') || TS.implicitLE,
    sopClassUID: s('x00080016'),
    sopInstanceUID: s('x00080018') || name,
    studyUID: s('x0020000d') || 'unknown-study',
    seriesUID: s('x0020000e') || 'unknown-series',
    patientName: (s('x00100010') || '').replace(/\^+/g, ' ').trim(),
    patientID: s('x00100020'),
    studyDate: s('x00080020'),
    studyDescription: s('x00081030'),
    seriesDescription: s('x0008103e'),
    seriesNumber: num(s('x00200011'), 0)!,
    modality: s('x00080060') || 'OT',
    instanceNumber: num(s('x00200013'), 0)!,
    rows,
    cols,
    frames: Math.max(1, num(s('x00280008'), 1)!),
    bitsAllocated: ds.uint16('x00280100') ?? 16,
    bitsStored: ds.uint16('x00280101') ?? ds.uint16('x00280100') ?? 16,
    pixelRepresentation: ds.uint16('x00280103') ?? 0,
    samplesPerPixel: ds.uint16('x00280002') ?? 1,
    planarConfiguration: ds.uint16('x00280006') ?? 0,
    photometric: s('x00280004') || 'MONOCHROME2',
    slope: num(s('x00281053'), 1)!,
    intercept: num(s('x00281052'), 0)!,
    windowCenter: wc?.[0],
    windowWidth: ww?.[0] && ww[0] > 0 ? ww[0] : undefined,
    pixelSpacing: spacing && spacing.length >= 2 && spacing[0] > 0 && spacing[1] > 0 ? [spacing[0], spacing[1]] : undefined,
    position: position?.length === 3 ? (position as [number, number, number]) : undefined,
    orientation: orientation?.length === 6 ? (orientation as Instance['orientation']) : undefined,
    sliceThickness: num(s('x00180050')),
    burnedInAnnotation: s('x00280301').toUpperCase() === 'YES',
    hasPixels: !!pixel && rows > 0 && cols > 0,
  };
}

/** Human-readable name of a transfer syntax. */
export function transferSyntaxName(uid: string): string {
  const names: Record<string, string> = {
    [TS.implicitLE]: 'Implicit VR Little Endian',
    [TS.explicitLE]: 'Explicit VR Little Endian',
    [TS.deflatedLE]: 'Deflated Explicit VR Little Endian',
    [TS.explicitBE]: 'Explicit VR Big Endian',
    [TS.rle]: 'RLE Lossless',
    [TS.jpegBaseline]: 'JPEG Baseline',
    [TS.jpegExtended]: 'JPEG Extended',
    [TS.jpegLossless]: 'JPEG Lossless',
    [TS.jpegLosslessSV1]: 'JPEG Lossless SV1',
    [TS.jpegLS]: 'JPEG-LS Lossless',
    [TS.jpegLSNearLossless]: 'JPEG-LS Near-lossless',
    [TS.j2kLossless]: 'JPEG 2000 Lossless',
    [TS.j2k]: 'JPEG 2000',
  };
  return names[uid] ?? uid;
}
