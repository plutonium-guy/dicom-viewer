import './styles.css';
import { burnedInRisk, DEFAULT_OPTIONS, type AnonOptions } from './dicom/anon-options';
import { NotDicomError, parseInstance, type Instance } from './dicom/parse';
import { decodeFrame } from './dicom/pixels';
import { formatDate, groupStudies, type Series, type Study } from './dicom/series';
import { expand, fromDataTransfer, fromFileList, type InputFile } from './load';
import { download, exportAnonymized } from './ui/export';
import { TagPanel } from './ui/tags';
import { CT_PRESETS, defaultWindow, paint } from './view/render';
import { Viewport, type Tool } from './view/viewport';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const state = {
  instances: [] as Instance[],
  studies: [] as Study[],
  current: null as Series | null,
};

const viewport = new Viewport($('#viewport'), {
  onChange: () => syncControls(),
  onError: (message) => {
    const el = $('#viewport-msg');
    el.hidden = !message;
    el.textContent = message ? `Can't show this image: ${message}` : '';
  },
});
const tags = new TagPanel($('#tags-panel'));

// ---------- toast ----------

let toastTimer = 0;
function toast(message: string, ms = 3500) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = window.setTimeout(() => (el.hidden = true), ms);
}

// ---------- loading ----------

async function addFiles(input: InputFile[]) {
  if (!input.length) return;
  const files = await expand(input);
  const before = state.instances.length;
  const known = new Set(state.instances.map((i) => i.sopInstanceUID));
  let skipped = 0;
  for (const [n, f] of files.entries()) {
    if (n % 25 === 0) {
      toast(`Reading ${n + 1} of ${files.length} files…`, 0);
      await new Promise((r) => setTimeout(r));
    }
    try {
      const inst = parseInstance(await f.read(), f.path || f.name);
      if (known.has(inst.sopInstanceUID)) continue;
      known.add(inst.sopInstanceUID);
      state.instances.push(inst);
    } catch (err) {
      if (!(err instanceof NotDicomError)) console.warn(f.path, err);
      skipped++;
    }
  }
  const added = state.instances.length - before;
  state.studies = groupStudies(state.instances);
  renderStudies();
  const images = state.instances.slice(before).filter((i) => i.hasPixels).length;
  if (!added) toast(skipped ? `No DICOM images found (${skipped} file${skipped === 1 ? '' : 's'} skipped)` : 'Those files are already open');
  else toast(`Opened ${added} file${added === 1 ? '' : 's'}${images < added ? ` (${added - images} without images)` : ''}${skipped ? ` · ${skipped} skipped` : ''}`);
  if (!state.current || !state.studies.some((s) => s.series.includes(state.current!))) {
    const first = state.instances.slice(before).find((i) => i.hasPixels);
    const series = state.studies.flatMap((s) => s.series).find((s) => first && s.instances.includes(first));
    selectSeries(series ?? state.studies[0]?.series[0] ?? null);
  } else {
    // The open series may have gained slices.
    const same = state.studies.flatMap((s) => s.series).find((s) => s.uid === state.current!.uid && s.studyUID === state.current!.studyUID);
    if (same && same !== state.current) {
      const keep = viewport.index;
      selectSeries(same);
      viewport.setIndex(keep);
    }
  }
}

async function loadSample() {
  toast('Building sample CT…', 0);
  await new Promise((r) => setTimeout(r, 20));
  const { makeSampleSeries } = await import('./dicom/sample');
  const files = makeSampleSeries();
  await addFiles(files.map((f) => ({ name: f.name, path: `sample/${f.name}`, size: f.bytes.length, read: async () => f.bytes })));
}

function closeAll() {
  state.instances = [];
  state.studies = [];
  state.current = null;
  viewport.clear();
  tags.reset();
  renderStudies();
  syncControls();
}

// ---------- sidebar ----------

const thumbs = new WeakMap<Series, Promise<string>>();

/** A small preview of the middle slice, as a data URL. */
function thumbnail(series: Series): Promise<string> {
  let p = thumbs.get(series);
  if (!p) {
    p = (async () => {
      const slice = series.slices[Math.floor((series.slices.length - 1) / 2)];
      const frame = await decodeFrame(slice.inst, slice.frame);
      const inst = slice.inst;
      const m = { slope: inst.slope, intercept: inst.intercept, inverted: inst.photometric.toUpperCase() === 'MONOCHROME1' };
      const src = document.createElement('canvas');
      src.width = frame.cols;
      src.height = frame.rows;
      const sctx = src.getContext('2d')!;
      const img = sctx.createImageData(frame.cols, frame.rows);
      paint(frame, m, defaultWindow(frame, m, { center: inst.windowCenter, width: inst.windowWidth }), false, img.data);
      sctx.putImageData(img, 0, 0);
      const size = 112;
      const out = document.createElement('canvas');
      out.width = out.height = size;
      const ctx = out.getContext('2d')!;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, size, size);
      const s = Math.min(size / frame.cols, size / frame.rows);
      ctx.drawImage(src, (size - frame.cols * s) / 2, (size - frame.rows * s) / 2, frame.cols * s, frame.rows * s);
      return out.toDataURL('image/jpeg', 0.8);
    })();
    thumbs.set(series, p);
  }
  return p;
}

function renderStudies() {
  const host = $('#studies');
  $('#clear-all').hidden = !state.studies.length;
  $('#app').classList.toggle('has-data', state.studies.length > 0);
  host.innerHTML = state.studies
    .map(
      (study, si) => `
      <section class="study">
        <header class="study-head">
          <div class="study-patient">${escapeHtml(study.patientName || 'Unnamed patient')}</div>
          <div class="study-meta">${escapeHtml([study.patientID, formatDate(study.date)].filter(Boolean).join(' · '))}</div>
          ${study.description ? `<div class="study-desc">${escapeHtml(study.description)}</div>` : ''}
        </header>
        <ul class="series-list">
          ${study.series
            .map(
              (s, i) => `
            <li><button type="button" class="series" data-study="${si}" data-series="${i}" aria-pressed="${s === state.current}">
              <span class="thumb"><img alt="" /></span>
              <span class="series-text">
                <span class="series-title">${escapeHtml(s.description || `Series ${s.number || i + 1}`)}</span>
                <span class="series-meta"><b>${escapeHtml(s.modality)}</b> · ${s.slices.length} image${s.slices.length === 1 ? '' : 's'}</span>
              </span>
            </button></li>`,
            )
            .join('')}
        </ul>
      </section>`,
    )
    .join('');
  host.querySelectorAll<HTMLButtonElement>('.series').forEach((btn) => {
    const series = state.studies[+btn.dataset.study!].series[+btn.dataset.series!];
    btn.addEventListener('click', () => selectSeries(series));
    thumbnail(series).then(
      (url) => (btn.querySelector('img')!.src = url),
      () => btn.querySelector('.thumb')!.classList.add('broken'),
    );
  });
}

function selectSeries(series: Series | null) {
  state.current = series;
  viewport.setSeries(series);
  ($('#preset') as HTMLSelectElement).value = 'auto';
  document.querySelectorAll<HTMLButtonElement>('.series').forEach((b) => {
    const s = state.studies[+b.dataset.study!]?.series[+b.dataset.series!];
    b.setAttribute('aria-pressed', String(s === series));
  });
  syncControls();
}

// ---------- toolbar ----------

const presetSelect = $<HTMLSelectElement>('#preset');
presetSelect.insertAdjacentHTML(
  'beforeend',
  CT_PRESETS.map((p) => `<option value="${p.key}">${p.name} · ${p.width}/${p.center}</option>`).join(''),
);
presetSelect.addEventListener('change', () => applyPreset(presetSelect.value));

function applyPreset(key: string) {
  if (key === 'auto' || key === '0') {
    viewport.autoWindow();
    presetSelect.value = 'auto';
    return;
  }
  const p = CT_PRESETS.find((x) => x.key === key);
  if (!p) return;
  viewport.setWindow(p);
  presetSelect.value = key;
}

function setTool(tool: Tool) {
  viewport.tool = tool;
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
  viewport.canvas.dataset.tool = tool;
}
document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
setTool('window');

const toggle = (fn: () => void) => () => {
  fn();
  viewport.draw();
  syncControls();
};
$('#invert').addEventListener('click', toggle(() => (viewport.invert = !viewport.invert)));
$('#rotate').addEventListener('click', () => viewport.rotate());
$('#flip-h').addEventListener('click', toggle(() => (viewport.flipH = !viewport.flipH)));
$('#flip-v').addEventListener('click', toggle(() => (viewport.flipV = !viewport.flipV)));
$('#reset').addEventListener('click', () => {
  viewport.resetView();
  applyPreset('auto');
  syncControls();
});
$('#clear-measure').addEventListener('click', () => {
  viewport.clearMeasurements();
  syncControls();
});
$('#toggle-overlay').addEventListener('click', toggle(() => (viewport.showOverlay = !viewport.showOverlay)));
$('#toggle-tags').addEventListener('click', () => setTags(!tags.open));
$('#close-tags').addEventListener('click', () => setTags(false));
$('#save-png').addEventListener('click', async () => {
  const blob = await viewport.toBlob();
  if (blob) download(blob, `image-${viewport.index + 1}.png`);
});

function setTags(open: boolean) {
  $('#tags-panel').hidden = !open;
  $('#app').classList.toggle('tags-open', open);
  tags.reset();
  syncControls();
}

const sliceInput = $<HTMLInputElement>('#slice');
sliceInput.addEventListener('input', () => viewport.setIndex(+sliceInput.value - 1));
$('#play').addEventListener('click', () => (viewport.playing ? viewport.stop() : viewport.play()));
$<HTMLSelectElement>('#fps').addEventListener('change', (e) => viewport.setFps(+(e.target as HTMLSelectElement).value));

function syncControls() {
  const has = !!viewport.series;
  const n = viewport.count;
  sliceInput.max = String(Math.max(1, n));
  sliceInput.value = String(viewport.index + 1);
  sliceInput.disabled = n < 2;
  $('#slice-label').textContent = has ? `${viewport.index + 1} / ${n}` : '–';
  $('#play').setAttribute('aria-pressed', String(viewport.playing));
  ($('#play') as HTMLButtonElement).disabled = n < 2;
  $('#invert').setAttribute('aria-pressed', String(viewport.invert));
  $('#flip-h').setAttribute('aria-pressed', String(viewport.flipH));
  $('#flip-v').setAttribute('aria-pressed', String(viewport.flipV));
  $('#toggle-overlay').setAttribute('aria-pressed', String(viewport.showOverlay));
  $('#toggle-tags').setAttribute('aria-pressed', String(tags.open));
  ($('#clear-measure') as HTMLButtonElement).disabled = viewport.measurementCount === 0;
  document.querySelectorAll<HTMLButtonElement>('.toolbar button, .toolbar select').forEach((b) => {
    if (b.id !== 'clear-measure') b.disabled = !has;
  });
  $('#empty').hidden = has;
  if (!has) $('#viewport-msg').hidden = true;
  tags.show(viewport.slice?.inst.ds ?? null);
}

// ---------- export ----------

const dlg = $<HTMLDialogElement>('#export-dlg');
const form = $<HTMLFormElement>('#export-form');
let exporting = false;

$('#anonymize').addEventListener('click', () => {
  if (!state.current) return;
  const all = state.studies.flatMap((s) => s.series);
  const count = (list: Series[]) => list.reduce((n, s) => n + s.instances.length, 0);
  $('#scope-series').textContent = `(${count([state.current])} files)`;
  $('#scope-all').textContent = `(${all.length} series, ${count(all)} files)`;
  updateBurnedInWarning();
  $('#export-status').textContent = '';
  $('#export-progress').hidden = true;
  dlg.showModal();
});

function updateBurnedInWarning() {
  const list = selectedSeries().filter((s) => s.instances.some((i) => burnedInRisk(i.modality, i.burnedInAnnotation)));
  const warn = $('#burned-in');
  warn.hidden = !list.length;
  warn.textContent = list.length
    ? `Check the pixels: ${list.map((s) => s.modality).join(', ')} images often have names or dates burned into the picture itself. Only the DICOM header is cleaned.`
    : '';
}
form.addEventListener('change', (e) => {
  if ((e.target as HTMLInputElement).name === 'scope') updateBurnedInWarning();
});

function selectedSeries(): Series[] {
  const scope = (form.elements.namedItem('scope') as RadioNodeList).value;
  return scope === 'all' ? state.studies.flatMap((s) => s.series) : state.current ? [state.current] : [];
}

function readOptions(): AnonOptions {
  const f = new FormData(form);
  return {
    ...DEFAULT_OPTIONS,
    patientName: String(f.get('patientName') || DEFAULT_OPTIONS.patientName).trim(),
    patientID: String(f.get('patientID') || DEFAULT_OPTIONS.patientID).trim(),
    dates: f.get('dates') as AnonOptions['dates'],
    removePrivateTags: f.has('removePrivateTags'),
    keepDescriptions: f.has('keepDescriptions'),
    keepPatientCharacteristics: f.has('keepPatientCharacteristics'),
  };
}

$('#export-run').addEventListener('click', async () => {
  if (exporting || !form.reportValidity()) return;
  exporting = true;
  const run = $<HTMLButtonElement>('#export-run');
  run.disabled = true;
  const progress = $('#export-progress');
  const fill = progress.querySelector<HTMLElement>('.progress-fill')!;
  const status = $('#export-status');
  progress.hidden = false;
  fill.style.width = '0%';
  status.textContent = 'Anonymizing…';
  status.classList.remove('error');
  try {
    const result = await exportAnonymized(selectedSeries(), readOptions(), (done, total) => {
      fill.style.width = `${Math.round((done / total) * 100)}%`;
      status.textContent = `Anonymizing ${done} of ${total}…`;
    });
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    download(result.blob, `anonymized-dicom-${stamp}.zip`);
    status.textContent = `Saved ${result.files} file${result.files === 1 ? '' : 's'}${result.failed.length ? `; ${result.failed.length} could not be processed` : ''}.`;
    if (result.failed.length) {
      status.classList.add('error');
      console.warn(result.failed);
    }
  } catch (err) {
    status.textContent = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
    status.classList.add('error');
  } finally {
    exporting = false;
    run.disabled = false;
  }
});
dlg.addEventListener('cancel', (e) => {
  if (exporting) e.preventDefault();
});

// ---------- open / drop ----------

const fileInput = $<HTMLInputElement>('#file-input');
const folderInput = $<HTMLInputElement>('#folder-input');
const pick = () => fileInput.click();
$('#open-files').addEventListener('click', pick);
$('#empty-open').addEventListener('click', pick);
$('#open-folder').addEventListener('click', () => folderInput.click());
$('#sample').addEventListener('click', loadSample);
$('#clear-all').addEventListener('click', closeAll);
for (const input of [fileInput, folderInput]) {
  input.addEventListener('change', async () => {
    const list = fromFileList(input.files ?? []);
    input.value = '';
    await addFiles(list);
  });
}

let dragDepth = 0;
const hint = $('#drop-hint');
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  hint.classList.add('show');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) hint.classList.remove('show');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  hint.classList.remove('show');
  if (e.dataTransfer) await addFiles(await fromDataTransfer(e.dataTransfer));
});

// ---------- keyboard ----------

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('input, select, textarea, dialog') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!viewport.series) return;
  const k = e.key;
  const handled = () => e.preventDefault();
  if (k === 'ArrowUp' || k === 'ArrowLeft') (viewport.step(-1), handled());
  else if (k === 'ArrowDown' || k === 'ArrowRight') (viewport.step(1), handled());
  else if (k === 'PageUp') (viewport.step(-10), handled());
  else if (k === 'PageDown') (viewport.step(10), handled());
  else if (k === 'Home') (viewport.setIndex(0), handled());
  else if (k === 'End') (viewport.setIndex(viewport.count - 1), handled());
  else if (k === ' ') (viewport.playing ? viewport.stop() : viewport.play(), handled());
  else if (/^[0-6]$/.test(k)) applyPreset(k);
  else if (k === 'w') setTool('window');
  else if (k === 'p') setTool('pan');
  else if (k === 'z') setTool('zoom');
  else if (k === 'm') setTool('measure');
  else if (k === 'i') $('#invert').click();
  else if (k === 'r') $('#rotate').click();
  else if (k === 'h') $('#flip-h').click();
  else if (k === 'v') $('#flip-v').click();
  else if (k === 'o') $('#toggle-overlay').click();
  else if (k === 't') $('#toggle-tags').click();
  else if (k === 'Escape') $('#reset').click();
});

syncControls();

// Handy for debugging and end-to-end tests.
Object.assign(window, { __app: { state, viewport, addFiles, loadSample } });
