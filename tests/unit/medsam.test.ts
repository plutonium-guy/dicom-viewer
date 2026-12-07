import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ort from 'onnxruntime-web';
import { beforeAll, describe, expect, it } from 'vitest';
import { maskContrast, MedSAM, nextBox, prepare, SIZE, stillVisible, targetSize, toMask, toModelBox } from '../../src/ml/medsam-core';

const models = resolve(import.meta.dirname, '../../public/models/litemedsam');

describe('pre/post-processing', () => {
  it('keeps physical proportions when pixels are not square', () => {
    expect(targetSize(512, 512)).toEqual({ newW: 256, newH: 256 });
    expect(targetSize(512, 256)).toEqual({ newW: 256, newH: 128 });
    // 256 columns of 0.9 mm by 96 rows of 2.4 mm: about 230 × 230 mm, i.e. square.
    expect(targetSize(256, 96, [2.4, 0.9])).toEqual({ newW: 256, newH: 256 });
  });

  it('normalises to 0..1, replicates channels and zero-pads', () => {
    const img = new Uint8Array(100 * 50).map((_, i) => (i % 100 < 50 ? 10 : 210));
    const p = prepare(img, 100, 50);
    expect([p.newW, p.newH]).toEqual([256, 128]);
    const at = (c: number, x: number, y: number) => p.input[c * SIZE * SIZE + y * SIZE + x];
    expect(at(0, 5, 5)).toBeCloseTo(0);
    expect(at(0, 250, 5)).toBeCloseTo(1);
    expect(at(2, 250, 5)).toBe(at(0, 250, 5));
    expect(at(0, 250, 200)).toBe(0); // padding
  });

  it('maps boxes and masks between image and model space', () => {
    const p = { newW: 128, newH: 256 };
    expect(Array.from(toModelBox({ x0: 50, y0: 10, x1: 10, y1: 100 }, 64, 128, p))).toEqual([20, 20, 100, 200]);
    const logits = new Float32Array(SIZE * SIZE).fill(-1);
    for (let y = 100; y < 150; y++) for (let x = 20; x < 60; x++) logits[y * SIZE + x] = 5;
    const mask = toMask(logits, 64, 128, p);
    expect(mask[60 * 64 + 20]).toBe(1);
    expect(mask[10 * 64 + 5]).toBe(0);
    expect(nextBox(logits, 64, 128, p)).toEqual({ x0: 8.5, y0: 48.5, x1: 31, y1: 76 });
    expect(nextBox(new Float32Array(SIZE * SIZE).fill(-1), 64, 128, p)).toBeNull();
  });
});

describe('propagation stop rule', () => {
  it('measures inside-vs-ring contrast and stops when it fades or flips', () => {
    const cols = 20, rows = 20;
    const img = new Uint8Array(cols * rows).fill(50);
    const mask = new Uint8Array(cols * rows);
    for (let y = 8; y < 12; y++) for (let x = 8; x < 12; x++) {
      mask[y * cols + x] = 1;
      img[y * cols + x] = 150;
    }
    expect(maskContrast(img, mask, cols, rows)).toBe(100);
    expect(maskContrast(img, new Uint8Array(cols * rows), cols, rows)).toBeNull();
    expect(stillVisible(80, 100)).toBe(true);
    expect(stillVisible(20, 100)).toBe(false);
    expect(stillVisible(-60, 100)).toBe(false);
    expect(stillVisible(1, 2)).toBe(true); // reference too weak to judge
  });
});

describe('LiteMedSAM ONNX (WASM backend)', () => {
  let model: MedSAM;

  beforeAll(async () => {
    ort.env.wasm.numThreads = 1;
    const opts = { executionProviders: ['wasm'] };
    const [enc, dec] = await Promise.all([
      ort.InferenceSession.create(readFileSync(`${models}/encoder.onnx`), opts),
      ort.InferenceSession.create(readFileSync(`${models}/decoder.onnx`), opts),
    ]);
    model = new MedSAM(ort as never, enc as never, dec as never);
  }, 60_000);

  it('segments a bright ellipse inside the box', async () => {
    // 200×160 image, noisy background with an ellipse; box drawn loosely around it.
    const cols = 200, rows = 160;
    const img = new Uint8Array(cols * rows);
    const truth = new Uint8Array(cols * rows);
    let seed = 7;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const inside = ((x - 110) / 34) ** 2 + ((y - 70) / 24) ** 2 <= 1;
        truth[y * cols + x] = inside ? 1 : 0;
        img[y * cols + x] = Math.round((inside ? 170 : 70) + (rand() - 0.5) * 30);
      }
    const { mask, next, iou } = await model.segment(img, cols, rows, { x0: 70, y0: 40, x1: 150, y1: 100 });
    let inter = 0, a = 0, b = 0;
    for (let i = 0; i < mask.length; i++) {
      inter += mask[i] & truth[i];
      a += mask[i];
      b += truth[i];
    }
    const dice = (2 * inter) / (a + b);
    expect(dice).toBeGreaterThan(0.85);
    expect(iou).toBeGreaterThan(0.5);
    expect(next).not.toBeNull();
  }, 60_000);
});
