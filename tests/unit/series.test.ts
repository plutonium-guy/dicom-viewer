import { describe, expect, it } from 'vitest';
import { parseInstance, type Instance } from '../../src/dicom/parse';
import { formatDate, groupStudies, sortInstances } from '../../src/dicom/series';
import { sample } from './helpers';

const fake = (over: Partial<Instance>): Instance => ({
  name: 'f', instanceNumber: 0, hasPixels: true, frames: 1, studyUID: 's', seriesUID: 'a', seriesNumber: 1,
  sopInstanceUID: Math.random().toString(), ...over,
} as Instance);

describe('sortInstances', () => {
  it('orders an axial stack by position along the slice normal, not file order', () => {
    const o: Instance['orientation'] = [1, 0, 0, 0, 1, 0];
    const list = [10, 30, 20].map((z, i) => fake({ name: `f${i}`, position: [0, 0, z], orientation: o, instanceNumber: 3 - i }));
    expect(sortInstances(list).map((i) => i.position![2])).toEqual([30, 20, 10]);
  });

  it('falls back to InstanceNumber then natural file names', () => {
    const list = [fake({ name: 'IM10', instanceNumber: 0 }), fake({ name: 'IM9', instanceNumber: 0 }), fake({ name: 'a', instanceNumber: -1 })];
    expect(sortInstances(list).map((i) => i.name)).toEqual(['a', 'IM9', 'IM10']);
  });
});

describe('groupStudies', () => {
  it('groups by study and series, skips duplicates and non-image files', () => {
    const files = sample().map((f) => parseInstance(f.bytes, f.name));
    const studies = groupStudies([...files, files[0], fake({ hasPixels: false, studyUID: 'x' })]);
    expect(studies).toHaveLength(1);
    expect(studies[0].series).toHaveLength(1);
    expect(studies[0].series[0].slices).toHaveLength(4);
    expect(studies[0].patientName).toBe('PHANTOM HEAD');
  });

  it('expands multi-frame instances into one slice per frame', () => {
    const [study] = groupStudies([fake({ frames: 3 })]);
    expect(study.series[0].slices.map((s) => s.frame)).toEqual([0, 1, 2]);
  });
});

it('formats DICOM dates', () => {
  expect(formatDate('20240131')).toBe('2024-01-31');
  expect(formatDate('')).toBe('');
});
