import { describe, expect, it } from 'vitest';
import { largestComponent, signedVolume, surfaceNets, toOBJ, toSTL, type Grid, type Mesh } from '../../src/volume/surface';

/** n³ grid with value 100 inside spheres, 0 outside. */
function spheres(n: number, list: { c: [number, number, number]; r: number }[]): Int16Array {
  const data = new Int16Array(n * n * n);
  for (let z = 0; z < n; z++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (list.some(({ c, r }) => (x - c[0]) ** 2 + (y - c[1]) ** 2 + (z - c[2]) ** 2 <= r * r)) data[z * n * n + y * n + x] = 100;
  return data;
}
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Every undirected edge shared by exactly two triangles, in opposite directions. */
function isClosedManifold(mesh: Mesh): boolean {
  const edges = new Map<string, number>();
  const t = mesh.indices;
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = t[i + k], b = t[i + ((k + 1) % 3)];
      edges.set(`${a},${b}`, (edges.get(`${a},${b}`) ?? 0) + 1);
    }
  }
  for (const [key, count] of edges) {
    const [a, b] = key.split(',');
    if (count !== 1 || edges.get(`${b},${a}`) !== 1) return false;
  }
  return true;
}

describe('surfaceNets', () => {
  const n = 24;
  const grid: Grid = { data: spheres(n, [{ c: [12, 12, 12], r: 8 }]), dims: [n, n, n], affine: identity };

  it('makes a closed, outward-facing sphere of about the right volume', () => {
    const mesh = surfaceNets(grid, { iso: 50 });
    expect(mesh.indices.length).toBeGreaterThan(300);
    expect(isClosedManifold(mesh)).toBe(true);
    const v = signedVolume(mesh);
    const exact = (4 / 3) * Math.PI * 8 ** 3;
    expect(v).toBeGreaterThan(exact * 0.85);
    expect(v).toBeLessThan(exact * 1.15);
  });

  it('closes surfaces cut by the crop box', () => {
    const mesh = surfaceNets(grid, { iso: 50, crop: [[0, 12], [0, n - 1], [0, n - 1]] });
    expect(isClosedManifold(mesh)).toBe(true);
    const half = (2 / 3) * Math.PI * 8 ** 3;
    expect(signedVolume(mesh)).toBeGreaterThan(half * 0.8);
    expect(signedVolume(mesh)).toBeLessThan(half * 1.25);
  });

  it('scales to mm and keeps normals outward under a mirroring affine', () => {
    const mirror = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -3, 0, 0, 0, 0, 1];
    const mesh = surfaceNets({ ...grid, affine: mirror }, { iso: 50 });
    const exact = (4 / 3) * Math.PI * 8 ** 3 * 12;
    expect(signedVolume(mesh)).toBeGreaterThan(exact * 0.85);
  });

  it('samples coarser with step, and smoothing keeps the volume', () => {
    const full = surfaceNets(grid, { iso: 50 });
    const coarse = surfaceNets(grid, { iso: 50, step: 2 });
    expect(coarse.indices.length).toBeLessThan(full.indices.length / 2);
    const smooth = surfaceNets(grid, { iso: 50, smooth: 10 });
    expect(signedVolume(smooth) / signedVolume(full)).toBeGreaterThan(0.9);
  });

  it('keepLargest drops smaller pieces', () => {
    const two: Grid = { data: spheres(n, [{ c: [8, 12, 12], r: 6 }, { c: [20, 12, 12], r: 2 }]), dims: [n, n, n], affine: identity };
    const all = surfaceNets(two, { iso: 50 });
    const big = largestComponent(all);
    expect(big.indices.length).toBeLessThan(all.indices.length);
    expect(isClosedManifold(big)).toBe(true);
  });
});

describe('writers', () => {
  const mesh: Mesh = { positions: Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: Uint32Array.from([0, 1, 2]) };

  it('writes binary STL with the triangle count and unit normal', () => {
    const buf = toSTL(mesh);
    const view = new DataView(buf);
    expect(buf.byteLength).toBe(84 + 50);
    expect(view.getUint32(80, true)).toBe(1);
    expect(view.getFloat32(92, true)).toBeCloseTo(1); // normal z
  });

  it('writes 1-based OBJ faces', () => {
    expect(toOBJ(mesh)).toContain('f 1 2 3');
  });
});
