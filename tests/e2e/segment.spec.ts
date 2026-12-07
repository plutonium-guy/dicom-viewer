import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { loadSample } from './fixtures';

/** Sample phantom: hyperdense lesion (72 HU, ~4.6 mL) and hypodense lesion (12 HU, ~1.6 mL). */
const HYPER = { slice: 32, x: 171.5, y: 166.4 };
const HYPO = { slice: 53, box: [66, 158, 98, 196] };

async function openMpr(page: Page, slice: number) {
  await loadSample(page);
  await page.locator('[data-mode="mpr"]').click();
  await expect(page.locator('#seg-panel')).toBeVisible();
  await page.waitForFunction(() => (window as any).__app.mpr.get('k')?.source);
  await page.evaluate((s) => (window as any).__app.mpr.get('k').setIndex(s), slice);
  await expect(page.locator('.mpr-cell[data-axis="k"] .overlay')).toContainText(`Im ${slice + 1} / 96`);
}

const client = (page: Page, x: number, y: number) =>
  page.evaluate(([px, py]) => (window as any).__app.mpr.get('k').toClient({ x: px, y: py }), [x, y]);

// The model test is CPU-heavy (WebAssembly in headless Chromium); keep this file's tests in one worker.
test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('region grow segments the lesion in 3D, with volume, hide, STL and delete', async ({ page }) => {
  await openMpr(page, HYPER.slice);
  await page.locator('[data-seg-tool="grow"]').click();
  await expect(page.locator('#grow-opts')).toBeVisible();
  await page.locator('#grow-tol').fill('20');
  await expect(page.locator('#grow-tol-value')).toHaveText('± 20 HU');
  const p = await client(page, HYPER.x, HYPER.y);
  await page.mouse.click(p.x, p.y);
  await expect(page.locator('#seg-status')).toContainText(/Grew [\d,]+ voxels/);
  const meta = page.locator('.seg-list li .seg-meta').first();
  await expect(meta).toContainText('Region grow');
  const ml = parseFloat((await meta.innerText()).split(' ')[0]);
  expect(ml).toBeGreaterThan(4.0); // analytic volume 4.64 mL
  expect(ml).toBeLessThan(5.4);

  const row = page.locator('.seg-list li').first();
  await row.locator('[data-act="toggle"]').click();
  await expect(row.locator('[data-act="toggle"]')).toHaveAttribute('aria-pressed', 'false');

  await row.locator('.seg-name').fill('Lesion A');
  await row.locator('.seg-name').press('Enter');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('.seg-list li [data-act="stl"]').first().click()]);
  expect(download.suggestedFilename()).toBe('Lesion_A.stl');
  const stl = readFileSync((await download.path())!);
  expect(new DataView(stl.buffer, stl.byteOffset).getUint32(80, true)).toBeGreaterThan(100);

  await page.locator('.seg-list li [data-act="delete"]').first().click();
  await expect(page.locator('.seg-list li')).toHaveCount(0);
});

test('a leaking region grow is rolled back with an explanation', async ({ page }) => {
  await openMpr(page, HYPER.slice);
  await page.locator('[data-seg-tool="grow"]').click();
  // Air outside the head is connected to most of the volume: a runaway fill.
  await page.locator('#grow-tol').fill('20');
  const p = await client(page, 4, 4);
  await page.mouse.click(p.x, p.y);
  await expect(page.locator('#seg-status')).toContainText('kept growing');
  await expect(page.locator('.seg-list li')).toHaveCount(0);
});

test('AI box (LiteMedSAM) outlines a lesion and follows it through slices', async ({ page }) => {
  test.setTimeout(120_000);
  await openMpr(page, HYPO.slice);
  await page.locator('[data-seg-tool="box"]').click();
  await expect(page.locator('#model-state')).toHaveText('Not loaded yet');
  const [x0, y0, x1, y1] = HYPO.box;
  const a = await client(page, x0, y0);
  const b = await client(page, x1, y1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('#seg-status')).toContainText(/Done: \d+ slices/, { timeout: 110_000 });
  await expect(page.locator('#model-state')).toContainText('Ready');
  const meta = page.locator('.seg-list li .seg-meta').first();
  await expect(meta).toContainText('LiteMedSAM');
  const ml = parseFloat((await meta.innerText()).split(' ')[0]);
  expect(ml).toBeGreaterThan(0.8); // analytic volume ~1.6 mL
  expect(ml).toBeLessThan(3.5);
  const slices = Number((await page.locator('#seg-status').innerText()).match(/Done: (\d+) slices/)![1]);
  expect(slices).toBeGreaterThan(1);
  expect(slices).toBeLessThan(10); // propagation stops where the lesion ends
});

test('segmentation tools only work in MPR', async ({ page }) => {
  await loadSample(page);
  await page.locator('#viewport canvas').focus();
  await page.keyboard.press('g');
  expect(await page.evaluate(() => (window as any).__app.main.tool)).toBe('window');
});
