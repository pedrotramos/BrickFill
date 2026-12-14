import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz, type Authz } from '../authz';
import { recordingAppkit, runChain, type Method, type RecordedRoute } from '../authz/test-harness';
import { runMigrations } from '../db/migrate';
import type { EnrichmentConfig, EnrichmentRun, JobRunner } from '../enrichment-job';
import { setupEnrichmentRoutes, type EnrichmentModule } from '../routes/enrichment-routes';
import { setupMeRoutes } from '../routes/me-routes';
import { refreshEventLog } from './events';

/**
 * BE-7 on a real Postgres: the plan, the queue API, the dispatcher, the reconciler and the runs API against the real
 * tables of 030_runs. Runs when BRICKFILL_TEST_PG=1 with discrete BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/
 * _PASSWORD (a throwaway database; never a URL). No Jobs API, no Firecrawl, no model: the job runner is a fake and
 * the clock is injected.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');
const fixtureSql = join(__dirname, '..', '..', '..', '..', 'scripts', 'dev-fixtures', 'sql');

const as = (email: string, id = email) => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const RUI = as('rui@x.com'); // default roles: REVIEWER + REQUESTER
const ANA = as('ana@x.com'); // ADMIN
const REV = as('rev@x.com'); // REVIEWER only (a member)

// the bodies are read loosely: each assertion names the fields it cares about
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

// keys are built, not written, so a secret scanner has no literal to take for one
const idem = (name: string) => `${name}-${'0'.repeat(4)}`;

const E = (n: number) => `78900000000${String(n).padStart(2, '0')}`;
const NEW1 = E(11);
const NEW2 = E(12);
const AWAITING = E(13);
const APPROVED = E(14);
const INACTIVE = E(15);
const UNKNOWN = E(99);
const bulk = (from: number, count: number) => Array.from({ length: count }, (_, i) => E(from + i));

class FakeRunner implements JobRunner {
  started: { jobId: number; parameters: Record<string, string> }[] = [];
  cancelled: number[] = [];
  failStart: Error | null = null;
  activeRuns: number[] = [];
  runs = new Map<number, EnrichmentRun>();
  failRun = new Set<number>();
  /** Every Jobs API call, in order: `start`, `run:<id>` (the read-only getRun), `active`, `cancel:<id>`. */
  calls: string[] = [];
  next = 7000;
  async start(jobId: number, parameters: Record<string, string>) {
    this.calls.push('start');
    if (this.failStart) throw this.failStart;
    this.started.push({ jobId, parameters });
    const id = this.next++;
    this.activeRuns.push(id); // a run that was just started is active in the Jobs API
    return id;
  }
  async run(runId: number) {
    this.calls.push(`run:${runId}`);
    if (this.failRun.has(runId)) throw new Error('Jobs API down');
    const known = this.runs.get(runId);
    if (!known) throw new Error(`no run ${runId}`);
    return known;
  }
  async active() {
    this.calls.push('active');
    return this.activeRuns;
  }
  async cancel(runId: number) {
    this.calls.push(`cancel:${runId}`);
    this.cancelled.push(runId);
  }
}
const run = (state: EnrichmentRun['state']): EnrichmentRun => ({ state, url: null, message: null });

describe.skipIf(!enabled)('enrichment plan, queue API, dispatcher, reconciler and runs on Postgres', () => {
  const tag = `bfq_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  const R = schemas.results.sql;
  const V = schemas.serving.sql;
  let pool: pg.Pool;
  let clock = new Date('2026-12-10T15:00:00Z').getTime();
  let authz: Authz;
  let runner: FakeRunner;
  let module_: EnrichmentModule;
  let routes: RecordedRoute[];
  let config: EnrichmentConfig;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const env: NodeJS.ProcessEnv = {
    LAKEBASE_APP_SCHEMA: schemas.app.name,
    LAKEBASE_RESULTS_SCHEMA: schemas.results.name,
    LAKEBASE_SYNC_SCHEMA: schemas.serving.name,
    APP_ADMINS: 'ana@x.com',
    TIMEZONE_ID: 'America/Sao_Paulo',
    DATABRICKS_HOST: 'https://workspace.example.net',
  };

  async function mount(extra: Partial<NodeJS.ProcessEnv> = {}, jobId: number | null = 55, collectDefault = true) {
    const merged = { ...env, ...extra };
    authz = createAuthz({ db: pool, schema: A, env: merged, now: () => clock });
    installAuthz(authz);
    await authz.bootstrap();
    runner = new FakeRunner();
    config = { jobId, maxProducts: 25 };
    const recorded = recordingAppkit({ query: (t: string, p?: unknown[]) => pool.query(t, p), pool });
    module_ = await setupEnrichmentRoutes(recorded.appkit as never, config, jobId === null ? null : runner, {
      env: merged,
      now: () => new Date(clock),
      authz,
      startWorker: false,
      collectDefault,
    });
    routes = recorded.routes;
  }

  async function call(method: Method, path: string, headers: Record<string, string>, body?: unknown, query = {}) {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return runChain(route.handlers, { headers, body, query });
  }
  async function callWith(
    method: Method,
    path: string,
    params: Record<string, string>,
    headers: Record<string, string>,
    body?: unknown,
    query = {}
  ) {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return runChain(route.handlers, { headers, body, query, params });
  }
  const post = (path: string, headers: Record<string, string>, body?: unknown) => call('post', path, headers, body);
  const get = (path: string, headers: Record<string, string>, query = {}) =>
    call('get', path, headers, undefined, query);

  const plan = async (headers: Record<string, string>, body: unknown) => post('/api/enrichment/plan', headers, body);
  const confirm = (headers: Record<string, string>, planId: string, key = `key-${randomBytes(6).toString('hex')}`) =>
    post('/api/enrichment/requests', headers, { planId, idempotencyKey: key, collectImages: true });

  /** Plans and confirms in one go; returns the request body. */
  async function enqueue(eans: string[], headers = RUI, collectImages = true) {
    const planned = await plan(headers, { eans });
    expect(planned.status).toBe(200);
    const reply = await post('/api/enrichment/requests', headers, {
      planId: planned.body!.planId,
      idempotencyKey: `k-${randomBytes(6).toString('hex')}`,
      collectImages,
    });
    expect(reply.status).toBe(202);
    return reply.body as { requestId: string; items: { ean: string }[] };
  }

  const item = async (requestId: number | string, ean: string, state: string, extra: Record<string, unknown> = {}) => {
    const columns = ['request_id', 'ean', 'state', ...Object.keys(extra)];
    const values = [requestId, ean, state, ...Object.values(extra)];
    return (
      await rows(
        `INSERT INTO ${A}.work_item (${columns.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING id`,
        values
      )
    )[0]!.id as number;
  };
  const request = async (requestedBy = 'rui@x.com', extra: Record<string, unknown> = {}) => {
    const columns = ['product_eans', 'requested_by', 'requested_by_id', ...Object.keys(extra)];
    const values = [[], requestedBy, requestedBy, ...Object.values(extra)];
    return (
      await rows(
        `INSERT INTO ${A}.enrichment_request (${columns.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING id`,
        values
      )
    )[0]!.id as number;
  };
  const states = async (...eans: string[]) =>
    Object.fromEntries(
      (
        await rows(`SELECT ean, state, error_code FROM ${A}.work_item WHERE ean = ANY($1) ORDER BY ean, id`, [eans])
      ).map((r) => [r.ean, r.error_code ? `${r.state}:${r.error_code}` : r.state])
    );

  async function reset() {
    await pool.query(`TRUNCATE ${A}.work_item, ${A}.enrichment_request CASCADE`);
    await pool.query(`DELETE FROM ${A}.team_member`);
    await pool.query(`DELETE FROM ${A}.app_limit`);
    await pool.query(`DROP TABLE IF EXISTS ${R}.product_signal`);
    await pool.query(`TRUNCATE ${R}.product_enrichment`);
    await pool.query(`DELETE FROM ${A}.product_review`);
    clock = new Date('2026-12-10T15:00:00Z').getTime();
  }

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 8,
    });
    const render = (file: string) =>
      readFileSync(join(fixtureSql, file), 'utf8')
        .replace(/\{\{app\}\}/g, A)
        .replace(/\{\{results\}\}/g, R)
        .replace(/\{\{serving\}\}/g, V);
    await pool.query(render('serving_baseline.sql'));
    await pool.query(render('results_baseline.sql'));
    await runMigrations(pool, { directory: migrationsDir, schemas });
    const product = (ean: string, extra: Record<string, unknown> = {}) =>
      pool.query(
        `INSERT INTO ${V}.products (gtin, product_id, title, department_id, department, category_id, category, subcategory_id, subcategory, is_active)
         VALUES ($1, $2, $3, 'd1', 'Dept', $4, $5, 's1', 'Sub', $6)`,
        [ean, `p-${ean}`, `Title ${ean}`, extra.categoryId ?? 'c1', extra.category ?? 'Cat A', extra.active ?? true]
      );
    for (const ean of [NEW1, NEW2, AWAITING, APPROVED]) await product(ean);
    await product(INACTIVE, { active: false });
    for (const ean of bulk(21, 12)) await product(ean, { categoryId: 'c9', category: 'Cat X' });
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${R}, ${V} CASCADE`);
    await pool.end();
  });
  beforeEach(async () => {
    await reset();
    await pool.query(
      `INSERT INTO ${R}.product_enrichment (ean, run_id, status, created_at) VALUES ($1, 'r1', 'DONE', '2026-12-01T10:00:00'), ($2, 'r1', 'DONE', '2026-12-01T10:00:00')`,
      [AWAITING, APPROVED]
    );
    await pool.query(
      `INSERT INTO ${A}.product_review (product_ean, status, updated_by, updated_at, run_id, ever_approved_at)
       VALUES ($1, 'APPROVED', 'rev@x.com', '2026-12-02T10:00:00Z', 'r1', '2026-12-02T10:00:00Z')`,
      [APPROVED]
    );
    await mount();
  });

  describe('POST /api/enrichment/plan', () => {
    it('sorts the products of the request into willRun, reopens and skipped with the reason', async () => {
      const open = await request('someone@x.com');
      await item(open, NEW2, 'QUEUED');
      const reply = await plan(RUI, { eans: [NEW1, AWAITING, APPROVED, INACTIVE, UNKNOWN, NEW2] });
      expect(reply.status).toBe(200);
      const body = reply.body as Loose;
      expect(body.willRun.map((p: Loose) => p.ean)).toEqual([NEW1]);
      expect(body.reopens.map((p: Loose) => [p.ean, p.fromState])).toEqual([
        [AWAITING, 'AWAITING_REVIEW'],
        [APPROVED, 'APPROVED'],
      ]);
      expect(body.skipped.map((p: Loose) => [p.ean, p.reason])).toEqual([
        [INACTIVE, 'INACTIVE'],
        [UNKNOWN, 'NOT_FOUND'],
        [NEW2, 'ALREADY_OPEN'],
      ]);
      expect(body.planId).toMatch(/^[0-9a-f-]{36}$/);
      expect(Date.parse(body.expiresAt) - clock).toBe(10 * 60_000);
      expect(body.estimate).toMatchObject({ creditsMin: 15, creditsMedian: 24, creditsMax: 30, basis: 'DEFAULT' });
      expect(body.limits).toMatchObject({ userUsed: 0, userLimit: null, workspaceBudget: null });
      expect(body.rules).toMatchObject({ instructionsVersion: null });
      expect(body.images).toEqual({ collectDefault: true });
    });

    it('is a dry run: no request, no item, no audit row, no call to the job', async () => {
      await plan(RUI, { eans: [NEW1, NEW2] });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(0);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item`))[0]!.n).toBe(0);
      expect(runner.started).toEqual([]);
    });

    it('answers a scope: the products of a category that were never enriched, at most the request cap', async () => {
      const reply = await plan(RUI, { scope: { kind: 'CATEGORY_GAP', category: 'Cat X' } });
      expect(reply.status).toBe(200);
      expect((reply.body!.willRun as unknown[]).length).toBe(12);
      const empty = await plan(RUI, { scope: { kind: 'CATEGORY_GAP', category: 'No such category' } });
      expect(empty.body).toMatchObject({ willRun: [], reopens: [], skipped: [] });
      const capped = await plan(RUI, { scope: { kind: 'CATEGORY_GAP', category: 'Cat A' } });
      expect((capped.body!.willRun as unknown[]).length).toBe(2); // NEW1, NEW2 (the rest is enriched or inactive)
    });

    it('answers {scope:{eans}} like {eans}', async () => {
      const reply = await plan(RUI, { scope: { eans: [NEW1] } });
      expect((reply.body!.willRun as { ean: string }[]).map((p) => p.ean)).toEqual([NEW1]);
    });

    it('TOP_IMPACT needs the impact signals: 400 SIGNALS_UNAVAILABLE without them, the best n with them', async () => {
      const without = await plan(RUI, { scope: { kind: 'TOP_IMPACT', n: 2 } });
      expect(without.status).toBe(400);
      expect(without.body).toMatchObject({ code: 'SIGNALS_UNAVAILABLE' });
      await pool.query(
        `CREATE TABLE ${R}.product_signal (product_id TEXT, ean TEXT, impact_pct SMALLINT, metric TEXT, signal_date DATE)`
      );
      await pool.query(
        `INSERT INTO ${R}.product_signal (product_id, ean, impact_pct, metric) VALUES
         ('a', $1, 40, 'sales'), ('b', $2, 90, 'sales'), ('c', $3, 10, 'sales'), ('d', $4, 99, 'sales')`,
        [NEW1, NEW2, E(21), AWAITING] // AWAITING is already enriched: not a gap
      );
      const reply = await plan(RUI, { scope: { kind: 'TOP_IMPACT', n: 2 } });
      expect(reply.status).toBe(200);
      const willRun = reply.body!.willRun as { ean: string; priority: number }[];
      expect(willRun.map((p) => [p.ean, p.priority])).toEqual([
        [NEW2, 90],
        [NEW1, 40],
      ]);
    });

    it('refuses hostile or malformed input with a 400 and a code, never a 500', async () => {
      const bad: [unknown, string][] = [
        [{}, 'INVALID_EAN'],
        [{ eans: [] }, 'INVALID_EAN'],
        [{ eans: ['abc'] }, 'INVALID_EAN'],
        [{ eans: 'x' }, 'INVALID_EAN'],
        [{ eans: [NEW1, { $ne: 1 }] }, 'INVALID_EAN'],
        [{ eans: bulk(21, 26) }, 'ENRICHMENT_TOO_MANY'],
        [{ eans: [NEW1], scope: { kind: 'TOP_IMPACT', n: 1 } }, 'INVALID_PLAN'],
        [{ scope: { kind: 'EVERYTHING' } }, 'INVALID_PLAN'],
        [{ scope: { kind: 'TOP_IMPACT', n: 0 } }, 'INVALID_PLAN'],
        [{ scope: { kind: 'TOP_IMPACT', n: 1.5 } }, 'INVALID_PLAN'],
        [{ scope: { kind: 'TOP_IMPACT', n: 26 } }, 'ENRICHMENT_TOO_MANY'],
        [{ scope: { kind: 'CATEGORY_GAP' } }, 'INVALID_PLAN'],
        [{ scope: { kind: 'CATEGORY_GAP', category: 'x'.repeat(300) } }, 'INVALID_PLAN'],
        [{ scope: 'all' }, 'INVALID_PLAN'],
        [null, 'INVALID_EAN'],
      ];
      for (const [body, code] of bad) {
        const reply = await plan(RUI, body);
        expect(reply.status, JSON.stringify(body)).toBe(400);
        expect(reply.body, JSON.stringify(body)).toMatchObject({ code });
      }
    });

    it('treats a SQL-looking category as plain text', async () => {
      const reply = await plan(RUI, { scope: { kind: 'CATEGORY_GAP', category: `x' OR '1'='1` } });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ willRun: [] });
    });

    it('needs a signed-in requester: 401 without identity, 403 for a reviewer-only member', async () => {
      expect((await plan({}, { eans: [NEW1] })).status).toBe(401);
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('rev@x.com', '{REVIEWER}', 'm')`
      );
      authz.invalidate();
      expect((await plan(REV, { eans: [NEW1] })).status).toBe(403);
    });
  });

  describe('limits and budget, with an injected clock', () => {
    const memberLimit = async (limit: number | null, email = 'rui@x.com') => {
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, daily_product_limit, updated_by) VALUES ($1, '{REVIEWER,REQUESTER}', $2, 'm')
         ON CONFLICT (email) DO UPDATE SET daily_product_limit = $2`,
        [email, limit]
      );
      authz.invalidate();
    };
    const workspace = async (values: { daily?: number | null; monthly?: number | null }) => {
      await pool.query(
        `UPDATE ${A}.app_limit SET default_daily_product_limit = $1, monthly_credit_budget = $2 WHERE id = 1`,
        [values.daily ?? null, values.monthly ?? null]
      );
      authz.invalidate();
    };

    it('counts the products a person asked for since local midnight, once each, not the cancelled, from both tables', async () => {
      await memberLimit(5);
      const r1 = await request('rui@x.com');
      await item(r1, E(21), 'SUCCEEDED', { created_at: '2026-12-10T03:01:00Z' }); // 00:01 local: counts
      await item(r1, E(22), 'FAILED', { created_at: '2026-12-10T12:00:00Z' }); // counts
      await item(r1, E(23), 'CANCELLED', { created_at: '2026-12-10T12:00:00Z' }); // does not
      await item(r1, E(24), 'SUCCEEDED', { created_at: '2026-12-10T02:59:00Z' }); // 23:59 yesterday: does not
      const other = await request('someone@x.com');
      await item(other, E(25), 'QUEUED', { created_at: '2026-12-10T12:00:00Z' }); // somebody else
      // a request of the previous release: no items, products in the array
      await pool.query(
        `INSERT INTO ${A}.enrichment_request (run_id, product_eans, requested_by, requested_by_id, requested_at, state)
         VALUES (1, '{${E(26)},${E(22)}}', 'rui@x.com', 'rui@x.com', '2026-12-10T13:00:00Z', 'SUCCEEDED')`
      ); // E(22) is counted once overall
      const reply = await plan(RUI, { eans: [NEW1, NEW2, AWAITING] });
      // used = E21, E22, E26 = 3; limit 5 -> room for 2
      expect(reply.body!.limits).toMatchObject({ userUsed: 3, userLimit: 5, userRemaining: 2 });
      expect((reply.body!.willRun as unknown[]).length + (reply.body!.reopens as unknown[]).length).toBe(2);
      expect(reply.body!.skipped).toEqual([expect.objectContaining({ ean: AWAITING, reason: 'USER_LIMIT' })]);
    });

    describe('/api/me and the plan count the same, whatever the rows look like', () => {
      const me = async () => {
        const recorded = recordingAppkit({ query: (t: string, p?: unknown[]) => pool.query(t, p), pool });
        setupMeRoutes(recorded.appkit as never, authz, { env, now: () => new Date(clock) });
        const route = recorded.routes.find((r) => r.path === '/api/me')!;
        return (await runChain(route.handlers, { headers: RUI })).body as Loose;
      };
      const legacy = (eans: string[]) =>
        pool.query(
          `INSERT INTO ${A}.enrichment_request (run_id, product_eans, requested_by, requested_by_id, requested_at, state)
           VALUES (1, $1::text[], 'rui@x.com', 'rui@x.com', '2026-12-10T13:00:00Z', 'SUCCEEDED')`,
          [eans]
        );
      const queued = async (eans: string[]) => {
        const r = await request('rui@x.com');
        for (const ean of eans) await item(r, ean, 'SUCCEEDED', { created_at: '2026-12-10T12:00:00Z' });
      };
      const cases: [string, () => Promise<void>, number][] = [
        ['legacy rows only', async () => void (await legacy([E(21), E(22)])), 2],
        ['work items only', () => queued([E(21), E(22), E(23)]), 3],
        [
          'both, with a product in each',
          async () => {
            await queued([E(21), E(22)]);
            await legacy([E(22), E(23)]);
          },
          3,
        ],
      ];
      for (const [label, seed, expected] of cases) {
        it(label, async () => {
          await seed();
          const planned = await plan(RUI, { eans: [NEW1] });
          expect(planned.body!.limits).toMatchObject({ userUsed: expected });
          expect((await me()).limits).toMatchObject({ usedToday: expected });
        });
      }
    });

    it('starts again at the next local midnight', async () => {
      await memberLimit(1);
      const r = await request('rui@x.com');
      await item(r, E(21), 'SUCCEEDED', { created_at: '2026-12-10T12:00:00Z' });
      expect((await plan(RUI, { eans: [NEW1] })).body!.skipped).toEqual([
        expect.objectContaining({ reason: 'USER_LIMIT' }),
      ]);
      clock = new Date('2026-12-11T03:00:00Z').getTime(); // 00:00 on the 11th in São Paulo
      const next = await plan(RUI, { eans: [NEW1] });
      expect(next.body!.skipped).toEqual([]);
      expect(next.body!.limits).toMatchObject({ userUsed: 0 });
    });

    it('a member without a limit gets the workspace default; a member limit wins over it', async () => {
      await workspace({ daily: 1 });
      expect((await plan(RUI, { eans: [NEW1, NEW2] })).body!.limits).toMatchObject({ userLimit: 1 });
      await memberLimit(2);
      const reply = await plan(RUI, { eans: [NEW1, NEW2] });
      expect(reply.body!.limits).toMatchObject({ userLimit: 2 });
      expect(reply.body!.skipped).toEqual([]);
    });

    it('stops at the monthly budget: finished credits of the month plus open reservations plus this plan', async () => {
      await workspace({ monthly: 40 });
      const done = await request('someone@x.com');
      for (const [i, finished] of ['2026-12-03T10:00:00Z', '2026-12-04T10:00:00Z', '2026-12-05T10:00:00Z'].entries()) {
        await item(done, E(30 + i), 'SUCCEEDED', { credits_actual: 8, finished_at: finished });
      }
      // finished in November (02:59Z on Dec 1 is still Nov 30 in São Paulo): not this month
      await item(done, E(33), 'SUCCEEDED', { credits_actual: 8, finished_at: '2026-12-01T02:59:00Z' });
      await item(done, E(34), 'QUEUED', { reserved_credits: 8 }); // open: reserved
      // used = 24 + 8 = 32, reservation = median 8 -> one fits (40), the second does not
      const reply = await plan(RUI, { eans: [NEW1, NEW2] });
      expect((reply.body!.willRun as unknown[]).length).toBe(1);
      expect(reply.body!.skipped).toEqual([expect.objectContaining({ ean: NEW2, reason: 'BUDGET' })]);
      expect(reply.body!.limits).toMatchObject({ workspaceUsed: 32, workspaceBudget: 40 });
    });

    it('moves to the new month on the first local day of the month', async () => {
      await workspace({ monthly: 8 });
      const done = await request('someone@x.com');
      await item(done, E(30), 'SUCCEEDED', { credits_actual: 8, finished_at: '2026-12-03T10:00:00Z' });
      expect((await plan(RUI, { eans: [NEW1] })).body!.skipped).toEqual([
        expect.objectContaining({ reason: 'BUDGET' }),
      ]);
      clock = new Date('2027-01-01T03:00:00Z').getTime();
      expect((await plan(RUI, { eans: [NEW1] })).body!.skipped).toEqual([]);
    });

    it('takes the reservation and the range from the last 200 finished items, and tolerates items without credits', async () => {
      const done = await request('someone@x.com');
      for (let i = 0; i < 205; i += 1) {
        await item(done, `8000000000${String(i).padStart(3, '0')}`, 'SUCCEEDED', {
          credits_actual: i < 5 ? 100 : 3 + (i % 5), // the oldest 5 (outside the last 200) are expensive
          finished_at: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 60_000).toISOString(),
        });
      }
      const reply = await plan(RUI, { eans: [NEW1, NEW2] });
      const estimate = reply.body!.estimate as Loose;
      expect(estimate.basis).toBe('HISTORY');
      expect(estimate.sampleSize).toBe(200);
      expect(estimate.perProduct.median).toBe(5); // values 3..7 evenly -> median 5
      expect(estimate.perProduct.max).toBeLessThanOrEqual(7);
      expect(estimate.perProduct.min).toBeGreaterThanOrEqual(3);
      expect(estimate.creditsMedian).toBe(10);

      await pool.query(`UPDATE ${A}.work_item SET credits_actual = NULL`); // the job collects none
      const none = await plan(RUI, { eans: [NEW1] });
      expect(none.status).toBe(200);
      expect(none.body!.estimate).toMatchObject({ basis: 'DEFAULT', creditsMedian: 8 });
    });

    it('reports the rules the run will apply: the instructions version and the template of the category', async () => {
      await pool.query(
        `INSERT INTO ${A}.agent_instruction_version (body, active, created_by, created_by_id) VALUES ('be brief', TRUE, 'm', 'm')`
      );
      await pool.query(
        `INSERT INTO ${A}.category_template (id, name, match, revision, updated_by, updated_by_id)
         VALUES ('cat-a', 'Cat A', '{"category_ids":["c1"]}', 4, 'm', 'm')`
      );
      const reply = await plan(RUI, { eans: [NEW1] });
      expect(reply.body!.rules).toMatchObject({
        instructionsVersion: 1,
        templateId: 'cat-a',
        templateRevision: 4,
        templates: [{ templateId: 'cat-a', templateRevision: 4, products: 1 }],
      });
    });
  });

  describe('POST /api/enrichment/requests', () => {
    it('writes the request, its work items and the reservation in one go, and never starts the job', async () => {
      const planned = await plan(RUI, { eans: [NEW1, AWAITING] });
      const reply = await post('/api/enrichment/requests', RUI, {
        planId: planned.body!.planId,
        idempotencyKey: idem('abc-12345678'),
        collectImages: false,
      });
      expect(reply.status).toBe(202);
      expect(reply.body).toMatchObject({ requestId: expect.any(String), state: 'QUEUED' });
      const req = (await rows(`SELECT * FROM ${A}.enrichment_request`))[0]!;
      expect(req).toMatchObject({
        source: 'USER',
        requested_by: 'rui@x.com',
        idempotency_key: idem('abc-12345678'),
        plan_id: planned.body!.planId,
        collect_images: false,
        run_id: null,
      });
      expect(new Date(req.requested_at as Date).getTime()).toBe(clock);
      const items = await rows(
        `SELECT ean, state, stage, reserved_credits, created_at FROM ${A}.work_item ORDER BY ean`
      );
      expect(items.map((i) => [i.ean, i.state, i.stage, i.reserved_credits])).toEqual([
        [NEW1, 'QUEUED', 'QUEUED', 8],
        [AWAITING, 'QUEUED', 'QUEUED', 8],
      ]);
      expect(new Date(items[0]!.created_at as Date).getTime()).toBe(clock);
      const audit = await rows(
        `SELECT product_ean, event_type, actor, request_id FROM ${A}.audit_event WHERE request_id = $1 ORDER BY product_ean`,
        [reply.body!.requestId]
      );
      expect(audit.map((a) => [a.product_ean, a.event_type, a.actor])).toEqual([
        [NEW1, 'ENRICHMENT_REQUESTED', 'rui@x.com'],
        [AWAITING, 'ENRICHMENT_REQUESTED', 'rui@x.com'],
      ]);
      expect(runner.started).toEqual([]); // the dispatcher starts runs, not the request
    });

    it('is idempotent: the same key returns the same request and writes nothing twice', async () => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      const body = { planId: planned.body!.planId, idempotencyKey: idem('same-key-0001'), collectImages: true };
      const first = await post('/api/enrichment/requests', RUI, body);
      const again = await post('/api/enrichment/requests', RUI, body);
      expect(first.status).toBe(202);
      expect(again.status).toBe(200);
      expect(again.body!.requestId).toBe(first.body!.requestId);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(1);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item`))[0]!.n).toBe(2);
      expect(
        (
          await rows(`SELECT count(*)::int AS n FROM ${A}.audit_event WHERE request_id = $1`, [first.body!.requestId])
        )[0]!.n
      ).toBe(2);
    });

    it('a replay still works after the plan expired, and the same key from another person is refused', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      const body = { planId: planned.body!.planId, idempotencyKey: idem('same-key-0002'), collectImages: true };
      const first = await post('/api/enrichment/requests', RUI, body);
      clock += 11 * 60_000;
      expect((await post('/api/enrichment/requests', RUI, body)).body!.requestId).toBe(first.body!.requestId);
      const other = await post('/api/enrichment/requests', ANA, body);
      expect(other.status).toBe(409);
      expect(other.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('two simultaneous confirmations with the same key create one request', async () => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      const body = { planId: planned.body!.planId, idempotencyKey: idem('race-key-0001'), collectImages: true };
      const replies = await Promise.all([1, 2, 3].map(() => post('/api/enrichment/requests', RUI, body)));
      expect(new Set(replies.map((r) => r.body!.requestId)).size).toBe(1);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 202]);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item`))[0]!.n).toBe(2);
    });

    it('answers 409 PLAN_STALE, with what changed, when a product became open since the plan, and writes nothing', async () => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      const other = await request('someone@x.com');
      await item(other, NEW1, 'QUEUED');
      const reply = await confirm(RUI, planned.body!.planId as string);
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({
        code: 'PLAN_STALE',
        conflict: { changes: [{ ean: NEW1, from: 'WILL_RUN', to: 'ALREADY_OPEN' }] },
      });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item WHERE request_id <> $1`, [other]))[0]!.n).toBe(
        0
      );
    });

    it('answers PLAN_STALE for an unknown, expired or somebody else’s plan', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      const id = planned.body!.planId as string;
      expect((await confirm(RUI, '0b5e7a0e-0000-4000-8000-000000000000')).body).toMatchObject({ code: 'PLAN_STALE' });
      expect((await confirm(ANA, id)).status).toBe(409);
      clock += 10 * 60_000 + 1;
      const expired = await confirm(RUI, id);
      expect(expired.status).toBe(409);
      expect(expired.body).toMatchObject({ code: 'PLAN_STALE' });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(0);
    });

    it('re-checks the daily limit under the lock: a plan made before another request used the allowance is stale', async () => {
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, daily_product_limit, updated_by) VALUES ('rui@x.com', '{REVIEWER,REQUESTER}', 2, 'm')`
      );
      authz.invalidate();
      const first = await plan(RUI, { eans: [NEW1, NEW2] });
      const second = await plan(RUI, { eans: [E(21), E(22)] });
      expect((await confirm(RUI, first.body!.planId as string)).status).toBe(202);
      const stale = await confirm(RUI, second.body!.planId as string);
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({
        code: 'PLAN_STALE',
        conflict: { changes: [{ ean: E(21), from: 'WILL_RUN', to: 'USER_LIMIT' }, expect.anything()] },
      });
    });

    it('names the newest request as the stale conflict when ids cross a digit boundary (99999 then 100000)', async () => {
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, daily_product_limit, updated_by) VALUES ('rui@x.com', '{REVIEWER,REQUESTER}', 2, 'm')`
      );
      authz.invalidate();
      const first = await plan(RUI, { eans: [NEW1, NEW2] });
      const second = await plan(RUI, { eans: [E(21), E(22)] });
      expect((await confirm(RUI, first.body!.planId as string)).status).toBe(202);
      // two requests for the plan's products, whose ids are 99999 and 100000: as text the older one sorts last
      await pool.query(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 99998)`);
      for (const ean of [E(21), E(22)]) {
        await pool.query(
          `INSERT INTO ${A}.audit_event (product_ean, event_type, actor) VALUES ($1, 'ENRICHMENT_REQUESTED', 'ana@x.com')`,
          [ean]
        );
      }
      const stale = await confirm(RUI, second.body!.planId as string);
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'PLAN_STALE', conflict: { latestEventId: '100000' } });
    });

    it('re-checks the budget under the lock', async () => {
      await pool.query(`UPDATE ${A}.app_limit SET monthly_credit_budget = 16 WHERE id = 1`);
      authz.invalidate();
      const a = await plan(RUI, { eans: [NEW1, NEW2] });
      const b = await plan(ANA, { eans: [E(21), E(22)] });
      expect((await confirm(RUI, a.body!.planId as string)).status).toBe(202);
      const stale = await confirm(ANA, b.body!.planId as string);
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'PLAN_STALE' });
    });

    it('does not enqueue a plan with nothing to run: USER_LIMIT, BUDGET_EXCEEDED or NOTHING_TO_RUN', async () => {
      const none = await plan(RUI, { eans: [UNKNOWN] });
      const reply = await confirm(RUI, none.body!.planId as string);
      expect(reply.status).toBe(422);
      expect(reply.body).toMatchObject({ code: 'NOTHING_TO_RUN' });

      await pool.query(`UPDATE ${A}.app_limit SET default_daily_product_limit = 0 WHERE id = 1`);
      authz.invalidate();
      const limited = await plan(RUI, { eans: [NEW1] });
      const refused = await confirm(RUI, limited.body!.planId as string);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'USER_LIMIT' });

      await pool.query(
        `UPDATE ${A}.app_limit SET default_daily_product_limit = NULL, monthly_credit_budget = 1 WHERE id = 1`
      );
      authz.invalidate();
      const broke = await plan(RUI, { eans: [NEW1] });
      const over = await confirm(RUI, broke.body!.planId as string);
      expect(over.status).toBe(403);
      expect(over.body).toMatchObject({ code: 'BUDGET_EXCEEDED' });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(0);
    });

    it('refuses a malformed body, an empty or odd key and a non-boolean collectImages with 400', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      const planId = planned.body!.planId;
      const bad: unknown[] = [
        undefined,
        {},
        { planId: 'nope', idempotencyKey: idem('abcdefgh'), collectImages: true },
        { planId, idempotencyKey: '', collectImages: true },
        { planId, idempotencyKey: 'short', collectImages: true },
        { planId, idempotencyKey: 'x'.repeat(200), collectImages: true },
        { planId, idempotencyKey: 'has space in it', collectImages: true },
        { planId, idempotencyKey: idem('abcdefgh'), collectImages: 'yes' },
        { planId: { $ne: 1 }, idempotencyKey: idem('abcdefgh') },
      ];
      for (const body of bad) {
        const reply = await post('/api/enrichment/requests', RUI, body);
        expect(reply.status, JSON.stringify(body)).toBe(400);
        expect(reply.body, JSON.stringify(body)).toMatchObject({ code: 'INVALID_PLAN' });
      }
    });

    it('is 503 ENRICHMENT_DISABLED without a job id, and 401 / 403 for the wrong person', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      const body = { planId: planned.body!.planId, idempotencyKey: idem('disabled-0001'), collectImages: true };
      expect((await post('/api/enrichment/requests', {}, body)).status).toBe(401);
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('rev@x.com', '{REVIEWER}', 'm')`
      );
      authz.invalidate();
      expect((await post('/api/enrichment/requests', REV, body)).status).toBe(403);
      await mount({}, null);
      const disabled = await post('/api/enrichment/requests', RUI, body);
      expect(disabled.status).toBe(503);
      expect(disabled.body).toMatchObject({ code: 'ENRICHMENT_DISABLED' });
    });

    it('the unique index on open products turns a lost race into PLAN_STALE, not a 500', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      // the job inserts its own items without taking the app lock: simulate it between the plan and the confirmation
      const other = await request('someone@x.com');
      await pool.query(
        `CREATE OR REPLACE FUNCTION ${A}.test_sneak() RETURNS trigger LANGUAGE plpgsql AS $f$
         BEGIN
           IF NEW.ean = '${NEW1}' AND NEW.request_id <> ${other} AND NOT EXISTS (SELECT 1 FROM ${A}.work_item WHERE ean = NEW.ean AND request_id = ${other}) THEN
             INSERT INTO ${A}.work_item (request_id, ean, state) VALUES (${other}, NEW.ean, 'QUEUED');
           END IF;
           RETURN NEW;
         END $f$`
      );
      await pool.query(
        `CREATE TRIGGER test_sneak BEFORE INSERT ON ${A}.work_item FOR EACH ROW EXECUTE FUNCTION ${A}.test_sneak()`
      );
      try {
        const reply = await confirm(RUI, planned.body!.planId as string);
        expect(reply.status).toBe(409);
        expect(reply.body).toMatchObject({ code: 'PLAN_STALE' });
      } finally {
        await pool.query(`DROP TRIGGER test_sneak ON ${A}.work_item`);
      }
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item WHERE request_id <> $1`, [other]))[0]!.n).toBe(
        0
      );
    });
  });

  describe('dispatcher', () => {
    it('starts a run with source=queue when items are queued and none is open', async () => {
      const { requestId } = await enqueue([NEW1, NEW2]);
      const result = await module_.dispatcher.tick();
      expect(result).toMatchObject({ started: true, reason: 'STARTED', jobRunId: 7000 });
      expect(runner.started).toHaveLength(1);
      expect(runner.started[0]).toMatchObject({ jobId: 55, parameters: { source: 'queue' } });
      expect(requestId).toBeTruthy();
    });

    it('does nothing when nothing is queued, when an item of an open run is claimed or running, or when the Jobs API has an active run', async () => {
      expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'NOTHING_QUEUED' });
      const { requestId } = await enqueue([NEW1, NEW2]);
      await pool.query(`UPDATE ${A}.work_item SET state = 'RUNNING', job_run_id = 6000 WHERE ean = $1`, [NEW1]);
      expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'RUN_OPEN' });
      await pool.query(`UPDATE ${A}.work_item SET state = 'SUCCEEDED' WHERE ean = $1`, [NEW1]);
      runner.activeRuns = [6001];
      expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'RUN_OPEN' });
      expect(runner.started).toEqual([]);
      expect(requestId).toBeTruthy();
    });

    it('ignores items whose cancellation was requested', async () => {
      await enqueue([NEW1]);
      await pool.query(`UPDATE ${A}.work_item SET cancel_requested = TRUE`);
      expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'NOTHING_QUEUED' });
    });

    it('a run that cannot be started leaves the items QUEUED for the next tick (no orphaned run)', async () => {
      await enqueue([NEW1, NEW2]);
      runner.failStart = new Error('Jobs API 503');
      const failed = await module_.dispatcher.tick();
      expect(failed).toMatchObject({ started: false, reason: 'START_FAILED' });
      expect(await states(NEW1, NEW2)).toEqual({ [NEW1]: 'QUEUED', [NEW2]: 'QUEUED' });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item WHERE job_run_id IS NOT NULL`))[0]!.n).toBe(0);
      runner.failStart = null;
      expect(await module_.dispatcher.tick()).toMatchObject({ started: true });
      expect(runner.started).toHaveLength(1);
    });

    it('ENRICHMENT_DISPATCH=off accepts requests but starts nothing', async () => {
      await mount({ ENRICHMENT_DISPATCH: 'off' });
      await enqueue([NEW1]);
      expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'OFF' });
      expect(runner.started).toEqual([]);
      expect(await states(NEW1)).toEqual({ [NEW1]: 'QUEUED' });
    });

    it('another app instance holding the advisory lock blocks the tick, and two ticks at once start one run', async () => {
      await enqueue([NEW1]);
      const holder = await pool.connect();
      try {
        await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`${A}.enrichment-dispatcher`]);
        expect(await module_.dispatcher.tick()).toMatchObject({ started: false, reason: 'LOCKED' });
      } finally {
        await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`${A}.enrichment-dispatcher`]);
        holder.release();
      }
      const results = await Promise.all([
        module_.dispatcher.tick(),
        module_.dispatcher.tick(),
        module_.dispatcher.tick(),
      ]);
      expect(results.filter((r) => r.started)).toHaveLength(1);
      expect(runner.started).toHaveLength(1);
    });

    it('passes the per-run cap to the job', async () => {
      await enqueue([NEW1]);
      await module_.dispatcher.tick();
      expect(runner.started[0]!.parameters).toMatchObject({ source: 'queue', max_products: '25' });
    });
  });

  describe('reconciler', () => {
    it('marks the open items of a run that ended unsuccessfully FAILED(JOB_FAILED) and leaves the rest alone', async () => {
      const r = await request();
      await item(r, E(21), 'RUNNING', { job_run_id: 6001, stage: 'WRITE' });
      await item(r, E(22), 'CLAIMED', { job_run_id: 6001 });
      await item(r, E(23), 'SUCCEEDED', { job_run_id: 6001 });
      await item(r, E(24), 'QUEUED');
      await item(r, E(25), 'RUNNING', { job_run_id: 6002 }); // its run is fine
      await item(r, E(26), 'RUNNING', { job_run_id: 6003 }); // succeeded yet never closed it: nothing else will
      runner.runs.set(6001, run('FAILED'));
      runner.runs.set(6002, run('RUNNING'));
      runner.runs.set(6003, run('SUCCEEDED'));
      const report = await module_.reconciler.reconcile();
      expect(report).toMatchObject({ failedItems: 3 });
      expect(await states(...bulk(21, 6))).toEqual({
        [E(21)]: 'FAILED:JOB_FAILED',
        [E(22)]: 'FAILED:JOB_FAILED',
        [E(23)]: 'SUCCEEDED',
        [E(24)]: 'QUEUED',
        [E(25)]: 'RUNNING',
        [E(26)]: 'FAILED:JOB_ENDED_OPEN',
      });
      const ended = (await rows(`SELECT error_params FROM ${A}.work_item WHERE ean = $1`, [E(26)]))[0]!;
      expect(ended.error_params).toMatchObject({ jobRunId: 6003, jobResult: 'SUCCEEDED' });
      expect(String(ended.error_params.message)).toMatch(/without finishing/);
      const failed = (await rows(`SELECT error_params, finished_at FROM ${A}.work_item WHERE ean = $1`, [E(21)]))[0]!;
      expect(failed.error_params).toMatchObject({ jobRunId: 6001 });
      expect(failed.finished_at).not.toBeNull();
      expect(await module_.reconciler.reconcile()).toMatchObject({ failedItems: 0 }); // idempotent
    });

    it('a succeeded Jobs run that left an item claimed (its task died before any paid call) is closed, not left open for ever', async () => {
      const r = await request();
      await item(r, E(21), 'CLAIMED', { job_run_id: 6001, run_id: 'attempt-0', attempt: 1 });
      runner.runs.set(6001, run('SUCCEEDED'));
      await module_.reconciler.reconcile();
      expect(await states(E(21))).toEqual({ [E(21)]: 'FAILED:JOB_ENDED_OPEN' });
      const request_ = (await rows(`SELECT state, finished_at FROM ${A}.enrichment_request WHERE id = $1`, [r]))[0]!;
      expect(request_).toMatchObject({ state: 'FAILED' });
      expect(request_.finished_at).not.toBeNull();
    });

    it('a cancellation asked for on a succeeded Jobs run ends as CANCELLED(RUN_CANCELLED)', async () => {
      const r = await request();
      await item(r, E(21), 'CLAIMED', { job_run_id: 6001, cancel_requested: true });
      runner.runs.set(6001, run('SUCCEEDED'));
      await module_.reconciler.reconcile();
      expect(await states(E(21))).toEqual({ [E(21)]: 'CANCELLED:RUN_CANCELLED' });
    });

    it('a Jobs API error for one run does not stop the others and leaves its items as they are', async () => {
      const r = await request();
      await item(r, E(21), 'RUNNING', { job_run_id: 6001 });
      await item(r, E(22), 'RUNNING', { job_run_id: 6002 });
      runner.failRun.add(6001);
      runner.runs.set(6002, run('FAILED'));
      await module_.reconciler.reconcile();
      expect(await states(E(21), E(22))).toEqual({ [E(21)]: 'RUNNING', [E(22)]: 'FAILED:JOB_FAILED' });
    });

    it('a cancellation that was requested ends as CANCELLED(RUN_CANCELLED), not as a failure', async () => {
      const r = await request();
      await item(r, E(21), 'RUNNING', { job_run_id: 6001, cancel_requested: true, credits_actual: 3 });
      runner.runs.set(6001, run('FAILED'));
      await module_.reconciler.reconcile();
      expect(await states(E(21))).toEqual({ [E(21)]: 'CANCELLED:RUN_CANCELLED' });
      expect((await rows(`SELECT credits_actual::float8 AS c FROM ${A}.work_item WHERE ean = $1`, [E(21)]))[0]!.c).toBe(
        3
      );
    });

    it('derives the state of every request from its items (the job never writes it) and stores it', async () => {
      const queued = await request();
      await item(queued, E(21), 'QUEUED');
      const running = await request();
      await item(running, E(22), 'RUNNING', { job_run_id: 6001 });
      await item(running, E(23), 'SUCCEEDED');
      const ok = await request();
      await item(ok, E(24), 'SUCCEEDED');
      await item(ok, E(25), 'FAILED', { error_code: 'NO_SOURCES_FOUND' });
      const bad = await request();
      await item(bad, E(26), 'FAILED', { error_code: 'BLANK_SCREENSHOT' });
      const gone = await request();
      await item(gone, E(27), 'CANCELLED');
      runner.runs.set(6001, run('RUNNING'));
      await module_.reconciler.reconcile();
      const stored = await rows(`SELECT id, state, finished_at FROM ${A}.enrichment_request ORDER BY id`);
      expect(stored.map((s) => s.state)).toEqual(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']);
      expect(stored.map((s) => s.finished_at !== null)).toEqual([false, false, true, true, true]);
    });
  });

  describe('GET /api/enrichment/requests', () => {
    it('shows the state derived from the work items, the Jobs run id and the old rows as they were', async () => {
      const r = await request('rui@x.com');
      await item(r, E(21), 'RUNNING', { job_run_id: 6001 });
      await item(r, E(22), 'SUCCEEDED', { job_run_id: 6001 });
      await pool.query(
        `INSERT INTO ${A}.enrichment_request (run_id, product_eans, requested_by, requested_by_id, requested_at, state)
         VALUES (42, '{${E(23)}}', 'rui@x.com', 'rui@x.com', '2026-12-10T10:00:00Z', 'SUCCEEDED')`
      );
      const reply = await get('/api/enrichment/requests', RUI);
      expect(reply.status).toBe(200);
      const list = reply.body!.requests as Loose[];
      const current = list.find((x) => x.id === String(r))!;
      expect(current).toMatchObject({ state: 'RUNNING', runId: '6001', requestedBy: 'rui@x.com' });
      expect(current.eans.sort()).toEqual([E(21), E(22)]);
      const legacy = list.find((x) => x.runId === '42')!;
      expect(legacy).toMatchObject({ state: 'SUCCEEDED', eans: [E(23)] });
      const filtered = await get('/api/enrichment/requests', RUI, { ean: E(21) });
      expect((filtered.body!.requests as unknown[]).length).toBe(1);
      expect((await get('/api/enrichment/requests', RUI, { ean: 'x' })).status).toBe(400);
    });
  });

  describe('runs API', () => {
    it('lists runs with counts, credits and the state, and reads one in detail with its items', async () => {
      const r = await request('rui@x.com', { source: 'USER', requested_at: '2026-12-10T12:00:00Z' });
      await item(r, E(21), 'RUNNING', {
        job_run_id: 6001,
        stage: 'WRITE',
        reserved_credits: 8,
        started_at: '2026-12-10T12:05:00Z',
        stage_at: '2026-12-10T14:55:00Z',
      });
      await item(r, E(22), 'SUCCEEDED', {
        job_run_id: 6001,
        stage: 'DONE',
        reserved_credits: 8,
        credits_actual: 6.5,
        started_at: '2026-12-10T12:05:00Z',
        finished_at: '2026-12-10T12:25:00Z',
      });
      await item(r, E(23), 'FAILED', {
        job_run_id: 6001,
        stage: 'CAPTURE',
        reserved_credits: 8,
        credits_actual: 2,
        error_code: 'BLANK_SCREENSHOT',
        error_params: JSON.stringify({ url: 'https://x.test' }),
        started_at: '2026-12-10T12:05:00Z',
        finished_at: '2026-12-10T12:15:00Z',
      });
      const list = await get('/api/runs', RUI);
      expect(list.status).toBe(200);
      const first = (list.body!.runs as Loose[])[0]!;
      expect(first).toMatchObject({
        id: String(r),
        source: 'USER',
        requestedBy: 'rui@x.com',
        state: 'RUNNING',
        counts: { total: 3, queued: 0, running: 1, succeeded: 1, failed: 1, cancelled: 0 },
        creditsEstimated: 24,
        creditsActual: 8.5,
      });
      expect(first.startedAt).toBe('2026-12-10T12:05:00.000Z');
      expect(first.finishedAt).toBeNull();

      const detail = await callWith('get', '/api/runs/:id', { id: String(r) }, RUI);
      expect(detail.status).toBe(200);
      const items = detail.body!.items as Loose[];
      expect(items.map((i) => i.ean).sort()).toEqual([E(21), E(22), E(23)]);
      const done = items.find((i) => i.ean === E(22))!;
      expect(done).toMatchObject({
        title: `Title ${E(22)}`,
        stage: 'DONE',
        state: 'SUCCEEDED',
        creditsEstimated: 8,
        creditsActual: 6.5,
        durationMs: 20 * 60_000,
        jobRunUrl: 'https://workspace.example.net/jobs/55/runs/6001',
      });
      const failed = items.find((i) => i.ean === E(23))!;
      expect(failed).toMatchObject({ errorCode: 'BLANK_SCREENSHOT', errorParams: { url: 'https://x.test' } });
      const live = items.find((i) => i.ean === E(21))!;
      expect(live.stalled).toBe(false);
    });

    it('flags an item whose stage has not moved for 45 minutes while its run is open as stalled, without failing it', async () => {
      const r = await request();
      await item(r, E(21), 'RUNNING', { job_run_id: 6001, stage: 'SEARCH', stage_at: '2026-12-10T14:14:00Z' });
      const detail = await callWith('get', '/api/runs/:id', { id: String(r) }, RUI);
      expect((detail.body!.items as Loose[])[0]!.stalled).toBe(true);
      expect(await states(E(21))).toEqual({ [E(21)]: 'RUNNING' });
    });

    it('filters with since, and always shows what is still open', async () => {
      const old = await request('rui@x.com', { requested_at: '2026-11-01T10:00:00Z' });
      await item(old, E(21), 'SUCCEEDED', { finished_at: '2026-11-01T11:00:00Z' });
      const stillOpen = await request('rui@x.com', { requested_at: '2026-11-02T10:00:00Z' });
      await item(stillOpen, E(22), 'RUNNING');
      const recent = await request('rui@x.com', { requested_at: '2026-12-10T10:00:00Z' });
      await item(recent, E(23), 'SUCCEEDED', { finished_at: '2026-12-10T11:00:00Z' });
      const reply = await get('/api/runs', RUI, { since: '2026-12-01T00:00:00Z' });
      expect((reply.body!.runs as { id: string }[]).map((x) => x.id).sort()).toEqual(
        [String(stillOpen), String(recent)].sort()
      );
      expect((await get('/api/runs', RUI, { since: 'yesterday' })).status).toBe(400);
    });

    it('404 for an unknown run and 400 for a malformed id', async () => {
      expect((await callWith('get', '/api/runs/:id', { id: '99999' }, RUI)).status).toBe(404);
      expect((await callWith('get', '/api/runs/:id', { id: 'abc' }, RUI)).status).toBe(400);
      expect((await callWith('get', '/api/runs/:id', { id: '1; DROP TABLE x' }, RUI)).status).toBe(400);
    });

    it('cancel: queued items are cancelled at once and release their reservation; running ones are asked to stop', async () => {
      const r = await request('rui@x.com');
      await item(r, E(21), 'QUEUED', { reserved_credits: 8 });
      await item(r, E(22), 'RUNNING', { job_run_id: 6001, reserved_credits: 8 });
      await item(r, E(23), 'SUCCEEDED', { job_run_id: 6001 });
      const reply = await callWith('post', '/api/runs/:id/cancel', { id: String(r) }, RUI, {
        reason: 'wrong products',
      });
      expect(reply.status).toBe(200);
      // audited in the same transaction: who, which run, why
      const audit = await rows(
        `SELECT event_type, actor, actor_id, reason, request_id, object_kind, object_id, after_value, product_ean
         FROM ${A}.audit_event WHERE request_id = $1 AND event_type = 'RUN_CANCEL_REQUESTED'`,
        [String(r)]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor: 'rui@x.com',
        reason: 'wrong products',
        request_id: String(r),
        object_kind: 'RUN',
        object_id: String(r),
        product_ean: null,
      });
      expect(JSON.parse(String(audit[0]!.after_value))).toMatchObject({ cancelled: 1, stopping: 1 });
      const after = await rows(
        `SELECT ean, state, cancel_requested, reserved_credits, error_code, error_params FROM ${A}.work_item WHERE request_id = $1 ORDER BY ean`,
        [r]
      );
      expect(after.map((x) => [x.ean, x.state, x.cancel_requested, x.reserved_credits])).toEqual([
        [E(21), 'CANCELLED', false, 0],
        [E(22), 'RUNNING', true, 8],
        [E(23), 'SUCCEEDED', false, 0],
      ]);
      expect(after[0]!.error_code).toBe('RUN_CANCELLED');
      expect(after[0]!.error_params).toMatchObject({ cancelledBy: 'rui@x.com' });
      // the only open item of Jobs run 6001 has been asked to stop: the run is cancelled too
      expect(runner.cancelled).toEqual([6001]);
    });

    it('cancel stops the Jobs run only when every open item of that run is cancelled', async () => {
      const mine = await request('rui@x.com');
      await item(mine, E(21), 'RUNNING', { job_run_id: 6001 });
      const theirs = await request('someone@x.com');
      await item(theirs, E(22), 'RUNNING', { job_run_id: 6001 });
      expect((await callWith('post', '/api/runs/:id/cancel', { id: String(mine) }, RUI)).status).toBe(200);
      expect(runner.cancelled).toEqual([]);
      expect((await callWith('post', '/api/runs/:id/cancel', { id: String(theirs) }, ANA)).status).toBe(200);
      expect(runner.cancelled).toEqual([6001]);
    });

    it('cancel: only the person who asked, or an admin (enrich.cancel.any), may cancel; a finished run cannot be', async () => {
      const r = await request('someone@x.com');
      await item(r, E(21), 'QUEUED');
      const denied = await callWith('post', '/api/runs/:id/cancel', { id: String(r) }, RUI);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ code: 'FORBIDDEN', capability: 'enrich.cancel.any' });
      expect(await states(E(21))).toEqual({ [E(21)]: 'QUEUED' });
      const audited = () =>
        rows(`SELECT 1 FROM ${A}.audit_event WHERE request_id = $1 AND event_type = 'RUN_CANCEL_REQUESTED'`, [
          String(r),
        ]);
      expect(await audited()).toHaveLength(0); // a refused cancel writes nothing
      expect((await callWith('post', '/api/runs/:id/cancel', { id: String(r) }, ANA)).status).toBe(200);
      expect(await audited()).toHaveLength(1);
      const done = await request('rui@x.com');
      await item(done, E(22), 'SUCCEEDED');
      const again = await callWith('post', '/api/runs/:id/cancel', { id: String(done) }, RUI);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'RUN_NOT_CANCELLABLE' });
      expect((await callWith('post', '/api/runs/:id/cancel', { id: '424242' }, RUI)).status).toBe(404);
    });

    it.each(['SUCCEEDED', 'FAILED'] as const)(
      'cancel: a run whose Jobs run already ended (%s) is closed at once; it only reads the run (getRun), never the cancel endpoint',
      async (ended) => {
        const r = await request('rui@x.com');
        await item(r, E(21), 'CLAIMED', { job_run_id: 6001, reserved_credits: 8 });
        await item(r, E(22), 'RUNNING', { job_run_id: 6001, credits_actual: 2 });
        runner.runs.set(6001, run(ended));
        const reply = await callWith('post', '/api/runs/:id/cancel', { id: String(r) }, RUI);
        expect(reply.status).toBe(200);
        expect(await states(E(21), E(22))).toEqual({
          [E(21)]: 'CANCELLED:RUN_CANCELLED',
          [E(22)]: 'CANCELLED:RUN_CANCELLED',
        });
        // the read-only getRun is how the app knows the run is over; nothing live to stop, so no cancel call
        expect(runner.calls).toEqual(['run:6001']);
        const detail = await callWith('get', '/api/runs/:id', { id: String(r) }, RUI);
        expect(detail.body).toMatchObject({ state: 'CANCELLED' });
      }
    );

    it('a failed Jobs cancellation keeps the cancel flags (the job honours them) and still answers 200', async () => {
      const r = await request('rui@x.com');
      await item(r, E(21), 'RUNNING', { job_run_id: 6001 });
      runner.cancel = async () => {
        throw new Error('Jobs API down');
      };
      expect((await callWith('post', '/api/runs/:id/cancel', { id: String(r) }, RUI)).status).toBe(200);
      expect(
        (await rows(`SELECT cancel_requested FROM ${A}.work_item WHERE ean = $1`, [E(21)]))[0]!.cancel_requested
      ).toBe(true);
    });

    it('retry goes through a plan: only the retryable failures of the run, with the cost shown before anything is spent', async () => {
      const r = await request('rui@x.com');
      await item(r, NEW1, 'FAILED', {
        error_code: 'BLANK_SCREENSHOT',
        attempt: 1,
        finished_at: '2026-12-10T10:00:00Z',
      });
      await item(r, NEW2, 'FAILED', { error_code: 'NO_REFERENCE', attempt: 1, finished_at: '2026-12-10T10:00:00Z' });
      await item(r, E(21), 'SUCCEEDED');
      const reply = await post('/api/runs/retry', RUI, { runId: String(r) });
      expect(reply.status).toBe(200);
      expect((reply.body!.willRun as { ean: string }[]).map((p) => p.ean)).toEqual([NEW1]);
      expect(reply.body!.planId).toBeTruthy();
      expect(reply.body!.retryOf).toBe(String(r));
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item`))[0]!.n).toBe(3); // nothing spent yet

      const confirmed = await confirm(RUI, reply.body!.planId as string);
      expect(confirmed.status).toBe(202);
      const retried = (
        await rows(`SELECT attempt, state FROM ${A}.work_item WHERE ean = $1 AND state = 'QUEUED'`, [NEW1])
      )[0]!;
      expect(retried.attempt).toBe(1); // the job increments it when it claims the item
    });

    it('retry of a run with nothing retryable is an empty plan; a bad run id is 400/404', async () => {
      const r = await request('rui@x.com');
      await item(r, NEW1, 'FAILED', { error_code: 'NO_REFERENCE' });
      const reply = await post('/api/runs/retry', RUI, { runId: String(r) });
      expect(reply.body).toMatchObject({ willRun: [], reopens: [] });
      expect((await post('/api/runs/retry', RUI, { runId: 'abc' })).status).toBe(400);
      expect((await post('/api/runs/retry', RUI, { runId: '999999' })).status).toBe(404);
      expect((await post('/api/runs/retry', RUI, {})).status).toBe(400);
    });
  });

  describe('a plan goes stale when anything the receipt shows or the job will use changes', () => {
    const touch: [string, () => Promise<unknown>][] = [
      [
        'a new active instruction version',
        async () => {
          await pool.query(`UPDATE ${A}.agent_instruction_version SET active = FALSE WHERE active`);
          await pool.query(
            `INSERT INTO ${A}.agent_instruction_version (body, active, created_by, created_by_id) VALUES ('newer', TRUE, 'm', 'm')`
          );
        },
      ],
      [
        'a template revision of a product of the plan',
        () => pool.query(`UPDATE ${A}.category_template SET revision = revision + 1 WHERE id = 'cat-a'`),
      ],
      [
        'a new template that now matches a product of the plan',
        () =>
          pool.query(
            `INSERT INTO ${A}.category_template (id, name, match, revision, updated_by, updated_by_id)
             VALUES ('cat-b', 'Cat B', '{"category_ids":["c1"],"subcategory_ids":["s1"]}', 1, 'm', 'm')`
          ),
      ],
      [
        'the workspace settings',
        () =>
          pool.query(
            `INSERT INTO ${A}.app_settings (id, content_language, updated_by, updated_by_id) VALUES (1, 'pt-BR', 'm', 'm')
             ON CONFLICT (id) DO UPDATE SET version = ${A}.app_settings.version + 1`
          ),
      ],
      [
        'the settings of a category',
        () =>
          pool.query(
            `INSERT INTO ${A}.category_settings (scope, scope_id, updated_by, updated_by_id) VALUES ('category', 'c1', 'm', 'm')
             ON CONFLICT (scope, scope_id) DO UPDATE SET version = ${A}.category_settings.version + 1`
          ),
      ],
      [
        'a criticality override',
        () =>
          pool.query(
            `INSERT INTO ${A}.attribute_criticality_override (subcategory_id, attribute_id, criticality, updated_by)
             VALUES ('s1', 'a1', 'CRITICAL', 'm') ON CONFLICT (subcategory_id, attribute_id) DO UPDATE SET revision = ${A}.attribute_criticality_override.revision + 1`
          ),
      ],
      [
        'a requirement override',
        () =>
          pool.query(
            `INSERT INTO ${A}.attribute_requirement_override (subcategory_id, attribute_id, required, updated_by, updated_by_id)
             VALUES ('s1', 'a1', TRUE, 'm', 'm') ON CONFLICT (subcategory_id, attribute_id) DO UPDATE SET revision = ${A}.attribute_requirement_override.revision + 1`
          ),
      ],
    ];

    beforeEach(async () => {
      await pool.query(`DELETE FROM ${A}.category_template`);
      await pool.query(`DELETE FROM ${A}.agent_instruction_version`);
      await pool.query(`DELETE FROM ${A}.category_settings`);
      await pool.query(`DELETE FROM ${A}.attribute_criticality_override`);
      await pool.query(`DELETE FROM ${A}.attribute_requirement_override`);
      await pool.query(
        `INSERT INTO ${A}.agent_instruction_version (body, active, created_by, created_by_id) VALUES ('first', TRUE, 'm', 'm')`
      );
      await pool.query(
        `INSERT INTO ${A}.category_template (id, name, match, revision, updated_by, updated_by_id)
         VALUES ('cat-a', 'Cat A', '{"category_ids":["c1"]}', 4, 'm', 'm')`
      );
    });

    it.each(touch)('%s makes the plan stale (409 PLAN_STALE), and nothing is written', async (_name, change) => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      await change();
      const reply = await confirm(RUI, planned.body!.planId as string);
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({ code: 'PLAN_STALE' });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.work_item`))[0]!.n).toBe(0);
      // asking again shows the new rules and confirms
      const again = await plan(RUI, { eans: [NEW1, NEW2] });
      expect((await confirm(RUI, again.body!.planId as string)).status).toBe(202);
    });

    it('noise does not: a title, somebody else’s request for another product, a template of another category', async () => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      await pool.query(`UPDATE ${V}.products SET title = 'Renamed' WHERE gtin::text = $1`, [NEW1]);
      await enqueue([E(21)], ANA);
      await pool.query(
        `INSERT INTO ${A}.category_template (id, name, match, revision, updated_by, updated_by_id)
         VALUES ('cat-z', 'Cat Z', '{"category_ids":["c9"]}', 1, 'm', 'm')`
      );
      expect((await confirm(RUI, planned.body!.planId as string)).status).toBe(202);
    });
  });

  describe('an idempotency key belongs to one payload', () => {
    const KEY = idem('payload-key');

    it('the same key with another plan is 409 IDEMPOTENCY_KEY_REUSED and replays nothing', async () => {
      const first = await plan(RUI, { eans: [NEW1] });
      const second = await plan(RUI, { eans: [NEW2] });
      const made = await post('/api/enrichment/requests', RUI, {
        planId: first.body!.planId,
        idempotencyKey: KEY,
        collectImages: true,
      });
      expect(made.status).toBe(202);
      const other = await post('/api/enrichment/requests', RUI, {
        planId: second.body!.planId,
        idempotencyKey: KEY,
        collectImages: true,
      });
      expect(other.status).toBe(409);
      expect(other.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(1);
      expect((await rows(`SELECT ean FROM ${A}.work_item`)).map((r) => r.ean)).toEqual([NEW1]);
    });

    it('the same key with another collectImages is refused, with the same payload it replays (200, the original)', async () => {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      const body = { planId: planned.body!.planId, idempotencyKey: KEY, collectImages: true };
      const made = await post('/api/enrichment/requests', RUI, body);
      const flipped = await post('/api/enrichment/requests', RUI, { ...body, collectImages: false });
      expect(flipped.status).toBe(409);
      expect(flipped.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      const same = await post('/api/enrichment/requests', RUI, body);
      expect(same.status).toBe(200);
      expect(same.body).toMatchObject({ requestId: made.body!.requestId, replayed: true, collectImages: true });
    });

    it('a plan that is not the one of the key (unknown id) is refused, not replayed', async () => {
      const planned = await plan(RUI, { eans: [NEW1] });
      await post('/api/enrichment/requests', RUI, { planId: planned.body!.planId, idempotencyKey: KEY });
      const stranger = await post('/api/enrichment/requests', RUI, {
        planId: '00000000-0000-4000-8000-000000000000',
        idempotencyKey: KEY,
      });
      expect(stranger.status).toBe(409);
      expect(stranger.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('stores a hash of the canonical payload with the request', async () => {
      const planned = await plan(RUI, { eans: [NEW2, NEW1] });
      await post('/api/enrichment/requests', RUI, { planId: planned.body!.planId, idempotencyKey: KEY });
      const row = (await rows(`SELECT payload_hash FROM ${A}.enrichment_request`))[0]!;
      expect(row.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('two simultaneous confirmations with the same key and different payloads: one request, one 409', async () => {
      const first = await plan(RUI, { eans: [NEW1] });
      const second = await plan(RUI, { eans: [NEW2] });
      const replies = await Promise.all(
        [first, second].map((planned) =>
          post('/api/enrichment/requests', RUI, { planId: planned.body!.planId, idempotencyKey: KEY })
        )
      );
      expect(replies.map((r) => r.status).sort()).toEqual([202, 409]);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(1);
    });
  });

  describe('an idempotency key replays the same image choice after the plan expired', () => {
    const KEY = idem('expired-key');
    /** Plans, confirms with `first` (undefined: omitted), waits `wait` ms, and posts the same key and plan with `then`. */
    async function replayAfter(first: boolean | undefined, then: boolean | undefined, wait = 11 * 60_000) {
      const planned = await plan(RUI, { eans: [NEW1, NEW2] });
      const body = (collectImages: boolean | undefined) => ({
        planId: planned.body!.planId,
        idempotencyKey: KEY,
        ...(collectImages === undefined ? {} : { collectImages }),
      });
      const made = await post('/api/enrichment/requests', RUI, body(first));
      expect(made.status).toBe(202);
      clock += wait;
      const again = await post('/api/enrichment/requests', RUI, body(then));
      return { made, again };
    }
    const expectReused = (reply: { status: number; body?: Loose }) => {
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    };

    it('QA probe: confirmed with collectImages false, the same key without it after expiry (default on) is 409', async () => {
      const { again } = await replayAfter(false, undefined);
      expectReused(again);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.enrichment_request`))[0]!.n).toBe(1);
    });

    it('omitted both times replays the original (200)', async () => {
      const { made, again } = await replayAfter(undefined, undefined);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ requestId: made.body!.requestId, replayed: true, collectImages: true });
    });

    it('explicit true, then omitted, with the default on: replays (200)', async () => {
      const { made, again } = await replayAfter(true, undefined);
      expect(again.status).toBe(200);
      expect(again.body!.requestId).toBe(made.body!.requestId);
    });

    it('explicit true, then omitted, with the default off: 409', async () => {
      await mount({}, 55, false);
      const { again } = await replayAfter(true, undefined);
      expectReused(again);
    });

    it('omitted both times with the default off replays the original choice (false)', async () => {
      await mount({}, 55, false);
      const { again } = await replayAfter(undefined, undefined);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ replayed: true, collectImages: false });
    });

    it('explicit false, then explicit false, replays; explicit false, then true, is 409', async () => {
      expect((await replayAfter(false, false)).again.status).toBe(200);
      await reset();
      await mount();
      expectReused((await replayAfter(false, true)).again);
    });

    it('stores the images default of the plan with the request', async () => {
      await mount({}, 55, false);
      await replayAfter(true, true);
      const row = (await rows(`SELECT collect_images, collect_default FROM ${A}.enrichment_request`))[0]!;
      expect(row).toMatchObject({ collect_images: true, collect_default: false });
    });

    it.each([
      ['exactly at 10 minutes (the plan is still valid)', 10 * 60_000],
      ['one millisecond after (the plan expired)', 10 * 60_000 + 1],
    ])('the same answer on either side of the expiry: %s', async (_name, wait) => {
      expectReused((await replayAfter(false, undefined, wait)).again);
      await reset();
      await mount();
      expect((await replayAfter(false, false, wait)).again.status).toBe(200);
    });

    it('an old row without the stored default keeps the earlier comparison', async () => {
      const { made } = await replayAfter(false, false, 0);
      await pool.query(`UPDATE ${A}.enrichment_request SET collect_default = NULL, payload_hash = NULL`);
      clock += 11 * 60_000;
      const planId = (
        await rows(`SELECT plan_id::text AS id FROM ${A}.enrichment_request WHERE id = $1`, [made.body!.requestId])
      )[0]!.id;
      const omitted = await post('/api/enrichment/requests', RUI, { planId, idempotencyKey: KEY });
      expect(omitted.status).toBe(200);
      expectReused(await post('/api/enrichment/requests', RUI, { planId, idempotencyKey: KEY, collectImages: true }));
    });
  });

  describe('cancel against the job claiming items', () => {
    /** The job's claim (src/brickfill/runs.py, RunStore.claim), as the job sends it. */
    const claim = (client: { query: pg.Pool['query'] }, jobRunId: number, limit = 100) =>
      client.query(
        `WITH picked AS (
           SELECT id FROM ${A}.work_item WHERE state = 'QUEUED' AND NOT cancel_requested
           ORDER BY priority DESC, created_at, id LIMIT $1 FOR UPDATE SKIP LOCKED
         )
         UPDATE ${A}.work_item w SET state = 'CLAIMED', job_run_id = $2, run_id = 'r', attempt = w.attempt + 1,
           started_at = now(), stage_at = now() FROM picked WHERE w.id = picked.id RETURNING w.id`,
        [limit, jobRunId]
      );
    const cancelRun = (id: number | string) =>
      callWith('post', '/api/runs/:id/cancel', { id: String(id) }, RUI, { reason: 'race' });

    it('a claim that commits while the cancel is waiting still ends with cancel_requested (deterministic interleaving)', async () => {
      const r = await request('rui@x.com');
      const queued = await item(r, E(21), 'QUEUED', { reserved_credits: 8 });
      const job = await pool.connect();
      try {
        await job.query('BEGIN');
        await claim(job, 6100); // claimed, not yet committed: the cancel cannot see it
        const cancelling = cancelRun(r);
        // wait until the cancel is blocked on the row the job holds
        for (let i = 0; i < 100; i += 1) {
          const waiting = await rows(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`
          );
          if (waiting.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await job.query('COMMIT');
        const reply = await cancelling;
        expect(reply.status).toBe(200);
        expect(reply.body).toMatchObject({ cancelled: 0, stopping: 1 });
      } finally {
        job.release();
      }
      const after = (await rows(`SELECT state, cancel_requested FROM ${A}.work_item WHERE id = $1`, [queued]))[0]!;
      expect(after).toMatchObject({ state: 'CLAIMED', cancel_requested: true });
    });

    it('an item cancelled before the claim cannot be claimed after it', async () => {
      const r = await request('rui@x.com');
      await item(r, E(21), 'QUEUED', { reserved_credits: 8 });
      await cancelRun(r);
      expect((await claim(pool, 6101)).rows).toEqual([]);
    });

    it('a cancel that holds the rows makes the claim skip them, and they end CANCELLED', async () => {
      const r = await request('rui@x.com');
      const queued = await item(r, E(21), 'QUEUED', { reserved_credits: 8 });
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM ${A}.work_item WHERE request_id = $1 FOR UPDATE`, [r]);
        expect((await claim(pool, 6102)).rows).toEqual([]); // SKIP LOCKED: not taken while the cancel holds it
        await holder.query(`UPDATE ${A}.work_item SET state = 'CANCELLED', reserved_credits = 0 WHERE id = $1`, [
          queued,
        ]);
        await holder.query('COMMIT');
      } finally {
        holder.release();
      }
      expect((await claim(pool, 6103)).rows).toEqual([]);
    });

    it('200 random interleavings of cancel and claim: every item ends cancelled, or claimed with the flag set', async () => {
      const pause = (max: number) => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * max)));
      for (let n = 0; n < 200; n += 1) {
        const r = await request('rui@x.com');
        const ids = [
          await item(r, String(7890000100000 + n * 2), 'QUEUED', { reserved_credits: 8 }),
          await item(r, String(7890000100001 + n * 2), 'QUEUED', { reserved_credits: 8 }),
        ];
        const [cancelled] = await Promise.all([
          pause(6).then(() => cancelRun(r)),
          pause(6).then(() => claim(pool, 6200 + n, 1 + (n % 2))),
        ]);
        expect(cancelled.status).toBe(200);
        const after = await rows(`SELECT state, cancel_requested FROM ${A}.work_item WHERE id = ANY($1)`, [ids]);
        for (const row of after) {
          const ok = row.state === 'CANCELLED' || (row.state === 'CLAIMED' && row.cancel_requested === true);
          expect(ok, `interleaving ${n}: ${JSON.stringify(after)}`).toBe(true);
        }
        // both items were open when the cancel ran: each was counted once, as cancelled or as stopping
        expect(Number(cancelled.body!.cancelled) + Number(cancelled.body!.stopping), `interleaving ${n}`).toBe(2);
      }
    });
  });

  describe('event log at start-up', () => {
    const createRunEvent = () =>
      pool.query(
        `CREATE TABLE IF NOT EXISTS ${R}.run_event (id BIGSERIAL PRIMARY KEY, run_id TEXT NOT NULL, job_run_id BIGINT, at TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL, params JSONB NOT NULL DEFAULT '{}'::jsonb)`
      );
    const runBranch = async () => (await rows(`SELECT event_id FROM ${A}.event_log WHERE event_id LIKE 'j:%'`)).length;

    it('adds the run branch once enrichment.run_event exists (refresh_event_log at app start)', async () => {
      await pool.query(`DROP TABLE IF EXISTS ${R}.run_event CASCADE`);
      await pool.query(`SELECT ${A}.refresh_event_log()`);
      // the job creates the table when its first run starts, after the migration had been applied
      await createRunEvent();
      await pool.query(`INSERT INTO ${R}.run_event (run_id, job_run_id, kind) VALUES ('run-1', 6001, 'STARTED')`);
      expect(await runBranch()).toBe(0); // the view was built before the table existed
      await refreshEventLog(pool, A);
      expect(await runBranch()).toBe(1);
      await refreshEventLog(pool, A); // idempotent
      expect(await runBranch()).toBe(1);
    });

    it('the module does it when the app starts, and a failure there never stops the start', async () => {
      await pool.query(`DROP TABLE IF EXISTS ${R}.run_event CASCADE`);
      await pool.query(`SELECT ${A}.refresh_event_log()`);
      await createRunEvent();
      await pool.query(`INSERT INTO ${R}.run_event (run_id, job_run_id, kind) VALUES ('run-2', 6002, 'FINISHED')`);
      expect(await runBranch()).toBe(0);
      await mount(); // the registry step
      expect(await runBranch()).toBe(1);
      const failing = { query: async () => Promise.reject(new Error('boom')) };
      await expect(refreshEventLog(failing, 'x')).resolves.toBeUndefined();
    });
  });
});
