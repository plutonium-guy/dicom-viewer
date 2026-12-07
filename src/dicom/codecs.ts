/**
 * WASM image codecs, loaded on first use so plain uncompressed studies never download them.
 * JPEG-LS uses CharLS, JPEG 2000 uses OpenJPEG (both Cornerstone's Emscripten builds).
 */

export interface DecodedFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
  bitsPerSample: number;
  componentCount: number;
  isSigned: boolean;
}

interface WasmDecoder {
  getEncodedBuffer(length: number): Uint8Array;
  decode(): void;
  getDecodedBuffer(): Uint8Array;
  getFrameInfo(): { width: number; height: number; bitsPerSample: number; componentCount: number; isSigned?: boolean };
  delete?(): void;
}
interface CodecModule {
  JpegLSDecoder?: new () => WasmDecoder;
  J2KDecoder?: new () => WasmDecoder;
}
type Factory = (opts: { wasmBinary?: ArrayBuffer; locateFile?: (f: string) => string }) => Promise<CodecModule>;

/** Returns the wasm bytes for a codec. Tests replace this to read from disk. */
export let loadWasmBinary = async (url: string): Promise<ArrayBuffer> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load decoder (${res.status})`);
  return res.arrayBuffer();
};
export function setWasmBinaryLoader(fn: typeof loadWasmBinary) {
  loadWasmBinary = fn;
}

const modules = new Map<string, Promise<CodecModule>>();

function load(kind: 'charls' | 'openjpeg'): Promise<CodecModule> {
  let pending = modules.get(kind);
  if (!pending) {
    pending = (async () => {
      const [factoryMod, urlMod] =
        kind === 'charls'
          ? await Promise.all([
              import('@cornerstonejs/codec-charls/decodewasmjs'),
              import('@cornerstonejs/codec-charls/decodewasm?url'),
            ])
          : await Promise.all([
              import('@cornerstonejs/codec-openjpeg/decodewasmjs'),
              import('@cornerstonejs/codec-openjpeg/decodewasm?url'),
            ]);
      const factory = ((factoryMod as { default?: Factory }).default ?? factoryMod) as Factory;
      const wasmBinary = await loadWasmBinary((urlMod as { default: string }).default);
      return factory({ wasmBinary });
    })();
    pending.catch(() => modules.delete(kind));
    modules.set(kind, pending);
  }
  return pending;
}

function run(decoder: WasmDecoder, encoded: Uint8Array): DecodedFrame {
  try {
    decoder.getEncodedBuffer(encoded.length).set(encoded);
    decoder.decode();
    const info = decoder.getFrameInfo();
    // Copy out of the WASM heap: the view is invalidated by the next decode.
    const pixels = new Uint8Array(decoder.getDecodedBuffer());
    return {
      pixels,
      width: info.width,
      height: info.height,
      bitsPerSample: info.bitsPerSample,
      componentCount: info.componentCount,
      isSigned: !!info.isSigned,
    };
  } finally {
    decoder.delete?.();
  }
}

export async function decodeJpegLS(encoded: Uint8Array): Promise<DecodedFrame> {
  const mod = await load('charls');
  return run(new mod.JpegLSDecoder!(), encoded);
}

export async function decodeJ2K(encoded: Uint8Array): Promise<DecodedFrame> {
  const mod = await load('openjpeg');
  return run(new mod.J2KDecoder!(), encoded);
}

export async function decodeJpegLossless(encoded: Uint8Array, bytesPerSample: number): Promise<Uint8Array> {
  const { Decoder } = await import('jpeg-lossless-decoder-js');
  const out = new Decoder().decode(encoded.buffer as ArrayBuffer, encoded.byteOffset, encoded.length, bytesPerSample);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Baseline 8-bit JPEG through the browser's own decoder. Returns RGBA. */
export async function decodeJpegBaseline(encoded: Uint8Array): Promise<{ rgba: Uint8ClampedArray; width: number; height: number }> {
  const bitmap = await createImageBitmap(new Blob([encoded as BlobPart], { type: 'image/jpeg' }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return { rgba: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}
