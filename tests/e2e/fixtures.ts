import { expect, type Page } from '@playwright/test';
import { zipSync } from 'fflate';
import { TS } from '../../src/dicom/parse';
import { makeSampleSeries } from '../../src/dicom/sample';
import { encode, withCompressedPixels } from '../unit/helpers';

export type Payload = { name: string; mimeType: string; buffer: Buffer };

export const asPayload = (name: string, bytes: Uint8Array): Payload => ({ name, mimeType: 'application/dicom', buffer: Buffer.from(bytes) });

/** A small 3-slice series (64×64) as uploadable files. */
export const smallSeries = (patientName?: string) =>
  makeSampleSeries({ size: 64, slices: 3, patientName }).map((f) => asPayload(f.name, f.bytes));

export function zipped(files: Payload[]): Payload {
  const entries = Object.fromEntries(files.map((f) => [`study/${f.name}`, new Uint8Array(f.buffer)]));
  return { name: 'study.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync(entries)) };
}

/** One slice re-encoded as JPEG-LS (exercises the WASM decoder in the browser). */
export async function jpegLsFile(): Promise<Payload> {
  const [file] = makeSampleSeries({ size: 64, slices: 1 });
  const { parseInstance } = await import('../../src/dicom/parse');
  const { decodeFrame } = await import('../../src/dicom/pixels');
  const frame = await decodeFrame(parseInstance(file.bytes, 'x'));
  const encoded = await encode('jpegls', Uint16Array.from(frame.data as Uint16Array), 64, 64);
  return asPayload('jpegls.dcm', withCompressedPixels(file.bytes, TS.jpegLS, encoded));
}

/** A file in a transfer syntax the viewer cannot decode (HTJ2K). */
export function unsupportedFile(): Payload {
  const [file] = makeSampleSeries({ size: 32, slices: 1 });
  return asPayload('htj2k.dcm', withCompressedPixels(file.bytes, '1.2.840.10008.1.2.4.201', new Uint8Array([0xff, 0x4f, 0xff, 0x51])));
}

export async function openFiles(page: Page, files: Payload[]) {
  await page.locator('#file-input').setInputFiles(files);
}

export const overlay = (page: Page) => page.locator('#viewport .overlay');

export async function loadSample(page: Page) {
  await page.locator('#sample').click();
  await expect(page.locator('.series img[src]')).toHaveCount(1);
  await expect(overlay(page)).toContainText('Im 48 / 96');
}

export const viewportCanvas = (page: Page) => page.locator('#viewport canvas');
