/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';

/** Public URL used in canonical links, social tags, structured data and the sitemap. */
const SITE_URL = (process.env.SITE_URL ?? 'https://plutonium-guy.github.io/dicom-viewer/').replace(/\/?$/, '/');
const PAGES = ['', 'about/'];

/**
 * Production-only Content Security Policy: no network access except this site, so DICOM data
 * cannot leave the browser. 'wasm-unsafe-eval' lets the JPEG-LS / JPEG 2000 decoders compile.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

/** Fills __SITE_URL__ in the HTML pages, adds the CSP to builds and emits sitemap.xml. */
function seo(): Plugin {
  let build = false;
  return {
    name: 'seo',
    configResolved(config) {
      build = config.command === 'build';
    },
    transformIndexHtml(html) {
      const out = html.replaceAll('__SITE_URL__', SITE_URL);
      return build ? out.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`) : out;
    },
    generateBundle() {
      const today = new Date().toISOString().slice(0, 10);
      const urls = PAGES.map((p) => `  <url><loc>${SITE_URL}${p}</loc><lastmod>${today}</lastmod></url>`).join('\n');
      this.emitFile({
        type: 'asset',
        fileName: 'sitemap.xml',
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
      });
    },
  };
}

// Relative base so the build works under https://<user>.github.io/<repo>/
export default defineConfig({
  base: './',
  plugins: [seo()],
  build: {
    target: 'es2022',
    // dcmjs (lazy-loaded for tags, export and the sample) is ~730 kB on its own.
    chunkSizeWarningLimit: 800,
    rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html'), about: resolve(import.meta.dirname, 'about/index.html') } },
  },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
