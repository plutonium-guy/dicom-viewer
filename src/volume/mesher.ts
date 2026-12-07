import type { MeshRequest, MeshResponse } from './mesh.worker';

let worker: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** Builds a mesh file in a background worker (one job at a time). The request's data is transferred. */
export function buildMesh(request: MeshRequest): Promise<Extract<MeshResponse, { ok: true }>> {
  const job = queue.then(
    () =>
      new Promise<Extract<MeshResponse, { ok: true }>>((resolve, reject) => {
        worker ??= new Worker(new URL('./mesh.worker.ts', import.meta.url), { type: 'module' });
        const w = worker;
        w.onmessage = (e: MessageEvent<MeshResponse>) => (e.data.ok ? resolve(e.data) : reject(new Error(e.data.error)));
        w.onerror = (e) => {
          worker?.terminate();
          worker = null;
          reject(new Error(e.message || 'Mesh worker failed'));
        };
        w.postMessage(request, [request.data.buffer]);
      }),
  );
  queue = job.catch(() => {});
  return job;
}
