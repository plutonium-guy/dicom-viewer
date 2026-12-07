import { describe, expect, it } from 'vitest';
import { LeakError, neighbourhoodMean, regionGrow, Segmentation } from '../../src/seg/segmentation';
import type { Volume } from '../../src/volume/volume';

/** 20³ grid: background 0, a ball of 100 (r 5) and a separate ball of 100 (r 3). */
function grid() {
  const n = 20;
  const data = new Int16Array(n * n * n);
  for (let k = 0; k < n; k++)
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        if ((i - 6) ** 2 + (j - 10) ** 2 + (k - 10) ** 2 <= 25) data[k * n * n + j * n + i] = 100;
        if ((i - 16) ** 2 + (j - 10) ** 2 + (k - 10) ** 2 <= 9) data[k * n * n + j * n + i] = 100;
      }
  return { data, dims: [n, n, n] as [number, number, number] };
}

describe('regionGrow', () => {
  it('fills only the connected component within range', () => {
    const { data, dims } = grid();
    const labels = new Uint8Array(data.length);
    const n = regionGrow(data, dims, labels, [6, 10, 10], 1, { lo: 50, hi: 150 });
    expect(n).toBeGreaterThan(450); // ≈ 4/3 π 5³ = 524
    expect(n).toBeLessThan(600);
    expect(labels[10 * 400 + 10 * 20 + 16]).toBe(0); // the other ball is untouched
  });

  it('does not overwrite existing labels and can stay in one plane', () => {
    const { data, dims } = grid();
    const labels = new Uint8Array(data.length);
    regionGrow(data, dims, labels, [16, 10, 10], 1, { lo: 50, hi: 150 });
    expect(regionGrow(data, dims, labels, [16, 10, 10], 2, { lo: 50, hi: 150 })).toBe(0);
    const n = regionGrow(data, dims, labels, [6, 10, 10], 3, { lo: 50, hi: 150, plane: { axis: 2, index: 10 } });
    expect(n).toBeGreaterThan(70); // ≈ π 5² = 79
    expect(n).toBeLessThan(90);
  });

  it('rolls back and reports a leak past the limit', () => {
    const { data, dims } = grid();
    const labels = new Uint8Array(data.length);
    expect(() => regionGrow(data, dims, labels, [0, 0, 0], 1, { lo: -10, hi: 10, maxVoxels: 1000 })).toThrow(LeakError);
    expect(labels.some((v) => v !== 0)).toBe(false);
  });

  it('seed value averages the neighbourhood', () => {
    const { data, dims } = grid();
    expect(neighbourhoodMean(data, dims, [6, 10, 10])).toBe(100);
    expect(neighbourhoodMean(data, dims, [0, 0, 0])).toBe(0);
  });
});

describe('Segmentation', () => {
  const volume = { data: new Int16Array(8), dims: [2, 2, 2], spacing: [2, 2, 2.5] } as unknown as Volume;

  it('creates coloured segments, counts mL and crops masks', () => {
    const s = new Segmentation(volume);
    const a = s.create('Region grow');
    s.labels[7] = a.id;
    s.labels[6] = a.id;
    s.recount(a.id);
    expect(a.voxels).toBe(2);
    expect(s.millilitres(a.id)).toBeCloseTo((2 * 10) / 1000);
    const m = s.maskOf(a.id)!;
    expect(m.crop).toEqual([[0, 1], [1, 1], [1, 1]]);
    expect(Array.from(m.data)).toEqual([100, 100]);
    expect(s.colorTable()[a.id * 4 + 3]).toBe(255);
    a.visible = false;
    expect(s.colorTable()[a.id * 4 + 3]).toBe(0);
    s.remove(a.id);
    expect(s.labels.every((v) => v === 0)).toBe(true);
    expect(s.segments).toHaveLength(0);
  });
});
