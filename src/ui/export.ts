import { zip, type Zippable } from 'fflate';
import type { AnonOptions } from '../dicom/anon-options';
import type { Series } from '../dicom/series';

export interface ExportResult {
  blob: Blob;
  files: number;
  failed: string[];
}

const safe = (s: string) => s.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

function zipAsync(files: Zippable): Promise<Uint8Array> {
  return new Promise((resolve, reject) => zip(files, { level: 1 }, (err, data) => (err ? reject(err) : resolve(data))));
}

/**
 * De-identifies every instance of the given series into one zip:
 * `anonymized/S<nn>_<description>/IM<nnnn>.dcm`. UIDs stay consistent across the whole export.
 */
export async function exportAnonymized(series: Series[], options: AnonOptions, onProgress: (done: number, total: number) => void): Promise<ExportResult> {
  const { anonymizeFile, createContext } = await import('../dicom/anonymize');
  const ctx = createContext(options);
  const total = series.reduce((n, s) => n + s.instances.length, 0);
  const files: Zippable = {};
  const failed: string[] = [];
  let done = 0;
  for (const [si, s] of series.entries()) {
    const desc = options.keepDescriptions && s.description ? `_${safe(s.description)}` : '';
    const folder = `anonymized/S${String(si + 1).padStart(2, '0')}${desc}`;
    for (const [ii, inst] of s.instances.entries()) {
      try {
        const out = anonymizeFile(inst.bytes.slice().buffer, ctx);
        files[`${folder}/IM${String(ii + 1).padStart(4, '0')}.dcm`] = new Uint8Array(out);
      } catch (err) {
        failed.push(`${inst.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      done++;
      if (done % 10 === 0 || done === total) {
        onProgress(done, total);
        await new Promise((r) => setTimeout(r)); // let the progress bar paint
      }
    }
  }
  const data = await zipAsync(files);
  return { blob: new Blob([data as BlobPart], { type: 'application/zip' }), files: Object.keys(files).length, failed };
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
