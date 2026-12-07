import { beforeAll, describe, expect, it } from 'vitest';
import { NotDicomError, parseInstance, TS } from '../../src/dicom/parse';
import { decodeFrame, decodeRLE, normalizeStored } from '../../src/dicom/pixels';
import { encode, encodeRLE, sample, useDiskWasm, withCompressedPixels } from './helpers';

beforeAll(useDiskWasm);

const nativePixels = async (bytes: Uint8Array) => {
  const frame = await decodeFrame(parseInstance(bytes, 'x.dcm'));
  if (frame.kind !== 'gray') throw new Error('expected gray');
  return frame;
};

describe('parseInstance', () => {
  it('reads the header of the sample series', () => {
    const inst = parseInstance(sample()[0].bytes, 'IM0001.dcm');
    expect(inst).toMatchObject({
      modality: 'CT', rows: 32, cols: 32, bitsAllocated: 16, bitsStored: 12, intercept: -1024, slope: 1,
      patientName: 'PHANTOM HEAD', windowCenter: 40, windowWidth: 80, transferSyntax: TS.explicitLE, hasPixels: true,
    });
    expect(inst.pixelSpacing?.[0]).toBeCloseTo(230 / 32);
    expect(inst.position).toHaveLength(3);
  });

  it('rejects files that are not DICOM', () => {
    expect(() => parseInstance(new TextEncoder().encode('hello world, definitely not dicom'.repeat(10)), 'a.txt')).toThrow(NotDicomError);
  });
});

describe('decodeFrame', () => {
  it('decodes native 16-bit pixels with BitsStored masking', async () => {
    const frame = await nativePixels(sample()[2].bytes);
    expect(frame.data).toBeInstanceOf(Uint16Array);
    expect(frame.data.length).toBe(32 * 32);
    expect(frame.min).toBeGreaterThanOrEqual(0);
    expect(frame.max).toBeLessThan(4096);
    // The corner is air: stored 24 → -1000 HU.
    expect(frame.data[0]).toBe(24);
  });

  it('round-trips RLE, JPEG-LS and JPEG 2000 to identical pixels', async () => {
    const bytes = sample()[2].bytes;
    const native = await nativePixels(bytes);
    const px = Uint16Array.from(native.data as Uint16Array);
    const cases: [string, Uint8Array][] = [
      [TS.rle, encodeRLE(px)],
      [TS.jpegLS, await encode('jpegls', px, 32, 32)],
      [TS.j2kLossless, await encode('j2k', px, 32, 32)],
    ];
    for (const [ts, frame] of cases) {
      const compressed = withCompressedPixels(bytes, ts, frame);
      const inst = parseInstance(compressed, 'c.dcm');
      expect(inst.transferSyntax).toBe(ts);
      const decoded = await nativePixels(compressed);
      expect(Array.from(decoded.data), ts).toEqual(Array.from(px));
    }
  });
});

describe('decodeRLE', () => {
  it('expands replicate runs', () => {
    // 1 segment, header then: replicate 0x05 four times (-3), literal [1,2] (1)
    const header = new Uint8Array(64);
    new DataView(header.buffer).setUint32(0, 1, true);
    new DataView(header.buffer).setUint32(4, 64, true);
    const data = new Uint8Array([...header, 0xfd, 5, 1, 1, 2]);
    expect(Array.from(decodeRLE(data, 2, 3, 1, 8))).toEqual([5, 5, 5, 5, 1, 2]);
  });
});

describe('normalizeStored', () => {
  it('sign-extends 12-bit signed values stored in 16 bits', () => {
    const data = new Int16Array([0x0fce, 0x0032, 0x7fce]);
    const { min, max } = normalizeStored(data, 12, true);
    expect(Array.from(data)).toEqual([-50, 50, -50]);
    expect([min, max]).toEqual([-50, 50]);
  });

  it('masks overlay bits above BitsStored for unsigned data', () => {
    const data = new Uint16Array([0xf123, 0x0fff]);
    normalizeStored(data, 12, false);
    expect(Array.from(data)).toEqual([0x123, 0xfff]);
  });
});
