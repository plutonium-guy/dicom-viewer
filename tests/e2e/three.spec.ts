import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { loadSample, openFiles, smallSeries } from './fixtures';

const cell = (page: Page, axis: string) => page.locator(`.mpr-cell[data-axis="${axis}"]`);

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('MPR shows axial, coronal and sagittal views and the crosshair links them', async ({ page }) => {
  await loadSample(page);
  await page.locator('[data-mode="mpr"]').click();
  await expect(cell(page, 'k').locator('.overlay')).toContainText('Axial');
  await expect(cell(page, 'j').locator('.overlay')).toContainText('Coronal');
  await expect(cell(page, 'i').locator('.overlay')).toContainText('Sagittal');
  await expect(cell(page, 'j').locator('.overlay')).toContainText('Im 129 / 256');
  await expect(page.locator('button[data-tool="crosshair"]')).toHaveAttribute('aria-pressed', 'true');

  // Click in the sagittal view: the axial view jumps to that height, the coronal to that depth.
  const box = (await cell(page, 'i').locator('canvas').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.25);
  await expect(cell(page, 'k').locator('.overlay')).not.toContainText('Im 48 / 96');
  const index = (axis: string) => page.evaluate((a) => (window as any).__app.mpr.get(a).index, axis);
  expect(await index('k')).toBeLessThan(47);

  // Scrolling the axial view moves its line in the others; window/level is shared.
  await cell(page, 'k').locator('canvas').hover();
  await page.mouse.wheel(0, 100);
  await page.locator('#preset').selectOption({ label: 'Bone · 1800/400' });
  for (const axis of ['k', 'j', 'i']) await expect(cell(page, axis).locator('.overlay')).toContainText('W 1800  L 400');

  await page.keyboard.press('x');
  await expect(page.locator('#viewport')).toBeVisible();
  await expect(page.locator('#mpr')).toBeHidden();
});

test('3D renders the volume and switches presets', async ({ page }) => {
  await loadSample(page);
  await page.locator('[data-mode="3d"]').click();
  await expect(page.locator('#three')).toBeVisible();
  await expect(page.locator('[data-preset="bone"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#iso-value')).toHaveText('300 HU');
  const frames = () => page.evaluate(() => (window as any).__app.three.renderer.frames);
  await expect.poll(frames).toBeGreaterThan(0);

  // Something other than background was drawn in the middle of the view.
  const lit = () =>
    page.evaluate(() => {
      const c = (window as any).__app.three.renderer.canvas as HTMLCanvasElement;
      const gl = c.getContext('webgl2')!;
      const px = new Uint8Array(4);
      gl.readPixels(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px[0] + px[1] + px[2];
    });
  await expect.poll(lit).toBeGreaterThan(200);

  for (const id of ['skin', 'tissue', 'mip']) {
    const before = await frames();
    await page.locator(`[data-preset="${id}"]`).click();
    await expect.poll(frames).toBeGreaterThan(before);
  }
  await expect(page.locator('#iso-label')).toHaveText('Level');

  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#save-png').click()]);
  expect(download.suggestedFilename()).toBe('3d-view.png');
});

test('exports a closed STL surface in millimetres', async ({ page }) => {
  await loadSample(page);
  await page.locator('[data-mode="3d"]').click();
  await page.locator('#mesh-step').selectOption('2');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#mesh-export').click()]);
  expect(download.suggestedFilename()).toBe('Axial_2.4mm-300.stl');
  await expect(page.locator('#mesh-status')).toContainText(/Saved [\d,]+ triangles/);
  const buf = readFileSync((await download.path())!);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tris = view.getUint32(80, true);
  expect(tris).toBeGreaterThan(5000);
  expect(buf.byteLength).toBe(84 + tris * 50);
  // Bounding box of the skull in mm: roughly 160 × 200 × 200.
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < tris; t++) {
    for (let v = 0; v < 3; v++) {
      for (let a = 0; a < 3; a++) {
        const x = view.getFloat32(84 + t * 50 + 12 + v * 12 + a * 4, true);
        min[a] = Math.min(min[a], x);
        max[a] = Math.max(max[a], x);
      }
    }
  }
  const size = max.map((m, a) => m - min[a]);
  expect(size[0]).toBeGreaterThan(140);
  expect(size[0]).toBeLessThan(180);
  expect(size[2]).toBeGreaterThan(170);
});

test('crop limits the exported model', async ({ page }) => {
  await loadSample(page);
  await page.locator('[data-mode="3d"]').click();
  await page.locator('#mesh-step').selectOption('3');
  const sizeOf = async () => {
    const [d] = await Promise.all([page.waitForEvent('download'), page.locator('#mesh-export').click()]);
    return readFileSync((await d.path())!).byteLength;
  };
  const full = await sizeOf();
  await page.locator('#crop input[data-axis="2"][data-end="1"]').fill('500');
  await expect(page.locator('#mesh-export')).toBeEnabled();
  const half = await sizeOf();
  expect(half).toBeLessThan(full * 0.8);
});

test('3D is unavailable for a single image, with the reason', async ({ page }) => {
  await openFiles(page, smallSeries().slice(0, 2));
  await expect(page.locator('[data-mode="3d"]')).toBeDisabled();
  await expect(page.locator('[data-mode="3d"]')).toHaveAttribute('title', /at least 3/);
});
