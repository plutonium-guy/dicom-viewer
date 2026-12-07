import { defineConfig, devices } from '@playwright/test';

/** Runs against the production build (CSP on, real asset paths). Build first. */
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: /prod\.spec\.ts/,
  timeout: 30_000,
  reporter: 'list',
  use: { baseURL: 'http://localhost:5321', ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
  webServer: { command: 'npx vite preview --port 5321 --strictPort', url: 'http://localhost:5321', reuseExistingServer: false },
});
