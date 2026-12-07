import { surfaceNets, toOBJ, toSTL, type SurfaceOptions } from './surface';

export interface MeshRequest {
  data: Int16Array;
  dims: [number, number, number];
  affine: Float64Array;
  options: SurfaceOptions;
  format: 'stl' | 'obj';
}

export type MeshResponse =
  | { ok: true; file: ArrayBuffer; triangles: number; vertices: number }
  | { ok: false; error: string };

self.onmessage = (e: MessageEvent<MeshRequest>) => {
  try {
    const { data, dims, affine, options, format } = e.data;
    const mesh = surfaceNets({ data, dims, affine }, options);
    const triangles = mesh.indices.length / 3;
    if (!triangles) throw new Error('No surface at this threshold — try a lower value or a larger crop.');
    const file = format === 'stl' ? toSTL(mesh) : (new TextEncoder().encode(toOBJ(mesh)).buffer as ArrayBuffer);
    const res: MeshResponse = { ok: true, file, triangles, vertices: mesh.positions.length / 3 };
    (self as unknown as Worker).postMessage(res, [file]);
  } catch (err) {
    const res: MeshResponse = { ok: false, error: err instanceof Error ? err.message : String(err) };
    (self as unknown as Worker).postMessage(res);
  }
};
