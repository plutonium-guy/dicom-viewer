import type { Box } from './medsam-core';
import type { MedSamRequest, MedSamResponse } from './medsam.worker';

export type Backend = 'webgpu' | 'wasm';

/** Approximate download size of the two ONNX files, for the UI. */
export const MODEL_MB = 48;

/** Main-thread handle on the LiteMedSAM worker. */
export class MedSamClient {
  state: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  backend: Backend | null = null;
  adapter: string | undefined;
  cached = false;
  error = '';
  private worker: Worker | null = null;
  private loading: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: Extract<MedSamResponse, { type: 'result' }>) => void; reject: (e: Error) => void }>();

  /** Loads the models (once). `preferGpu: false` forces WebAssembly. */
  load(onProgress?: (loaded: number, total: number) => void, preferGpu = true): Promise<void> {
    if (this.loading) return this.loading;
    this.state = 'loading';
    this.worker = new Worker(new URL('./medsam.worker.ts', import.meta.url), { type: 'module' });
    const base = new URL('models/litemedsam/', document.baseURI);
    this.loading = new Promise<void>((resolve, reject) => {
      this.worker!.onmessage = (e: MessageEvent<MedSamResponse>) => {
        const m = e.data;
        if (m.type === 'progress') onProgress?.(m.loaded, m.total);
        else if (m.type === 'ready') {
          this.state = 'ready';
          this.backend = m.backend;
          this.adapter = m.adapter;
          this.cached = m.cached;
          resolve();
        } else if (m.type === 'result') {
          this.pending.get(m.id)?.resolve(m);
          this.pending.delete(m.id);
        } else if (m.type === 'error') {
          if (m.id !== undefined) {
            this.pending.get(m.id)?.reject(new Error(m.message));
            this.pending.delete(m.id);
          } else {
            this.fail(m.message);
            reject(new Error(m.message));
          }
        }
      };
      this.worker!.onerror = (e) => {
        this.fail(e.message || 'The segmentation worker failed to start');
        reject(new Error(this.error));
      };
    });
    const req: MedSamRequest = {
      type: 'load',
      encoder: new URL('encoder.onnx', base).href,
      decoder: new URL('decoder.onnx', base).href,
      preferGpu,
    };
    this.worker.postMessage(req);
    return this.loading;
  }

  private fail(message: string) {
    this.state = 'error';
    this.error = message;
    this.loading = null;
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear();
  }

  /** Segments one 8-bit image with a box prompt (image pixels). The image buffer is transferred. */
  segment(img: Uint8Array, cols: number, rows: number, box: Box, spacing?: [number, number]) {
    if (!this.worker || this.state !== 'ready') return Promise.reject(new Error('Model not loaded'));
    const id = this.nextId++;
    return new Promise<Extract<MedSamResponse, { type: 'result' }>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const req: MedSamRequest = { type: 'segment', id, img, cols, rows, box, spacing };
      this.worker!.postMessage(req, [img.buffer]);
    });
  }
}
