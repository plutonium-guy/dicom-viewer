import { expect, test } from '@playwright/test';
import dicomParser from 'dicom-parser';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { jpegLsFile, loadSample, openFiles, overlay, smallSeries, unsupportedFile, viewportCanvas, zipped } from './fixtures';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('empty state offers open and sample; tools start disabled', async ({ page }) => {
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#anonymize')).toBeDisabled();
  await expect(page.locator('[data-tool="measure"]')).toBeDisabled();
});

test('sample CT loads into a series with a thumbnail and overlay', async ({ page }) => {
  await loadSample(page);
  await expect(page.locator('#empty')).toBeHidden();
  await expect(page.locator('.study-patient')).toHaveText('PHANTOM HEAD');
  await expect(page.locator('.series-meta')).toContainText('96 images');
  await expect(overlay(page)).toContainText('W 80  L 40');
  await expect(page.locator('#slice-label')).toHaveText('48 / 96');
});

test('wheel, keys and slider move through slices', async ({ page }) => {
  await loadSample(page);
  const canvas = viewportCanvas(page);
  await canvas.hover();
  await page.mouse.wheel(0, 100);
  await expect(page.locator('#slice-label')).toHaveText('49 / 96');
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await expect(page.locator('#slice-label')).toHaveText('47 / 96');
  await canvas.focus();
  await page.keyboard.press('End');
  await expect(overlay(page)).toContainText('Im 96 / 96');
  await page.keyboard.press('PageUp');
  await expect(page.locator('#slice-label')).toHaveText('86 / 96');
  await page.locator('#slice').fill('5');
  await expect(overlay(page)).toContainText('Im 5 / 96');
});

test('presets, right-drag window/level, invert and reset', async ({ page }) => {
  await loadSample(page);
  await page.locator('#preset').selectOption({ label: 'Bone · 1800/400' });
  await expect(overlay(page)).toContainText('W 1800  L 400');
  await viewportCanvas(page).focus();
  await page.keyboard.press('2');
  await expect(overlay(page)).toContainText('W 1500  L -600');
  const box = (await viewportCanvas(page).boundingBox())!;
  await page.mouse.move(box.x + 300, box.y + 300);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(box.x + 400, box.y + 300, { steps: 4 });
  await page.mouse.up({ button: 'right' });
  await expect(overlay(page)).not.toContainText('W 1500  L -600');
  await page.keyboard.press('i');
  await expect(page.locator('#invert')).toHaveAttribute('aria-pressed', 'true');
  await expect(overlay(page)).toContainText('Inverted');
  await page.keyboard.press('Escape');
  await expect(overlay(page)).toContainText('W 80  L 40');
  await expect(page.locator('#invert')).toHaveAttribute('aria-pressed', 'false');
});

test('cursor readout shows Hounsfield units', async ({ page }) => {
  await loadSample(page);
  const box = (await viewportCanvas(page).boundingBox())!;
  // Top-left corner of the (centred, square) image: air outside the head.
  await page.mouse.move(box.x + box.width / 2 - box.height * 0.45, box.y + box.height * 0.05);
  await expect(overlay(page)).toContainText('-1000 HU');
});

test('measure tool draws a length in mm and can be cleared', async ({ page }) => {
  await loadSample(page);
  await page.locator('[data-tool="measure"]').click();
  const box = (await viewportCanvas(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 - 100, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const count = () => page.evaluate(() => (window as any).__app.viewport.measurementCount);
  expect(await count()).toBe(1);
  await expect(page.locator('#clear-measure')).toBeEnabled();
  await page.locator('#clear-measure').click();
  expect(await count()).toBe(0);
});

test('zoom with ctrl+wheel, rotate and flip', async ({ page }) => {
  await loadSample(page);
  await viewportCanvas(page).hover();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -300);
  await page.keyboard.up('Control');
  await expect(overlay(page)).not.toContainText('Zoom 100%');
  await page.locator('#rotate').click();
  expect(await page.evaluate(() => (window as any).__app.viewport.rotation)).toBe(1);
  await page.locator('#flip-h').click();
  await expect(page.locator('#flip-h')).toHaveAttribute('aria-pressed', 'true');
});

test('cine plays and pauses', async ({ page }) => {
  await loadSample(page);
  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#slice-label')).not.toHaveText('48 / 96');
  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
});

test('tag panel lists and searches tags', async ({ page }) => {
  await loadSample(page);
  await page.locator('#toggle-tags').click();
  await expect(page.locator('.tags-body tr').first()).toBeVisible();
  await page.locator('#tag-search').fill('patient name');
  const row = page.locator('.tags-body tr', { hasText: 'Patient Name' });
  await expect(row).toContainText('(0010,0010)');
  await expect(row).toContainText('PHANTOM^HEAD');
  await page.locator('#tag-search').fill('0009');
  await expect(page.locator('.tags-body tr', { hasText: 'Private creator' })).toContainText('DEMO VENDOR');
  await page.locator('#close-tags').click();
  await expect(page.locator('#tags-panel')).toBeHidden();
});

test('opens files, zips and skips non-DICOM; duplicates are ignored', async ({ page }) => {
  await openFiles(page, [...smallSeries(), { name: 'notes.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('hello'.repeat(100)) }]);
  await expect(page.locator('#toast')).toContainText('Opened 3 files · 1 skipped');
  await expect(page.locator('.series-meta')).toContainText('3 images');
  await openFiles(page, smallSeries());
  await expect(page.locator('#toast')).toContainText('already open');
  await page.locator('#clear-all').click();
  await expect(page.locator('#empty')).toBeVisible();
  await openFiles(page, [zipped(smallSeries())]);
  await expect(page.locator('#toast')).toContainText('Opened 3 files');
  await expect(page.locator('.series-meta')).toContainText('3 images');
});

test('JPEG-LS compressed images decode through WebAssembly', async ({ page }) => {
  await openFiles(page, [await jpegLsFile()]);
  await expect(overlay(page)).toContainText('Im 1 / 1');
  await expect(page.locator('#viewport-msg')).toBeHidden();
  const box = (await viewportCanvas(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(overlay(page)).toContainText(/\d+ HU/);
});

test('unsupported compression shows a message but tags still work', async ({ page }) => {
  await openFiles(page, [unsupportedFile()]);
  await expect(page.locator('#viewport-msg')).toContainText("Can't show this image");
  await page.locator('#toggle-tags').click();
  await page.locator('#tag-search').fill('transfer syntax');
  await expect(page.locator('.tags-body')).toContainText('1.2.840.10008.1.2.4.201');
});

test('anonymize & export downloads a de-identified zip', async ({ page }) => {
  await loadSample(page);
  await page.locator('#anonymize').click();
  await expect(page.locator('#export-dlg')).toBeVisible();
  await expect(page.locator('#scope-series')).toHaveText('(96 files)');
  await expect(page.locator('#burned-in')).toBeHidden();
  await page.locator('input[name="patientName"]').fill('CASE^ONE');
  await page.locator('select[name="dates"]').selectOption('remove');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-run').click()]);
  expect(download.suggestedFilename()).toMatch(/^anonymized-dicom-\d{8}\.zip$/);
  await expect(page.locator('#export-status')).toHaveText('Saved 96 files.');

  const entries = unzipSync(new Uint8Array(readFileSync((await download.path())!)));
  const names = Object.keys(entries);
  expect(names).toHaveLength(96);
  expect(names[0]).toMatch(/^anonymized\/S01_Axial_2\.4mm\/IM\d{4}\.dcm$/);
  const ds = dicomParser.parseDicom(entries[names[0]]);
  expect(ds.string('x00100010')).toBe('CASE^ONE');
  expect(ds.string('x00100020')).toBe('ANON-0001');
  expect(ds.string('x00080080')).toBeUndefined(); // institution
  expect(ds.string('x00081070')).toBeUndefined(); // operator
  expect(ds.elements.x00091001).toBeUndefined(); // private
  expect(ds.string('x00080020') ?? '').toBe(''); // dates removed
  expect(ds.string('x0020000d')).toMatch(/^2\.25\./);
  expect(ds.string('x00120062')).toBe('YES');
  await page.locator('#export-cancel').click();
  await expect(page.locator('#export-dlg')).toBeHidden();
});

test('PNG export downloads the current view', async ({ page }) => {
  await loadSample(page);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#save-png').click()]);
  expect(download.suggestedFilename()).toBe('image-48.png');
  const head = readFileSync((await download.path())!).subarray(1, 4).toString();
  expect(head).toBe('PNG');
});
