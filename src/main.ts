import './styles.css';
import { burnedInRisk, DEFAULT_OPTIONS, type AnonOptions } from './dicom/anon-options';
import { NotDicomError, parseInstance, type Instance } from './dicom/parse';
import { decodeFrame } from './dicom/pixels';
import { formatDate, groupStudies, type Series, type Study } from './dicom/series';
import { expand, fromDataTransfer, fromFileList, type InputFile } from './load';
import { download, exportAnonymized } from './ui/export';
import { SegmentPanel } from './ui/segment';
import { TagPanel } from './ui/tags';
import { ThreeView } from './ui/three';
import { FrameCache } from './view/cache';
import { CT_PRESETS, defaultWindow, paint } from './view/render';
import { SeriesSource } from './view/source';
import { Viewport, type Tool } from './view/viewport';
import { fromVoxel, PlaneSource, toVoxel, type PlaneAxis } from './volume/mpr';
import { buildVolume, volumeProblem, type Volume } from './volume/volume';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

type Mode = '2d' | 'mpr' | '3d';

const state = {
  instances: [] as Instance[],
  studies: [] as Study[],
  current: null as Series | null,
  mode: '2d' as Mode,
};

const cache = new FrameCache();
const showError = (message: string | null) => {
  const el = $('#viewport-msg');
  el.hidden = !message;
  el.textContent = message ? `Can't show this image: ${message}` : '';
};

// ---------- viewports ----------

const main = new Viewport($('#viewport'), { onChange: () => syncControls(), onError: showError });
let active: Viewport = main;

const AXES: PlaneAxis[] = ['k', 'j', 'i'];
const mpr = new Map<PlaneAxis, Viewport>();
/** Shared crosshair position in voxel coordinates. */
let cursorVoxel: [number, number, number] | null = null;

function mprViewport(axis: PlaneAxis): Viewport {
  let vp = mpr.get(axis);
  if (vp) return vp;
  const host = document.querySelector<HTMLElement>(`.mpr-cell[data-axis="${axis}"]`)!;
  vp = new Viewport(host, {
    onChange: () => {
      // Scrolling one plane moves the crosshair lines in the others.
      if (cursorVoxel && vp!.source) {
        const k = { i: 0, j: 1, k: 2 }[axis];
        if (Math.floor(cursorVoxel[k]) !== vp!.index) {
          cursorVoxel[k] = vp!.index + 0.5;
          syncCrosshair(axis);
        }
      }
      if (vp === active) syncControls();
    },
    onError: showError,
    onActivate: () => setActive(vp!),
    onWindow: (w) => mpr.forEach((other) => other !== vp && other.setWindow(w)),
    onPick: (p) => {
      cursorVoxel = toVoxel(axis, vp!.index, p);
      syncCrosshair(axis);
    },
    onSeed: (p) => segPanel.grow(vp!.source as PlaneSource, vp!.index, p),
    onBox: (a, b) => {
      const w = vp!.effectiveWindow;
      if (w) segPanel.box(vp!.source as PlaneSource, vp!.index, a, b, w);
    },
  });
  vp.tool = main.tool;
  mpr.set(axis, vp);
  return vp;
}

function syncCrosshair(from: PlaneAxis) {
  if (!cursorVoxel) return;
  for (const [axis, vp] of mpr) {
    const { index, point } = fromVoxel(axis, cursorVoxel);
    vp.crosshair = point;
    if (axis !== from) vp.setIndex(index);
    vp.draw();
  }
}

function setActive(vp: Viewport) {
  if (active === vp) return;
  active = vp;
  document.querySelectorAll('.mpr-cell').forEach((c) => c.classList.toggle('active', c.contains(vp.canvas)));
  syncControls();
}

/** Viewports that toolbar actions apply to in the current mode. */
const targets = (): Viewport[] => (state.mode === 'mpr' ? [...mpr.values()] : [main]);

let three: ThreeView | null = null;
const tags = new TagPanel($('#tags-panel'));
const segPanel = new SegmentPanel($('#seg-panel'), {
  redraw: () => mpr.forEach((v) => v.draw()),
  toast,
  setTool: (t) => setTool(t),
});

// ---------- toast ----------

let toastTimer = 0;
function toast(message: string, ms = 3500) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = window.setTimeout(() => (el.hidden = true), ms);
}

// ---------- volume ----------

const volumes = new WeakMap<Series, Promise<Volume>>();

function getVolume(series: Series): Promise<Volume> {
  let p = volumes.get(series);
  if (!p) {
    const busy = $('#busy');
    const fill = $('#busy-fill');
    busy.hidden = false;
    fill.style.width = '0%';
    $('#busy-text').textContent = 'Building 3D volume…';
    p = buildVolume(series, {
      onProgress: (done, total) => {
        fill.style.width = `${Math.round((done / total) * 100)}%`;
        $('#busy-text').textContent = `Building 3D volume · ${done} / ${total} slices`;
      },
    });
    p.finally(() => (busy.hidden = true)).catch(() => volumes.delete(series));
    volumes.set(series, p);
  }
  return p;
}

async function setMode(mode: Mode) {
  const series = state.current;
  if (mode !== '2d') {
    const problem = volumeProblem(series);
    if (problem) {
      toast(problem);
      return;
    }
  }
  state.mode = mode;
  main.stop();
  mpr.forEach((vp) => vp.stop());
  $('#app').dataset.mode = mode;
  $('#viewport').hidden = mode !== '2d';
  $('#mpr').hidden = mode !== 'mpr';
  $('#three').hidden = mode !== '3d';
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  showError(null);

  if (mode === '2d') {
    setActive(main);
    if (main.tool === 'crosshair' || main.tool === 'grow' || main.tool === 'box') setTool('window');
    syncControls();
    return;
  }
  let volume: Volume;
  try {
    volume = await getVolume(series!);
  } catch (err) {
    toast(`3D unavailable: ${err instanceof Error ? err.message : String(err)}`, 6000);
    setMode('2d');
    return;
  }
  if (state.mode !== mode || state.current !== series) return;
  if (mode === 'mpr') {
    const fresh = mpr.get('k')?.source instanceof PlaneSource && (mpr.get('k')!.source as PlaneSource).volume === volume;
    if (!fresh) {
      const sources: PlaneSource[] = [];
      for (const axis of AXES) {
        const vp = mprViewport(axis);
        const source = new PlaneSource(volume, axis);
        sources.push(source);
        vp.label = source.name;
        vp.setSource(source);
      }
      segPanel.setVolume(volume, sources);
      const [nx, ny, nz] = volume.dims;
      cursorVoxel = [nx / 2, ny / 2, nz / 2];
      syncCrosshair('k');
    }
    setTool(main.tool === 'window' || main.tool === 'measure' ? 'crosshair' : main.tool);
    setActive(mpr.get('k')!);
  } else {
    try {
      three ??= new ThreeView($('#three'), { toast });
      three.setVolume(volume);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 6000);
      setMode('2d');
      return;
    }
  }
  syncControls();
}

document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)));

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
  const all = state.studies.flatMap((s) => s.series);
  if (!state.current || !all.includes(state.current)) {
    const first = state.instances.slice(before).find((i) => i.hasPixels);
    const same = state.current && all.find((s) => s.uid === state.current!.uid && s.studyUID === state.current!.studyUID);
    selectSeries(same ?? all.find((s) => first && s.instances.includes(first)) ?? all[0] ?? null);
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
  cache.clear();
  selectSeries(null);
  main.clear();
  tags.reset();
  renderStudies();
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
  main.setSource(series ? new SeriesSource(series, cache) : null);
  presetSelect.value = 'auto';
  document.querySelectorAll<HTMLButtonElement>('.series').forEach((b) => {
    const s = state.studies[+b.dataset.study!]?.series[+b.dataset.series!];
    b.setAttribute('aria-pressed', String(s === series));
  });
  // Re-enter the same mode for the new series (or fall back to 2D).
  if (state.mode !== '2d' && !volumeProblem(series)) setMode(state.mode);
  else setMode('2d');
}

// ---------- toolbar ----------

const presetSelect = $<HTMLSelectElement>('#preset');
presetSelect.insertAdjacentHTML('beforeend', CT_PRESETS.map((p) => `<option value="${p.key}">${p.name} · ${p.width}/${p.center}</option>`).join(''));
presetSelect.addEventListener('change', () => applyPreset(presetSelect.value));

function applyPreset(key: string) {
  if (key === 'auto' || key === '0') {
    targets().forEach((v) => v.autoWindow());
    presetSelect.value = 'auto';
    return;
  }
  const p = CT_PRESETS.find((x) => x.key === key);
  if (!p) return;
  targets().forEach((v) => v.setWindow(p));
  presetSelect.value = key;
}

function setTool(tool: Tool) {
  if ((tool === 'crosshair' || tool === 'grow' || tool === 'box') && state.mode !== 'mpr') tool = 'window';
  segPanel.showTool(tool === 'grow' || tool === 'box' ? tool : null);
  for (const v of [main, ...mpr.values()]) {
    v.tool = tool;
    v.canvas.dataset.tool = tool;
  }
  document.querySelectorAll<HTMLButtonElement>('button[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
}
document.querySelectorAll<HTMLButtonElement>('button[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
setTool('window');

const forAll = (fn: (v: Viewport) => void) => () => {
  targets().forEach((v) => {
    fn(v);
    v.draw();
  });
  syncControls();
};
$('#invert').addEventListener('click', () => {
  const on = !active.invert;
  forAll((v) => (v.invert = on))();
});
$('#rotate').addEventListener('click', () => active.rotate());
$('#flip-h').addEventListener('click', () => {
  active.flipH = !active.flipH;
  active.draw();
  syncControls();
});
$('#flip-v').addEventListener('click', () => {
  active.flipV = !active.flipV;
  active.draw();
  syncControls();
});
$('#reset').addEventListener('click', () => {
  if (state.mode === '3d') three?.resetView();
  targets().forEach((v) => v.resetView());
  applyPreset('auto');
  syncControls();
});
$('#clear-measure').addEventListener('click', forAll((v) => v.clearMeasurements()));
$('#toggle-overlay').addEventListener('click', () => {
  const on = !active.showOverlay;
  forAll((v) => (v.showOverlay = on))();
});
$('#toggle-tags').addEventListener('click', () => setTags(!tags.open));
$('#close-tags').addEventListener('click', () => setTags(false));
$('#save-png').addEventListener('click', async () => {
  const blob = state.mode === '3d' ? await three?.toBlob() : await active.toBlob();
  if (blob) download(blob, state.mode === '3d' ? '3d-view.png' : `image-${active.index + 1}.png`);
});

function setTags(open: boolean) {
  $('#tags-panel').hidden = !open;
  $('#app').classList.toggle('tags-open', open);
  tags.reset();
  syncControls();
}

const sliceInput = $<HTMLInputElement>('#slice');
sliceInput.addEventListener('input', () => active.setIndex(+sliceInput.value - 1));
$('#play').addEventListener('click', () => (active.playing ? active.stop() : active.play()));
$<HTMLSelectElement>('#fps').addEventListener('change', (e) => {
  const fps = +(e.target as HTMLSelectElement).value;
  [main, ...mpr.values()].forEach((v) => v.setFps(fps));
});

/** The DICOM file behind what is on screen, for the tag panel. */
function currentInstance(): Instance | null {
  const series = state.current;
  if (!series) return null;
  if (state.mode === '2d') return (main.source as SeriesSource | null)?.slice(main.index)?.inst ?? null;
  const k = mpr.get('k');
  return series.slices[Math.min(k?.index ?? 0, series.slices.length - 1)]?.inst ?? null;
}

function syncControls() {
  const has = !!state.current;
  const n = active.count;
  const is3d = state.mode === '3d';
  sliceInput.max = String(Math.max(1, n));
  sliceInput.value = String(active.index + 1);
  sliceInput.disabled = n < 2 || is3d;
  $('#slice-label').textContent = has && !is3d ? `${active.index + 1} / ${n}` : '–';
  $('#play').setAttribute('aria-pressed', String(active.playing));
  ($('#play') as HTMLButtonElement).disabled = n < 2 || is3d;
  ($('#fps') as HTMLSelectElement).disabled = is3d;
  $('#invert').setAttribute('aria-pressed', String(active.invert));
  $('#flip-h').setAttribute('aria-pressed', String(active.flipH));
  $('#flip-v').setAttribute('aria-pressed', String(active.flipV));
  $('#toggle-overlay').setAttribute('aria-pressed', String(active.showOverlay));
  $('#toggle-tags').setAttribute('aria-pressed', String(tags.open));
  document.querySelectorAll<HTMLButtonElement>('.toolbar button, .toolbar select').forEach((b) => {
    if (b.id !== 'clear-measure') b.disabled = !has;
  });
  ($('#clear-measure') as HTMLButtonElement).disabled = targets().every((v) => v.measurementCount === 0);
  const problem = volumeProblem(state.current);
  document.querySelectorAll<HTMLButtonElement>('[data-mode="mpr"], [data-mode="3d"]').forEach((b) => {
    b.disabled = !!problem;
    b.title = problem ?? (b.dataset.mode === 'mpr' ? 'Axial, coronal and sagittal views (X)' : '3D rendering and 3D model export (D)');
  });
  $('#empty').hidden = has;
  if (!has) showError(null);
  tags.show(currentInstance()?.ds ?? null);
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
  if (target.closest('input, select, textarea, dialog, .three-panel') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!state.current) return;
  const k = e.key;
  const handled = () => e.preventDefault();
  if (k === 'x') return void setMode(state.mode === 'mpr' ? '2d' : 'mpr');
  if (k === 'd') return void setMode(state.mode === '3d' ? '2d' : '3d');
  if (state.mode === '3d') return;
  const v = active;
  if (k === 'ArrowUp' || k === 'ArrowLeft') (v.step(-1), handled());
  else if (k === 'ArrowDown' || k === 'ArrowRight') (v.step(1), handled());
  else if (k === 'PageUp') (v.step(-10), handled());
  else if (k === 'PageDown') (v.step(10), handled());
  else if (k === 'Home') (v.setIndex(0), handled());
  else if (k === 'End') (v.setIndex(v.count - 1), handled());
  else if (k === ' ') (v.playing ? v.stop() : v.play(), handled());
  else if (/^[0-6]$/.test(k)) applyPreset(k);
  else if (k === 'w') setTool('window');
  else if (k === 'p') setTool('pan');
  else if (k === 'z') setTool('zoom');
  else if (k === 'm') setTool('measure');
  else if (k === 'c') setTool('crosshair');
  else if (k === 'g') setTool('grow');
  else if (k === 'b') setTool('box');
  else if (k === 'i') $('#invert').click();
  else if (k === 'r') $('#rotate').click();
  else if (k === 'h') $('#flip-h').click();
  else if (k === 'v') $('#flip-v').click();
  else if (k === 'o') $('#toggle-overlay').click();
  else if (k === 't') $('#toggle-tags').click();
  else if (k === 'Escape') $('#reset').click();
});

$('#app').dataset.mode = '2d';
syncControls();

// Handy for debugging and end-to-end tests.
Object.assign(window, {
  __app: {
    state,
    get viewport() { return active; },
    main,
    mpr,
    get three() { return three; },
    segPanel,
    addFiles,
    loadSample,
    setMode,
  },
});
