import { expect, test } from '@playwright/test';
import { jpegLsFile, openFiles, overlay } from './fixtures';

test('production build: CSP is set and WASM decoding still works under it', async ({ page }) => {
  const violations: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('/');
  await page.evaluate(() => document.addEventListener('securitypolicyviolation', (e) => ((window as any).__csp ??= []).push(e.violatedDirective)));
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("'wasm-unsafe-eval'");

  await openFiles(page, [await jpegLsFile()]);
  await expect(overlay(page)).toContainText('Im 1 / 1');
  await expect(page.locator('#viewport-msg')).toBeHidden();
  await page.locator('#toggle-tags').click(); // loads dcmjs lazily
  await expect(page.locator('.tags-body tr').first()).toBeVisible();
  violations.push(...((await page.evaluate(() => (window as any).__csp)) ?? []));
  expect(violations).toEqual([]);
  expect(errors).toEqual([]);
});

test('SEO: metadata, structured data, about page and sitemap', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/DICOM Viewer Online/);
  const meta = (sel: string) => page.locator(sel).getAttribute('content');
  expect((await meta('meta[name="description"]'))!.length).toBeGreaterThan(120);
  expect(await page.locator('link[rel="canonical"]').getAttribute('href')).toBe('https://plutonium-guy.github.io/dicom-viewer/');
  expect(await meta('meta[property="og:image"]')).toBe('https://plutonium-guy.github.io/dicom-viewer/og-image.png');
  const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!);
  expect(ld['@type']).toBe('WebApplication');

  expect((await request.get('/og-image.png')).ok()).toBe(true);
  expect((await request.get('/icons/icon-192.png')).ok()).toBe(true);
  const sitemap = await (await request.get('/sitemap.xml')).text();
  expect(sitemap).toContain('<loc>https://plutonium-guy.github.io/dicom-viewer/about/</loc>');

  await page.goto('/about/');
  await expect(page.locator('h1')).toContainText('Open DICOM files online');
  const faq = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!);
  expect(faq['@type']).toBe('FAQPage');
  await expect(page.locator('a.cta').first()).toHaveAttribute('href', '../');
});

test('production build: 3D rendering and the mesh worker run under the CSP', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('/');
  await page.locator('#sample').click();
  await page.locator('[data-mode="3d"]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__app.three?.renderer.frames ?? 0)).toBeGreaterThan(0);
  await page.locator('#mesh-step').selectOption('4');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#mesh-export').click()]);
  expect(download.suggestedFilename()).toMatch(/\.stl$/);
  await expect(page.locator('#mesh-status')).toContainText('triangles');
  expect(errors).toEqual([]);
});

test('production build: LiteMedSAM loads and runs under the CSP', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('/');
  await page.locator('#sample').click();
  await page.locator('[data-mode="mpr"]').click();
  await page.waitForFunction(() => (window as any).__app.mpr.get('k')?.source);
  await page.locator('[data-seg-tool="box"]').click();
  await page.locator('#box-propagate').uncheck();
  await page.locator('#model-load').click();
  await expect(page.locator('#model-state')).toContainText('Ready', { timeout: 90_000 });
  await page.evaluate(() => (window as any).__app.mpr.get('k').setIndex(53));
  const at = (x: number, y: number) => page.evaluate(([px, py]) => (window as any).__app.mpr.get('k').toClient({ x: px, y: py }), [x, y]);
  const a = await at(66, 158);
  const b = await at(98, 196);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#seg-status')).toContainText('Done: 1 slice', { timeout: 60_000 });
  expect(errors).toEqual([]);
});
