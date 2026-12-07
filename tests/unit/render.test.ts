import { describe, expect, it } from 'vitest';
import type { Frame } from '../../src/dicom/pixels';
import { defaultWindow, paint, voi } from '../../src/view/render';

const gray = (values: number[]): Frame => ({
  kind: 'gray', rows: 1, cols: values.length, data: Int16Array.from(values),
  min: Math.min(...values), max: Math.max(...values),
});
const lum = (out: Uint8ClampedArray) => Array.from({ length: out.length / 4 }, (_, i) => out[i * 4]);

describe('voi', () => {
  it('follows the DICOM linear window', () => {
    const w = { center: 40, width: 400 };
    expect(voi(-160.5, w)).toBe(0);
    expect(voi(-200, w)).toBe(0);
    expect(voi(240, w)).toBe(255);
    expect(voi(40, w)).toBe(128);
  });
});

describe('paint', () => {
  const m = { slope: 1, intercept: -1024, inverted: false };

  it('applies rescale then window', () => {
    const out = new Uint8ClampedArray(3 * 4);
    paint(gray([24, 1064, 2000]), m, { center: 40, width: 400 }, false, out); // -1000, 40, 976 HU
    expect(lum(out)).toEqual([0, 128, 255]);
    expect(out[3]).toBe(255);
  });

  it('inverts for MONOCHROME1 and toggles back when the user inverts too', () => {
    const out = new Uint8ClampedArray(2 * 4);
    paint(gray([24, 2000]), { ...m, inverted: true }, { center: 40, width: 400 }, false, out);
    expect(lum(out)).toEqual([255, 0]);
    paint(gray([24, 2000]), { ...m, inverted: true }, { center: 40, width: 400 }, true, out);
    expect(lum(out)).toEqual([0, 255]);
  });

  it('paints RGB frames channel by channel', () => {
    const out = new Uint8ClampedArray(4);
    paint({ kind: 'rgb', rows: 1, cols: 1, data: Uint8Array.from([255, 0, 128]) }, m, { center: 128, width: 256 }, false, out);
    expect(Array.from(out)).toEqual([255, 0, 128, 255]);
  });
});

describe('defaultWindow', () => {
  it('prefers the file window, else covers the frame range in rescaled units', () => {
    const m = { slope: 1, intercept: -1024, inverted: false };
    expect(defaultWindow(gray([0, 100]), m, { center: 1, width: 2 })).toEqual({ center: 1, width: 2 });
    expect(defaultWindow(gray([24, 2024]), m)).toEqual({ center: 0, width: 2000 });
  });
});
