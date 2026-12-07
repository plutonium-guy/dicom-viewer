import { unzip } from 'fflate';

export interface InputFile {
  name: string;
  /** Path inside a dropped folder or zip, for display and stable ordering. */
  path: string;
  read: () => Promise<Uint8Array>;
  size: number;
}

const fromFile = (file: File, path = file.webkitRelativePath || file.name): InputFile => ({
  name: file.name,
  path,
  size: file.size,
  read: async () => new Uint8Array(await file.arrayBuffer()),
});

const isZip = (name: string) => /\.zip$/i.test(name);

/** Skips files that are obviously not images, to avoid reading big unrelated files. */
const skip = (name: string) => /^\.|\.(txt|pdf|html?|xml|json|csv|exe|dll|inf|ini|jpg|jpeg|png|gif|mp4|mov)$/i.test(name) || /^DICOMDIR$/i.test(name);

function unzipAsync(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => unzip(bytes, (err, data) => (err ? reject(err) : resolve(data))));
}

/** Expands zip archives into their entries; other files pass through. */
export async function expand(files: InputFile[]): Promise<InputFile[]> {
  const out: InputFile[] = [];
  for (const f of files) {
    if (!isZip(f.name)) {
      if (!skip(f.name)) out.push(f);
      continue;
    }
    const entries = await unzipAsync(await f.read());
    for (const [path, data] of Object.entries(entries)) {
      const name = path.split('/').pop() ?? path;
      if (path.endsWith('/') || !data.length || skip(name) || path.startsWith('__MACOSX/')) continue;
      out.push({ name, path: `${f.name}/${path}`, size: data.length, read: async () => data });
    }
  }
  return out;
}

export function fromFileList(list: FileList | File[]): InputFile[] {
  return Array.from(list, (f) => fromFile(f));
}

type Entry = FileSystemEntry;
const readEntries = (dir: FileSystemDirectoryEntry) =>
  new Promise<Entry[]>((resolve, reject) => {
    const reader = dir.createReader();
    const all: Entry[] = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (!batch.length) return resolve(all);
        all.push(...batch);
        next();
      }, reject);
    next();
  });

async function walk(entry: Entry, out: InputFile[]) {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push(fromFile(file, entry.fullPath.replace(/^\//, '')));
  } else if (entry.isDirectory) {
    for (const child of await readEntries(entry as FileSystemDirectoryEntry)) await walk(child, out);
  }
}

/** Files from a drop, descending into dropped folders. */
export async function fromDataTransfer(dt: DataTransfer): Promise<InputFile[]> {
  const entries = Array.from(dt.items)
    .filter((i) => i.kind === 'file')
    .map((i) => i.webkitGetAsEntry?.())
    .filter((e): e is Entry => !!e);
  if (!entries.length) return fromFileList(dt.files);
  const out: InputFile[] = [];
  for (const e of entries) await walk(e, out);
  return out;
}
