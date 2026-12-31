// @ts-check
// Playwright e2e suite imported from the retired hien-le-garden repo
// (tests/, last commit 5705cc1). Every /api/* call is mocked with
// page.route(), so a plain static server over the built dist/ is enough.
//   npm run build && npx playwright test
const { defineConfig } = require('@playwright/test');

const PORT = 4174;

module.exports = defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  webServer: {
    command: `python3 -m http.server ${PORT} --bind 127.0.0.1 --directory dist`,
    port: PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
  projects: [
    {
      name: 'v4',
      use: { baseURL: `http://127.0.0.1:${PORT}` },
      // clean-urls.spec.js needs _redirects rewrites, which a static server
      // does not honor; run it only against the real deployment (v4-live).
      testMatch: /^(?!.*[\\/]clean-urls\.spec\.js$).+\.spec\.js$/,
    },
    {
      name: 'v4-live',
      use: { baseURL: 'https://hien-le-garden-v4.pages.dev' },
      testMatch: /clean-urls\.spec\.js/,
    },
  ],
});
