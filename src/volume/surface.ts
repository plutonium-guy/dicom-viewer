/**
 * Iso-surface extraction with naive Surface Nets: one vertex per boundary cell (the mean of its
 * edge crossings) and one quad per crossing voxel edge. Outside the cropped grid counts as
 * "outside", so the surface is always closed — what a 3D printer or slicer needs.
 */

export interface Grid {
  data: Int16Array;
  dims: [number, number, number];
  /** Voxel → output space (mm), column-major 4×4. */
  affine: ArrayLike<number>;
}

export interface SurfaceOptions {
  /** Stored-value threshold: voxels >= iso are inside. */
  iso: number;
  /** Inclusive voxel ranges to keep, per axis. */
  crop?: [[number, number], [number, number], [number, number]];
  /** Sample every n-th voxel (1 = full resolution). */
  step?: number;
  keepLargest?: boolean;
  smooth?: number;
}

export interface Mesh {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Builds the surface mesh. Vertices are in the grid's output space (mm). */
export function surfaceNets(grid: Grid, opts: SurfaceOptions): Mesh {
  const { data, dims, affine } = grid;
  const [nx, ny] = dims;
  const s = Math.max(1, Math.floor(opts.step ?? 1));
  const crop = opts.crop ?? [[0, dims[0] - 1], [0, dims[1] - 1], [0, dims[2] - 1]];
  const [x0, y0, z0] = [crop[0][0], crop[1][0], crop[2][0]];
  // Sub-grid size (sampled voxels).
  const gx = Math.floor((crop[0][1] - x0) / s) + 1;
  const gy = Math.floor((crop[1][1] - y0) / s) + 1;
  const gz = Math.floor((crop[2][1] - z0) / s) + 1;
  const iso = opts.iso;

  const value = (x: number, y: number, z: number) => {
    if (x < 0 || y < 0 || z < 0 || x >= gx || y >= gy || z >= gz) return -Infinity;
    return data[(z0 + z * s) * nx * ny + (y0 + y * s) * nx + (x0 + x * s)];
  };

  const positions: number[] = [];
  const indices: number[] = [];
  // Cell (cx, cy, cz) spans sampled voxels cx..cx+1 etc., for cx in [-1, gx-1].
  const cw = gx + 1;
  const ch = gy + 1;
  let prev = new Int32Array(cw * ch).fill(-1);
  let cur = new Int32Array(cw * ch).fill(-1);
  const cellIndex = (cx: number, cy: number) => (cy + 1) * cw + (cx + 1);
  const corner = new Float64Array(8);
  // The 12 cube edges as corner pairs; corner bit 0 = +x, bit 1 = +y, bit 2 = +z.
  const EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

  const emit = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) indices.push(a, c, b, a, d, c);
    else indices.push(a, b, c, a, c, d);
  };

  for (let cz = -1; cz < gz; cz++) {
    cur.fill(-1);
    for (let cy = -1; cy < gy; cy++) {
      for (let cx = -1; cx < gx; cx++) {
        let mask = 0;
        for (let n = 0; n < 8; n++) {
          const v = value(cx + (n & 1), cy + ((n >> 1) & 1), cz + ((n >> 2) & 1));
          corner[n] = v;
          if (v >= iso) mask |= 1 << n;
        }
        if (mask === 0 || mask === 255) continue;
        let px = 0, py = 0, pz = 0, count = 0;
        for (let e = 0; e < 24; e += 2) {
          const a = EDGES[e], b = EDGES[e + 1];
          const ia = (mask >> a) & 1, ib = (mask >> b) & 1;
          if (ia === ib) continue;
          const va = corner[a], vb = corner[b];
          // Crossing point along the edge; padded (-∞) corners put it at the inside corner's half-step.
          const t = Number.isFinite(va) && Number.isFinite(vb) ? (iso - va) / (vb - va) : 0.5;
          px += (a & 1) + (((b & 1) - (a & 1)) * t);
          py += ((a >> 1) & 1) + ((((b >> 1) & 1) - ((a >> 1) & 1)) * t);
          pz += ((a >> 2) & 1) + ((((b >> 2) & 1) - ((a >> 2) & 1)) * t);
          count++;
        }
        cur[cellIndex(cx, cy)] = positions.length / 3;
        // Sub-grid → source voxel coordinates.
        positions.push(x0 + (cx + px / count) * s, y0 + (cy + py / count) * s, z0 + (cz + pz / count) * s);
      }
    }

    // z-edges between sampled voxel planes cz and cz+1 use only this cell layer.
    for (let y = 0; y < gy; y++) {
      for (let x = 0; x < gx; x++) {
        const a = value(x, y, cz) >= iso;
        const b = value(x, y, cz + 1) >= iso;
        if (a === b) continue;
        emit(cur[cellIndex(x - 1, y - 1)], cur[cellIndex(x, y - 1)], cur[cellIndex(x, y)], cur[cellIndex(x - 1, y)], !a);
      }
    }
    // x- and y-edges on voxel plane z = cz use this layer and the previous one.
    const z = cz;
    if (z >= 0) {
      for (let y = 0; y < gy; y++) {
        for (let x = -1; x < gx; x++) {
          const a = value(x, y, z) >= iso;
          const b = value(x + 1, y, z) >= iso;
          if (a === b) continue;
          emit(prev[cellIndex(x, y - 1)], prev[cellIndex(x, y)], cur[cellIndex(x, y)], cur[cellIndex(x, y - 1)], !a);
        }
      }
      for (let y = -1; y < gy; y++) {
        for (let x = 0; x < gx; x++) {
          const a = value(x, y, z) >= iso;
          const b = value(x, y + 1, z) >= iso;
          if (a === b) continue;
          emit(prev[cellIndex(x - 1, y)], cur[cellIndex(x - 1, y)], cur[cellIndex(x, y)], prev[cellIndex(x, y)], !a);
        }
      }
    }
    [prev, cur] = [cur, prev];
  }

  let mesh: Mesh = { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
  if (opts.keepLargest) mesh = largestComponent(mesh);
  if (opts.smooth) taubin(mesh, opts.smooth);
  transform(mesh, affine);
  return mesh;
}

/** Applies the affine; mirrors (negative determinant) flip triangle winding to keep normals outward. */
function transform(mesh: Mesh, m: ArrayLike<number>) {
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i], y = p[i + 1], z = p[i + 2];
    p[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    p[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    p[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) {
    const t = mesh.indices;
    for (let i = 0; i < t.length; i += 3) [t[i + 1], t[i + 2]] = [t[i + 2], t[i + 1]];
  }
}

/** Keeps only the connected piece with the most triangles (drops the scanner table, noise). */
export function largestComponent(mesh: Mesh): Mesh {
  const n = mesh.positions.length / 3;
  const parent = new Int32Array(n).map((_, i) => i);
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]];
    return a;
  };
  const t = mesh.indices;
  for (let i = 0; i < t.length; i += 3) {
    const a = find(t[i]);
    parent[find(t[i + 1])] = a;
    parent[find(t[i + 2])] = a;
  }
  const size = new Map<number, number>();
  for (let i = 0; i < t.length; i += 3) {
    const r = find(t[i]);
    size.set(r, (size.get(r) ?? 0) + 1);
  }
  let best = -1, bestSize = 0;
  for (const [r, c] of size) if (c > bestSize) [best, bestSize] = [r, c];
  const remap = new Int32Array(n).fill(-1);
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < t.length; i += 3) {
    if (find(t[i]) !== best) continue;
    for (let k = 0; k < 3; k++) {
      const v = t[i + k];
      if (remap[v] < 0) {
        remap[v] = positions.length / 3;
        positions.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
      }
      indices.push(remap[v]);
    }
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}

/** Taubin λ|μ smoothing: removes the voxel staircase without shrinking the shape. */
export function taubin(mesh: Mesh, iterations: number, lambda = 0.5, mu = -0.53) {
  const n = mesh.positions.length / 3;
  const t = mesh.indices;
  // Vertex adjacency as CSR from triangle edges (duplicates are harmless for averaging).
  const deg = new Uint32Array(n + 1);
  for (let i = 0; i < t.length; i += 3) for (let k = 0; k < 3; k++) deg[t[i + k] + 1] += 2;
  for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
  const adj = new Uint32Array(deg[n]);
  const fill = deg.slice(0, n);
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = t[i + k];
      adj[fill[a]++] = t[i + ((k + 1) % 3)];
      adj[fill[a]++] = t[i + ((k + 2) % 3)];
    }
  }
  const p = mesh.positions;
  const tmp = new Float32Array(p.length);
  const pass = (f: number) => {
    for (let v = 0; v < n; v++) {
      const start = deg[v], end = deg[v + 1];
      if (start === end) {
        tmp.set(p.subarray(v * 3, v * 3 + 3), v * 3);
        continue;
      }
      let x = 0, y = 0, z = 0;
      for (let e = start; e < end; e++) {
        const u = adj[e] * 3;
        x += p[u];
        y += p[u + 1];
        z += p[u + 2];
      }
      const c = end - start;
      tmp[v * 3] = p[v * 3] + f * (x / c - p[v * 3]);
      tmp[v * 3 + 1] = p[v * 3 + 1] + f * (y / c - p[v * 3 + 1]);
      tmp[v * 3 + 2] = p[v * 3 + 2] + f * (z / c - p[v * 3 + 2]);
    }
    p.set(tmp);
  };
  for (let i = 0; i < iterations; i++) {
    pass(lambda);
    pass(mu);
  }
}

/** Signed volume (mm³); positive when triangles face outward. */
export function signedVolume(mesh: Mesh): number {
  const p = mesh.positions;
  const t = mesh.indices;
  let v = 0;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}

export function toSTL(mesh: Mesh, name = 'dicom-viewer surface'): ArrayBuffer {
  const p = mesh.positions;
  const t = mesh.indices;
  const tris = t.length / 3;
  const buf = new ArrayBuffer(84 + tris * 50);
  const view = new DataView(buf);
  new Uint8Array(buf, 0, 80).set(new TextEncoder().encode(name.slice(0, 79)));
  view.setUint32(80, tris, true);
  let o = 84;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (const v of [nx, ny, nz, p[a], p[a + 1], p[a + 2], p[b], p[b + 1], p[b + 2], p[c], p[c + 1], p[c + 2]]) {
      view.setFloat32(o, v, true);
      o += 4;
    }
    o += 2;
  }
  return buf;
}

export function toOBJ(mesh: Mesh): string {
  const p = mesh.positions;
  const t = mesh.indices;
  const lines: string[] = ['# DICOM Viewer surface (mm)'];
  for (let i = 0; i < p.length; i += 3) lines.push(`v ${p[i].toFixed(3)} ${p[i + 1].toFixed(3)} ${p[i + 2].toFixed(3)}`);
  for (let i = 0; i < t.length; i += 3) lines.push(`f ${t[i] + 1} ${t[i + 1] + 1} ${t[i + 2] + 1}`);
  return `${lines.join('\n')}\n`;
}
