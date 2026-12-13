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
// The enrichment specs run against a second server of their own (see below): the port next to the first
const ENRICH_PORT = PORT + 1;
const enrichURL = `http://127.0.0.1:${ENRICH_PORT}`;
// and the workstation specs, which read the most, on a third
const WORKSTATION_PORT = PORT + 2;
const workstationURL = `http://127.0.0.1:${WORKSTATION_PORT}`;
// and the security regressions (e2e/security), which burst the limiter on purpose, on a fourth: nothing else shares its budget
const SECURITY_PORT = PORT + 3;
const securityURL = `http://127.0.0.1:${SECURITY_PORT}`;
// and the polish specs (the en-XA layout pass and the focus walk), which only read, on a fifth
const POLISH_PORT = PORT + 4;
const polishURL = `http://127.0.0.1:${POLISH_PORT}`;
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
  projects: [
    {
      name: 'chromium',
      testIgnore: /(enrichment|workstation(-polish|-edit)?|en-xa|focus-walk)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'workstation',
      testMatch: /workstation(-polish|-edit)?\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: workstationURL },
    },
    {
      name: 'security',
      testDir: './security',
      use: { ...devices['Desktop Chrome'], baseURL: securityURL },
    },
    {
      name: 'polish',
      testMatch: /(en-xa|focus-walk)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: polishURL },
    },
    {
      name: 'enrichment',
      testMatch: /enrichment\.spec\.ts/,
      // runs after the others (one worker): its own server and schemas, so it shares neither state nor read budget
      use: { ...devices['Desktop Chrome'], baseURL: enrichURL },
    },
  ],
  // Reads are limited to 300 a minute per address (server/security/rate-limit.ts) and the fixture has one address, so
  // specs that together read more than that failed at random when run in one go (a 429 "Too many requests" on whichever
  // came last). Each group below has its own server, its own schemas and so its own budget; they run one after another.
  webServer: [
    {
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
      },
    },
    {
      // enrichment is on here (the buttons show) but the dispatcher is off: a confirmed request is only queued, no job is
      // ever started and nothing reaches a workspace. Same database, other schemas and other port: the read budget
      // (300 a minute per person) and the data of the other specs are not touched by what these specs do.
      command: 'npm run dev',
      cwd: '..',
      url: `${enrichURL}/health`,
      reuseExistingServer: reuse,
      timeout: 120_000,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(ENRICH_PORT),
        LAKEBASE_APP_SCHEMA: 'enrich_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'enrich_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'enrich_e2e_results',
        ENRICHMENT_JOB_ID: '1',
        ENRICHMENT_DISPATCH: 'off',
      },
    },
    {
      command: 'npm run dev',
      cwd: '..',
      url: `${workstationURL}/health`,
      reuseExistingServer: reuse,
      timeout: 120_000,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(WORKSTATION_PORT),
        LAKEBASE_APP_SCHEMA: 'ws_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'ws_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'ws_e2e_results',
      },
    },
    {
      // QA-3: its own server and schemas, so the rate-limit burst and the role matrix touch nobody else's budget or data
      command: 'npm run dev',
      cwd: '..',
      url: `${securityURL}/health`,
      reuseExistingServer: reuse,
      timeout: 120_000,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(SECURITY_PORT),
        LAKEBASE_APP_SCHEMA: 'sec_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'sec_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'sec_e2e_results',
      },
    },
    {
      // read-only specs of FE-9: its own server, schemas and read budget, so walking every route twice in two
      // languages and two themes cannot starve the specs that write
      command: 'npm run dev',
      cwd: '..',
      url: `${polishURL}/health`,
      reuseExistingServer: reuse,
      timeout: 120_000,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(POLISH_PORT),
        LAKEBASE_APP_SCHEMA: 'polish_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'polish_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'polish_e2e_results',
      },
    },
  ],
});
