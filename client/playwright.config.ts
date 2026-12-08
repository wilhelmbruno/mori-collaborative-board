import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const serveScript = fileURLToPath(new URL('../scripts/serve-test.mjs', import.meta.url));

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  reporter: process.env.CI ? 'line' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:3100',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `node "${serveScript}"`,
    url: 'http://127.0.0.1:3100/healthz',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
