import { describe, expect, it } from 'vitest';
import { parseInstance } from '../../src/dicom/parse';
import { groupStudies, type Series } from '../../src/dicom/series';
import { extractPlane, fromVoxel, PlaneSource, planeName, toVoxel } from '../../src/volume/mpr';
import { toHalf, bakeTF } from '../../src/volume/render3d';
import { buildVolume, cropVolume, otsu, realValue, volumeProblem } from '../../src/volume/volume';
import { sample } from './helpers';

const seriesOf = (files = sample({ slices: 8 })): Series => groupStudies(files.map((f) => parseInstance(f.bytes, f.name)))[0].series[0];

describe('buildVolume', () => {
  it('stacks slices with exact HU, mm spacing and a head-first affine', async () => {
    const v = await buildVolume(seriesOf());
    expect(v.dims).toEqual([32, 32, 8]);
    expect(v.spacing[0]).toBeCloseTo(230 / 32);
    expect(v.spacing[2]).toBeCloseTo(4);
    expect(v.scale).toBe(1);
    expect(realValue(v, v.data[0])).toBe(-1000);
    // Slices are ordered head first, so k runs towards the feet (−z in patient space).
    expect(v.affine[10]).toBeCloseTo(-4);
    expect(v.unit).toBe(' HU');
    expect(v.surface).toBe(300);
    expect(v.warnings).toEqual([]);
  });

  it('downsamples in-plane when over the voxel budget', async () => {
    const v = await buildVolume(seriesOf(), { maxVoxels: 32 * 32 * 8 - 1 });
    expect(v.dims).toEqual([16, 16, 8]);
    expect(v.spacing[0]).toBeCloseTo((230 / 32) * 2);
    expect(v.warnings.join()).toMatch(/Downsampled 2×/);
  });

  it('crops with the affine moved to the box corner', async () => {
    const v = await buildVolume(seriesOf());
    const c = cropVolume(v, [[4, 7], [10, 11], [2, 2]]);
    expect(c.dims).toEqual([4, 2, 1]);
    expect(c.data[0]).toBe(v.data[2 * 32 * 32 + 10 * 32 + 4]);
    expect(c.affine[12]).toBeCloseTo(v.affine[12] + 4 * v.affine[0]);
    expect(c.affine[14]).toBeCloseTo(v.affine[14] + 2 * v.affine[10]);
  });
});

describe('volumeProblem', () => {
  it('explains why a series cannot be 3D', () => {
    expect(volumeProblem(null)).toMatch(/Open a series/);
    expect(volumeProblem(seriesOf(sample({ slices: 2 })))).toMatch(/at least 3/);
    expect(volumeProblem(seriesOf())).toBeNull();
  });

  it('rejects stacks with repeated positions', () => {
    const s = seriesOf();
    s.slices[1].inst.position = [...s.slices[0].inst.position!] as [number, number, number];
    expect(volumeProblem(s)).toMatch(/share one position/);
  });
});

describe('MPR planes', () => {
  it('names planes from the volume orientation and extracts matching voxels', async () => {
    const v = await buildVolume(seriesOf());
    expect([planeName(v, 'k'), planeName(v, 'j'), planeName(v, 'i')]).toEqual(['Axial', 'Coronal', 'Sagittal']);
    const coronal = extractPlane(v, 'j', 16);
    expect(coronal.length).toBe(32 * 8);
    expect(coronal[3 * 32 + 5]).toBe(v.data[3 * 1024 + 16 * 32 + 5]);
    const sagittal = extractPlane(v, 'i', 7);
    expect(sagittal[2 * 32 + 9]).toBe(v.data[2 * 1024 + 9 * 32 + 7]);
    const src = new PlaneSource(v, 'i');
    expect([src.cols, src.rows, src.count]).toEqual([32, 8, 32]);
    expect(src.info(0).spacing).toEqual([v.spacing[2], v.spacing[1]]);
  });

  it('maps points between planes through voxel space', () => {
    const voxel = toVoxel('j', 10, { x: 4.5, y: 2.5 });
    expect(voxel).toEqual([4.5, 10.5, 2.5]);
    expect(fromVoxel('i', voxel)).toEqual({ index: 4, point: { x: 10.5, y: 2.5 } });
    expect(fromVoxel('k', voxel)).toEqual({ index: 2, point: { x: 4.5, y: 10.5 } });
  });
});

describe('helpers', () => {
  it('otsu splits a bimodal histogram between the modes', () => {
    const data = new Int16Array(2000).map((_, i) => (i % 2 ? 1000 : 0));
    const t = otsu(data, 0, 1000);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThan(1000);
  });

  it('converts to half floats exactly for integers in range', () => {
    expect(toHalf(0)).toBe(0);
    expect(toHalf(1)).toBe(0x3c00);
    expect(toHalf(-2)).toBe(0xc000);
    expect(toHalf(1024)).toBe(0x6400);
    expect(toHalf(1e6)).toBe(0x7c00);
  });

  it('bakes a transfer function by linear interpolation', () => {
    const lut = bakeTF([[0, 0, 0, 0, 0], [100, 1, 1, 1, 1]], 0, 100);
    expect(lut[0]).toBe(0);
    expect(lut[255 * 4 + 3]).toBe(255);
    expect(lut[128 * 4]).toBeGreaterThan(120);
  });
});
