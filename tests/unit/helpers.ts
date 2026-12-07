import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import dcmjs from 'dcmjs';
import { setWasmBinaryLoader } from '../../src/dicom/codecs';
import { makeSampleSeries } from '../../src/dicom/sample';

const root = resolve(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);

/** Vite `?url` imports resolve to server paths; read the files straight from disk instead. */
export function useDiskWasm() {
  setWasmBinaryLoader(async (url) => {
    const clean = url.split('?')[0];
    const path = clean.startsWith('/@fs/') ? clean.slice(4) : resolve(root, `.${clean}`);
    const buf = readFileSync(path);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });
}

type Encoder = {
  getDecodedBuffer(info: object): Uint8Array;
  encode(): void;
  getEncodedBuffer(): Uint8Array;
  setNearLossless?(n: number): void;
};

async function encoderModule(pkg: 'charls' | 'openjpeg') {
  const dist = resolve(root, `node_modules/@cornerstonejs/codec-${pkg}/dist`);
  const factory = require(`${dist}/${pkg === 'charls' ? 'charlswasm' : 'openjpegwasm'}.js`);
  const wasm = readFileSync(`${dist}/${pkg === 'charls' ? 'charlswasm' : 'openjpegwasm'}.wasm`);
  return factory({ wasmBinary: wasm });
}

/** Re-encodes 16-bit grayscale pixels with the real CharLS / OpenJPEG encoders. */
export async function encode(kind: 'jpegls' | 'j2k', pixels: Uint16Array, width: number, height: number): Promise<Uint8Array> {
  const mod = await encoderModule(kind === 'jpegls' ? 'charls' : 'openjpeg');
  const encoder: Encoder = kind === 'jpegls' ? new mod.JpegLSEncoder() : new mod.J2KEncoder();
  const info = { width, height, bitsPerSample: 16, componentCount: 1, isSigned: false, isUsingColorTransform: false };
  encoder.getDecodedBuffer(info).set(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));
  encoder.encode();
  return new Uint8Array(encoder.getEncodedBuffer());
}

/** DICOM RLE encoding of 16-bit grayscale (literal runs only — valid, if not compact). */
export function encodeRLE(pixels: Uint16Array): Uint8Array {
  const planes = [new Uint8Array(pixels.length), new Uint8Array(pixels.length)];
  pixels.forEach((v, i) => {
    planes[0][i] = v >> 8;
    planes[1][i] = v & 0xff;
  });
  const segments = planes.map((plane) => {
    const out: number[] = [];
    for (let i = 0; i < plane.length; i += 128) {
      const chunk = plane.subarray(i, i + 128);
      out.push(chunk.length - 1, ...chunk);
    }
    if (out.length % 2) out.push(0x80); // pad to even length with a no-op
    return out;
  });
  const header = new Uint8Array(64);
  const view = new DataView(header.buffer);
  view.setUint32(0, 2, true);
  view.setUint32(4, 64, true);
  view.setUint32(8, 64 + segments[0].length, true);
  return new Uint8Array([...header, ...segments[0], ...segments[1]]);
}

/** Rewrites a file with encapsulated (compressed) pixel data. */
export function withCompressedPixels(bytes: Uint8Array, transferSyntax: string, frame: Uint8Array): Uint8Array {
  const message = dcmjs.data.DicomMessage.readFile(bytes.slice().buffer);
  message.meta['00020010'].Value = [transferSyntax];
  message.dict['7FE00010'] = { vr: 'OB', Value: [frame.slice().buffer] };
  return new Uint8Array(message.write());
}

export const sample = (opts?: Parameters<typeof makeSampleSeries>[0]) => makeSampleSeries({ size: 32, slices: 4, thickness: 4, ...opts });
