import { defineConfig, devices } from '@playwright/test';

/**
 * Runs the real app in offline fixture mode (README "Offline fixture mode"): a local Postgres seeded with the
 * synthetic catalog, no Databricks token. Postgres must already be listening (docker-compose.dev.yml locally, a
 * service container in CI); settings come from the BRICKFILL_FIXTURE_PG_* variables, never from a URL.
 *
 * `BRICKFILL_FIXTURE_RESET=1` drops and re-seeds the fixture schemas at every start, so a re-run starts from the same
 * data; `E2E_REUSE_SERVER=1` skips that and uses a dev server that is already up (its data is whatever it holds).
 *
 * This file lives in e2e/ (not in app/brickfill) because @playwright/test is installed only here: the app's own
 * package.json and lock, which Databricks Apps installs, stay untouched.
 */
// AppKit's dev server listens on 8000 unless DATABRICKS_APP_PORT says otherwise (E2E_PORT: a busy 8000 on a shared machine)
const PORT = Number(process.env.E2E_PORT ?? 8000);
const baseURL = `http://127.0.0.1:${PORT}`;
const reuse = process.env.E2E_REUSE_SERVER === '1';
// Outputs go to app/brickfill/build, which git, Prettier, ESLint and the bundle sync already ignore.
const OUT = '../build/e2e';

export default defineConfig({
  testDir: './specs',
  outputDir: `${OUT}/test-results`,
  // one server, one database: specs use disjoint products but run one after another
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { outputFolder: `${OUT}/playwright-report`, open: 'never' }]]
    : [['list']],
  use: {
    baseURL,
    locale: 'en-US',
    colorScheme: 'light',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    cwd: '..',
    url: `${baseURL}/health`,
    reuseExistingServer: reuse,
    timeout: 120_000,
    // the rest of the environment (BRICKFILL_FIXTURE_PG_*) is inherited
    env: {
      BRICKFILL_FIXTURE: '1',
      BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
      DATABRICKS_APP_PORT: String(PORT),
      // enrichment is on (the buttons show) but the dispatcher is off: a confirmed request is only queued, no job is ever
      // started and nothing here reaches a workspace
      ENRICHMENT_JOB_ID: '1',
      ENRICHMENT_DISPATCH: 'off',
    },
  },
});
