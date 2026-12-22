import { defineConfig } from '@playwright/test';

const deployed = process.env.JUSTUP_SMOKE_URL;
// Tests stay on this machine: the runner, its workers, the servers below and the browser. Only the checks of a deployed site
// go out.
const local = deployed ? null : await import('./tests/browser/stay-local.mjs');
local?.guardBrowsers();
// Playwright's automatic error-context markdown is independent of trace/media options.
if (deployed) process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
const port = Number(process.env.JUSTUP_TEST_PORT || '4183');
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an unprivileged JUSTUP_TEST_PORT.');
const baseURL = deployed || `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/browser',
  testMatch: deployed ? '**/deployed.spec.mjs' : '**/*.spec.mjs',
  testIgnore: deployed ? [] : ['**/deployed.spec.mjs'],
  // Test files run side by side; the tests of one file run in order.
  workers: process.env.CI ? 2 : 1,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  ...(local ? { globalTeardown: './tests/browser/stay-local.mjs' } : {}),
  use: {
    baseURL,
    browserName: 'chromium',
    launchOptions: local ? { args: [local.LOCAL_ONLY] } : {},
    locale: 'en-US',
    trace: deployed ? 'off' : 'retain-on-failure',
    screenshot: deployed ? 'off' : 'only-on-failure',
    video: 'off',
  },
  webServer: deployed ? undefined : [{
    command: `node node_modules/vite/bin/vite.js preview --config vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    stderr: 'ignore',
    timeout: 30_000,
  }, { command: "node tests/browser/public-server.mjs", url: `http://127.0.0.1:${process.env.JUSTUP_PUBLIC_TEST_PORT || 4207}/`, reuseExistingServer: false, timeout: 30_000 }],
});
