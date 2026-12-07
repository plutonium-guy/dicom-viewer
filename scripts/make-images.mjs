// Renders public/og-image.png (1200×630) and the PNG app icons with Playwright.
// Usage: npx vite build && node scripts/make-images.mjs   (starts its own preview server)
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const PORT = 5330;
const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 2000));

try {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });

  // A real slice from the sample, rendered by the app itself.
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#sample');
  await page.waitForSelector('.series img[src]');
  await page.evaluate(() => {
    const v = window.__app.viewport;
    v.setIndex(14);
    v.showOverlay = false;
  });
  await page.waitForTimeout(300);
  const slice = await page.evaluate(() => window.__app.viewport.canvas.toDataURL('image/png'));

  const svg = readFileSync('public/icons/icon.svg', 'utf8');
  const card = `<!doctype html><html><body style="margin:0;width:1200px;height:630px;display:flex;background:#0b0e12;color:#e6edf3;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
    <div style="flex:1;padding:72px 0 0 72px">
      <div style="display:flex;align-items:center;gap:16px;font-size:30px;font-weight:700">
        <div style="width:56px;height:56px">${svg.replace('<svg', '<svg width="56" height="56"')}</div>DICOM Viewer
      </div>
      <h1 style="font-size:68px;line-height:1.04;letter-spacing:-0.03em;margin:44px 0 22px">View MRI &amp; CT<br>in your browser</h1>
      <p style="font-size:28px;color:#a9b6c2;margin:0 0 34px;max-width:560px">Window/level, measure, tags and anonymized export. Free.</p>
      <div style="display:inline-flex;align-items:center;gap:10px;padding:12px 20px;border-radius:999px;background:#10231f;border:1px solid #1d3d38;color:#8fe3d9;font-size:24px">
        <svg width="22" height="22" viewBox="0 0 24 24"><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3Z" fill="#8fe3d9"/></svg>
        Nothing is uploaded
      </div>
    </div>
    <div style="width:500px;height:630px;display:grid;place-items:center;background:#000">
      <img src="${slice}" style="width:480px;height:480px;object-fit:contain" />
    </div></body></html>`;
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.setContent(card);
  await page.screenshot({ path: 'public/og-image.png' });

  for (const size of [192, 512]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<body style="margin:0">${svg.replace('<svg', `<svg width="${size}" height="${size}"`)}</body>`);
    await page.screenshot({ path: `public/icons/icon-${size}.png`, omitBackground: true });
  }
  await browser.close();
  console.log('wrote public/og-image.png and public/icons/icon-{192,512}.png');
} finally {
  server.kill();
}
