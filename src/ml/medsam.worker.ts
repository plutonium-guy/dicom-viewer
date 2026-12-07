/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/webgpu';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { MedSAM, SIZE, type Box } from './medsam-core';

export type MedSamRequest =
  | { type: 'load'; encoder: string; decoder: string; preferGpu: boolean }
  | { type: 'segment'; id: number; img: Uint8Array; cols: number; rows: number; spacing?: [number, number]; box: Box };

export type MedSamResponse =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'ready'; backend: 'webgpu' | 'wasm'; cached: boolean; adapter?: string }
  | { type: 'result'; id: number; mask: Uint8Array; next: Box | null; iou: number; ms: number }
  | { type: 'error'; id?: number; message: string };

const CACHE = 'dicom-viewer-models-v1';
const post = (m: MedSamResponse, transfer: Transferable[] = []) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m, transfer);

ort.env.wasm.wasmPaths = { wasm: wasmUrl };
// GitHub Pages cannot send the COOP/COEP headers that threads need; one thread avoids a warning.
ort.env.wasm.numThreads = 1;

let model: MedSAM | null = null;

/** Downloads both models with combined progress, from the Cache API when possible. */
async function fetchModels(urls: string[]): Promise<{ buffers: Uint8Array[]; cached: boolean }> {
  const cache = 'caches' in self ? await caches.open(CACHE).catch(() => null) : null;
  const hits = await Promise.all(urls.map((u) => cache?.match(u) ?? Promise.resolve(undefined)));
  if (hits.every(Boolean)) {
    return { buffers: await Promise.all(hits.map(async (r) => new Uint8Array(await r!.arrayBuffer()))), cached: true };
  }
  const responses = await Promise.all(urls.map((u) => fetch(u)));
  for (const r of responses) if (!r.ok) throw new Error(`Model download failed (${r.status})`);
  const total = responses.reduce((n, r) => n + Number(r.headers.get('content-length') ?? 0), 0);
  let loaded = 0;
  const buffers = await Promise.all(
    responses.map(async (r, i) => {
      const reader = r.body!.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        post({ type: 'progress', loaded, total });
      }
      const size = chunks.reduce((n, c) => n + c.length, 0);
      const out = new Uint8Array(size);
      let o = 0;
      for (const c of chunks) {
        out.set(c, o);
        o += c.length;
      }
      await cache?.put(urls[i], new Response(out.slice())).catch(() => {});
      return out;
    }),
  );
  return { buffers, cached: false };
}

async function sessions(buffers: Uint8Array[], provider: 'webgpu' | 'wasm') {
  const opts: ort.InferenceSession.SessionOptions = { executionProviders: [provider], graphOptimizationLevel: 'all' };
  // One at a time: the WebGPU backend refuses concurrent session creation.
  const enc = await ort.InferenceSession.create(buffers[0].slice(), opts);
  const dec = await ort.InferenceSession.create(buffers[1].slice(), opts);
  const m = new MedSAM(ort as never, enc as never, dec as never);
  // Warm-up: catches GPUs that create a session but fail to run it, and compiles shaders now.
  const emb = await m.embed({ input: new Float32Array(3 * SIZE * SIZE), newW: SIZE, newH: SIZE });
  await m.decode(emb, Float32Array.from([10, 10, 100, 100]));
  return m;
}

/**
 * True for a real GPU. Software adapters (SwiftShader, "fallback" adapters on machines without a
 * usable GPU) run these networks far slower than WebAssembly, so they count as no GPU.
 */
async function hardwareGpu(): Promise<boolean> {
  try {
    const adapter = await (navigator as Navigator & { gpu?: GPU }).gpu?.requestAdapter();
    if (!adapter) return false;
    const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
    if (info.isFallbackAdapter || (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter) return false;
    return !/swiftshader|llvmpipe|software/i.test(`${info.vendor} ${info.architecture} ${info.description} ${info.device}`);
  } catch {
    return false;
  }
}

async function adapterName(): Promise<string | undefined> {
  try {
    const adapter = await (navigator as Navigator & { gpu?: GPU }).gpu?.requestAdapter();
    const info = adapter?.info;
    return info ? [info.vendor, info.architecture || info.description].filter(Boolean).join(' ') : undefined;
  } catch {
    return undefined;
  }
}

self.onmessage = async (e: MessageEvent<MedSamRequest>) => {
  const msg = e.data;
  if (msg.type === 'load') {
    try {
      const { buffers, cached } = await fetchModels([msg.encoder, msg.decoder]);
      const hasGpu = msg.preferGpu && (await hardwareGpu());
      let backend: 'webgpu' | 'wasm' = 'wasm';
      if (hasGpu) {
        try {
          model = await sessions(buffers, 'webgpu');
          backend = 'webgpu';
        } catch (err) {
          console.warn('WebGPU unavailable for LiteMedSAM, using WebAssembly', err);
        }
      }
      model ??= await sessions(buffers, 'wasm');
      post({ type: 'ready', backend, cached, adapter: backend === 'webgpu' ? await adapterName() : undefined });
    } catch (err) {
      post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  if (msg.type === 'segment') {
    try {
      if (!model) throw new Error('Model not loaded');
      const t0 = performance.now();
      const { mask, next, iou } = await model.segment(msg.img, msg.cols, msg.rows, msg.box, msg.spacing);
      post({ type: 'result', id: msg.id, mask, next, iou, ms: performance.now() - t0 }, [mask.buffer]);
    } catch (err) {
      post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
};
