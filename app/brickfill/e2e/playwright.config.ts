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
// The specs that used to share the first server read about 4,100 times in 7 minutes there, and the budget ran out at
// random (a 429 on whichever came last; measured per spec by logging every limiter decision). Three more servers carry
// them now, grouped so that each group's peak stays far below the 300 reads a minute one person may make. A spec file not
// named in any group (a new spec) runs on the first server, with routes.spec.ts.
const IMAGES_PORT = PORT + 5;
const imagesURL = `http://127.0.0.1:${IMAGES_PORT}`;
const GALLERY_PORT = PORT + 6;
const galleryURL = `http://127.0.0.1:${GALLERY_PORT}`;
const BATCH_PORT = PORT + 7;
const batchURL = `http://127.0.0.1:${BATCH_PORT}`;
const GROUPS = {
  images: ['images', 'rules', 'catalog', 'team-audit', 'smoke'],
  gallery: ['images', 'csp', 'catalog-url', 'critical-paths'],
  batch: ['batch-switch', 'batch', 'zz-batch-release', 'surfaces'],
} as const;
const OWN_SERVER = ['enrichment', 'workstation', 'workstation-polish', 'workstation-edit', 'en-xa', 'focus-walk'];
const files = (names: readonly string[]) => new RegExp(`(^|/)(${names.join('|')})\\.spec\\.ts$`);
// images.spec.ts alone reads about 440 times in 30 seconds, more than one budget holds, so its last three describe blocks
// (the Catalog gallery, the gates and the phone checks) run on the gallery server. Playwright matches `grep` against
// "<project> <file> <describe> <test>", so this names only images.spec.ts: every test of it runs exactly once, in one of the
// two projects, and a new describe block stays with the first half.
const IMAGES_SECOND_HALF = /images\.spec\.ts (the Catalog gallery|gates of the Images step|on a phone) /;
const NOT_IMAGES_OR_SECOND_HALF = new RegExp(`^(?!.*images\\.spec\\.ts )|${IMAGES_SECOND_HALF.source}`);
const SERVER_START_MS = 180_000; // eight servers start together; on a 4-core runner that takes longer than with three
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
      testIgnore: files([...OWN_SERVER, ...GROUPS.images, ...GROUPS.gallery, ...GROUPS.batch]),
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'images',
      testMatch: files(GROUPS.images),
      grepInvert: IMAGES_SECOND_HALF,
      use: { ...devices['Desktop Chrome'], baseURL: imagesURL },
    },
    {
      name: 'gallery',
      testMatch: files(GROUPS.gallery),
      grep: NOT_IMAGES_OR_SECOND_HALF,
      use: { ...devices['Desktop Chrome'], baseURL: galleryURL },
    },
    {
      name: 'batch',
      testMatch: files(GROUPS.batch),
      use: { ...devices['Desktop Chrome'], baseURL: batchURL },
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
  // Reads are limited to 300 a minute per person (server/security/rate-limit.ts; in fixture mode per X-Dev-User), so
  // specs that together read more than that failed at random when run in one go (a 429 "Too many requests" on whichever
  // came last). Each project has its own server, its own schemas and so its own budget; they run one after another.
  webServer: [
    {
      command: 'npm run dev',
      cwd: '..',
      url: `${baseURL}/health`,
      reuseExistingServer: reuse,
      timeout: SERVER_START_MS,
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
      timeout: SERVER_START_MS,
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
      timeout: SERVER_START_MS,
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
      timeout: SERVER_START_MS,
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
      timeout: SERVER_START_MS,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(POLISH_PORT),
        LAKEBASE_APP_SCHEMA: 'polish_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'polish_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'polish_e2e_results',
      },
    },
    {
      // the first half of images.spec.ts and the Rules, Catalog, Team and Audit specs
      command: 'npm run dev',
      cwd: '..',
      url: `${imagesURL}/health`,
      reuseExistingServer: reuse,
      timeout: SERVER_START_MS,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(IMAGES_PORT),
        LAKEBASE_APP_SCHEMA: 'images_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'images_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'images_e2e_results',
      },
    },
    {
      // the second half of images.spec.ts (gallery, gates, phone), CSP, catalog URL, critical paths
      command: 'npm run dev',
      cwd: '..',
      url: `${galleryURL}/health`,
      reuseExistingServer: reuse,
      timeout: SERVER_START_MS,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(GALLERY_PORT),
        LAKEBASE_APP_SCHEMA: 'gallery_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'gallery_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'gallery_e2e_results',
      },
    },
    {
      // guarded batch approval (zz-batch-release still runs last of its group) and surfaces
      command: 'npm run dev',
      cwd: '..',
      url: `${batchURL}/health`,
      reuseExistingServer: reuse,
      timeout: SERVER_START_MS,
      env: {
        BRICKFILL_FIXTURE: '1',
        BRICKFILL_FIXTURE_RESET: reuse ? '0' : '1',
        DATABRICKS_APP_PORT: String(BATCH_PORT),
        LAKEBASE_APP_SCHEMA: 'batch_e2e_app',
        LAKEBASE_SYNC_SCHEMA: 'batch_e2e_serving',
        LAKEBASE_RESULTS_SCHEMA: 'batch_e2e_results',
      },
    },
  ],
});
