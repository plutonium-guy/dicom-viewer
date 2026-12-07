import dicomParser, { type DataSet, type Element } from 'dicom-parser';

type Dictionary = Record<string, { vr: string; name: string }>;
let dictionary: Promise<Dictionary> | null = null;
// dcmjs carries the standard dictionary; the anonymizer and sample need dcmjs anyway, so it loads once.
const loadDictionary = () => (dictionary ??= import('dcmjs').then((m) => m.default.data.DicomMetaDictionary.dictionary as Dictionary));

export interface TagRow {
  depth: number;
  tag: string;
  name: string;
  vr: string;
  value: string;
}

const BINARY = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'UN']);

/** "x00100010" → "(0010,0010)". */
export const formatTag = (t: string) => `(${t.slice(1, 5)},${t.slice(5, 9)})`.toUpperCase();
const words = (keyword: string) => keyword.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

function valueOf(ds: DataSet, el: Element, vr: string): string {
  if (el.tag === 'x7fe00010') return el.encapsulatedPixelData ? `<compressed, ${el.fragments?.length ?? 0} fragment(s)>` : `<${el.length.toLocaleString()} bytes>`;
  if (el.length === 0) return '';
  if (el.length === 0xffffffff) return '<undefined length>';
  const n = (fn: (i: number) => number | undefined, size: number) =>
    Array.from({ length: Math.min(el.length / size, 16) }, (_, i) => fn(i)).join('\\') + (el.length / size > 16 ? '…' : '');
  switch (vr) {
    case 'US': return n((i) => ds.uint16(el.tag, i), 2);
    case 'SS': return n((i) => ds.int16(el.tag, i), 2);
    case 'UL': return n((i) => ds.uint32(el.tag, i), 4);
    case 'SL': return n((i) => ds.int32(el.tag, i), 4);
    case 'FL': return n((i) => ds.float(el.tag, i), 4);
    case 'FD': return n((i) => ds.double(el.tag, i), 8);
    case 'AT': {
      const t = ds.attributeTag(el.tag);
      return t ? formatTag(t) : '';
    }
  }
  if (BINARY.has(vr)) return `<${el.length.toLocaleString()} bytes>`;
  const text = ds.string(el.tag) ?? '';
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** Flattens a dataset into display rows, descending into sequences. */
export async function tagRows(ds: DataSet): Promise<TagRow[]> {
  const dict = await loadDictionary();
  const rows: TagRow[] = [];
  const visit = (set: DataSet, depth: number) => {
    for (const tag of Object.keys(set.elements).sort()) {
      const el = set.elements[tag];
      const entry = dict[formatTag(tag)];
      const isPrivate = dicomParser.isPrivateTag(tag);
      const vr = el.vr ?? (el.items ? 'SQ' : entry?.vr?.split('|')[0] ?? 'UN');
      const name = isPrivate ? (tag.endsWith('0010') ? 'Private creator' : 'Private') : entry ? words(entry.name) : 'Unknown';
      if (el.items) {
        rows.push({ depth, tag: formatTag(tag), name, vr: 'SQ', value: `${el.items.length} item${el.items.length === 1 ? '' : 's'}` });
        el.items.forEach((item, i) => {
          rows.push({ depth: depth + 1, tag: '', name: `Item ${i + 1}`, vr: '', value: '' });
          if (item.dataSet && depth < 4) visit(item.dataSet, depth + 2);
        });
        continue;
      }
      rows.push({ depth, tag: formatTag(tag), name, vr, value: valueOf(set, el, vr) });
    }
  };
  visit(ds, 0);
  return rows;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Searchable tag table for the current image. */
export class TagPanel {
  private rows: TagRow[] = [];
  private ds: DataSet | null = null;
  private body: HTMLElement;
  private search: HTMLInputElement;
  private count: HTMLElement;

  constructor(private root: HTMLElement) {
    this.body = root.querySelector('.tags-body')!;
    this.search = root.querySelector('#tag-search')!;
    this.count = root.querySelector('.tags-count')!;
    this.search.addEventListener('input', () => this.render());
  }

  get open() {
    return !this.root.hidden;
  }

  async show(ds: DataSet | null) {
    if (!this.open || ds === this.ds) return;
    this.ds = ds;
    this.rows = ds ? await tagRows(ds) : [];
    if (ds === this.ds) this.render();
  }

  reset() {
    this.ds = null;
  }

  private render() {
    const q = this.search.value.trim().toLowerCase();
    const match = (r: TagRow) => !q || r.tag.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.value.toLowerCase().includes(q) || r.tag.replace(/[(),]/g, '').toLowerCase().includes(q);
    const visible = this.rows.filter(match);
    this.count.textContent = q ? `${visible.length} of ${this.rows.length}` : `${this.rows.length}`;
    this.body.innerHTML = visible
      .map(
        (r) => `<tr class="${r.vr === 'SQ' ? 'seq' : r.tag ? '' : 'item'}"><td class="t">${r.tag}</td><td class="n" style="padding-left:${8 + r.depth * 12}px">${escapeHtml(r.name)}</td><td class="vr">${r.vr}</td><td class="v">${escapeHtml(r.value)}</td></tr>`,
      )
      .join('');
  }
}
