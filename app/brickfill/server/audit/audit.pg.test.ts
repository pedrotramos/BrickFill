import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { renderMigration, runMigrations } from '../db/migrate';
import { ADMIN_HEADERS, mountAuditRoutes, REVIEWER_HEADERS } from './test-harness';

/**
 * BE-8 on a real Postgres: migration 040_events over a database that already holds rows, the append-only trigger,
 * the event_log view and the audit routes. Runs when BRICKFILL_TEST_PG=1 with discrete BRICKFILL_TEST_PG_HOST/_PORT/
 * _DATABASE/_USER/_PASSWORD (a throwaway database; never a URL). Skipped without the flag.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');

describe.skipIf(!enabled)('unified event log on Postgres', () => {
  const tag = `bfa_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  const env = { LAKEBASE_APP_SCHEMA: schemas.app.name };
  let pool: pg.Pool;
  let baselineOnly: string;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const call = () => mountAuditRoutes(pool, env);

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 4,
    });
    // a database as it is today: the baseline applied, rows written by the current writers
    baselineOnly = mkdtempSync(join(tmpdir(), 'bf-audit-'));
    copyFileSync(join(migrationsDir, '000_baseline.sql'), join(baselineOnly, '000_baseline.sql'));
    await runMigrations(pool, { directory: baselineOnly, schemas });
    await pool.query(
      `INSERT INTO ${A}.audit_event
         (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, created_at)
       VALUES
         ('7891234567895', 'REVIEW_UPDATED', 'review.status', 'IN_REVIEW', 'APPROVED',
          'Checked against the label.', 'rita@example.com', 'u-2', '2026-12-01T10:00:00Z'),
         ('7891234567895', 'ATTRIBUTE_OVERRIDDEN', 'attribute.color', 'Blue', 'Navy',
          'The label says navy.', 'rita@example.com', 'u-2', '2026-12-01T09:00:00Z'),
         ('7891234567895', 'ATTRIBUTE_OVERRIDE_SUPERSEDED', 'attribute.size', '42', NULL,
          'Concurrent edit deactivated: the most recent edit wins.', 'system', 'system', '2026-12-01T08:00:00Z')`
    );
    await pool.query(
      `INSERT INTO ${A}.settings_event
         (scope, scope_id, field_key, before_value, after_value, reason, actor, actor_id, created_at)
       VALUES ('app', 'global', 'content_language', '"en"'::jsonb, '"pt-BR"'::jsonb, 'Store in Brazil.',
               'ana.admin@example.com', 'u-1', '2026-12-01T07:00:00Z')`
    );
    await pool.query(
      `INSERT INTO ${A}.enrichment_request
         (run_id, product_eans, requested_by, requested_by_id, requested_at, state, finished_at)
       VALUES (555, ARRAY['7891234567895','7891234567896'], 'rui@example.com', 'u-3', '2026-12-01T06:00:00Z',
               'SUCCEEDED', '2026-12-01T06:30:00Z'),
              (556, ARRAY['7891234567897'], 'rui@example.com', 'u-3', '2026-12-01T11:00:00Z', 'RUNNING', NULL)`
    );
    await runMigrations(pool, { directory: migrationsDir, schemas });
  });

  afterAll(async () => {
    for (const schema of Object.values(schemas)) await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    await pool.end();
    rmSync(join(baselineOnly, '000_baseline.sql'));
    rmdirSync(baselineOnly);
  });

  describe('migration 040_events', () => {
    it('gives old audit rows actor_type PERSON and leaves the new columns empty', async () => {
      const old = await rows(
        `SELECT actor_type, object_kind, object_id, reason_code, run_id, rule_id, sample_ids, request_id
         FROM ${A}.audit_event WHERE actor <> 'system'`
      );
      expect(old).toHaveLength(2);
      for (const row of old) {
        expect(row).toEqual({
          actor_type: 'PERSON',
          object_kind: null,
          object_id: null,
          reason_code: null,
          run_id: null,
          rule_id: null,
          sample_ids: null,
          request_id: null,
        });
      }
    });

    it('accepts a new row with the new columns and refuses an unknown actor type', async () => {
      await pool.query(
        `INSERT INTO ${A}.audit_event (product_ean, event_type, actor, actor_id, actor_type, rule_id, sample_ids)
         VALUES ('7891234567899', 'IMAGE_REJECTED', 'image-check', 'job-1', 'AI', 'img.min_size', ARRAY['s1','s2'])`
      );
      await expect(
        pool.query(
          `INSERT INTO ${A}.audit_event (product_ean, event_type, actor, actor_type) VALUES ('1', 'X', 'x', 'ROBOT')`
        )
      ).rejects.toThrow(/check constraint/);
    });

    it('is recorded once: a second start applies nothing', async () => {
      const report = await runMigrations(pool, { directory: migrationsDir, schemas });
      expect(report.applied).toEqual([]);
      expect(report.skipped).toContain('040_events');
    });

    it('can run again over its own result (idempotent statements)', async () => {
      const text = renderMigration(readFileSync(join(migrationsDir, '040_events.sql'), 'utf8'), schemas, '040_events');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(text);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });
  });

  describe('append-only audit_event and settings_event', () => {
    it.each([
      ['UPDATE', (t: string) => `UPDATE ${A}.${t} SET reason = 'rewritten'`],
      ['UPDATE of no row', (t: string) => `UPDATE ${A}.${t} SET reason = 'x' WHERE false`],
      ['DELETE', (t: string) => `DELETE FROM ${A}.${t}`],
      ['DELETE of no row', (t: string) => `DELETE FROM ${A}.${t} WHERE false`],
      ['TRUNCATE', (t: string) => `TRUNCATE ${A}.${t}`],
    ])('rejects %s', async (_name, statement) => {
      for (const table of ['audit_event', 'settings_event']) {
        await expect(pool.query(statement(table)), table).rejects.toThrow(/append-only/);
      }
      expect(Number((await rows(`SELECT count(*) AS n FROM ${A}.settings_event`))[0].n)).toBeGreaterThan(0);
      expect((await rows(`SELECT reason FROM ${A}.audit_event WHERE event_type = 'REVIEW_UPDATED'`))[0].reason).toBe(
        'Checked against the label.'
      );
    });

    it('still takes new rows', async () => {
      await pool.query(
        `INSERT INTO ${A}.settings_event (scope, scope_id, field_key, after_value, actor, actor_id)
         VALUES ('category', 'shoes', 'content_profile', '"fashion"'::jsonb, 'ana.admin@example.com', 'u-1')`
      );
    });
  });

  describe('event_log', () => {
    const byAction = async (action: string) =>
      (await rows(`SELECT * FROM ${A}.event_log WHERE action = $1`, [action]))[0];

    it('has the columns of design 4.6, in order', async () => {
      const columns = await rows(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'event_log' ORDER BY ordinal_position`,
        [schemas.app.name]
      );
      expect(columns.map((c) => c.column_name)).toEqual([
        'event_id',
        'at',
        'actor_type',
        'actor',
        'actor_id',
        'action',
        'object_kind',
        'object_id',
        'field_key',
        'product_ean',
        'before',
        'after',
        'reason',
        'reason_code',
        'run_id',
        'rule_id',
        'sample_ids',
        'request_id',
        'source',
      ]);
    });

    it('unites the three sources that exist (no run_event table yet)', async () => {
      const sources = (await rows(`SELECT DISTINCT source FROM ${A}.event_log ORDER BY source`)).map((r) => r.source);
      expect(sources).toEqual(['audit', 'enrichment_request', 'settings']);
    });

    it('never repeats an event id across sources (every table counts ids from 1)', async () => {
      const [counts] = await rows(`SELECT count(*) AS n, count(DISTINCT event_id) AS d FROM ${A}.event_log`);
      expect(counts.n).toBe(counts.d);
      const ones = (await rows(`SELECT event_id FROM ${A}.event_log WHERE event_id ~ '^[a-z]:1(:|$)'`)).map(
        (r) => r.event_id
      );
      expect(ones).toEqual(expect.arrayContaining(['a:1', 's:1', 'r:1', 'r:1:end']));
    });

    it('shows a system-written audit row as SYSTEM', async () => {
      expect((await byAction('ATTRIBUTE_OVERRIDE_SUPERSEDED')).actor_type).toBe('SYSTEM');
    });

    it('answers who, what, when and why for an approval', async () => {
      const event = await byAction('REVIEW_UPDATED');
      expect(event).toMatchObject({
        actor_type: 'PERSON',
        actor: 'rita@example.com',
        object_kind: 'PRODUCT',
        object_id: '7891234567895',
        field_key: 'review.status',
        before: 'IN_REVIEW',
        after: 'APPROVED',
        reason: 'Checked against the label.',
      });
      expect(event.at.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    });

    it('answers who, what, when and why for an edit', async () => {
      expect(await byAction('ATTRIBUTE_OVERRIDDEN')).toMatchObject({
        actor: 'rita@example.com',
        field_key: 'attribute.color',
        before: 'Blue',
        after: 'Navy',
        reason: 'The label says navy.',
        at: new Date('2026-12-01T09:00:00Z'),
      });
    });

    it('answers who, what, when and why for a settings change', async () => {
      const [event] = await rows(`SELECT * FROM ${A}.event_log WHERE source = 'settings' ORDER BY at LIMIT 1`);
      expect(event).toMatchObject({
        actor_type: 'PERSON',
        actor: 'ana.admin@example.com',
        action: 'SETTING_CHANGED',
        object_kind: 'SETTING',
        object_id: 'app:global',
        field_key: 'content_language',
        before: 'en',
        after: 'pt-BR',
        reason: 'Store in Brazil.',
        at: new Date('2026-12-01T07:00:00Z'),
      });
    });

    it('answers who, what, when and why for an enrichment request and its end', async () => {
      const [requested, finished] = await rows(
        `SELECT * FROM ${A}.event_log WHERE source = 'enrichment_request' AND run_id = '555' ORDER BY at`
      );
      expect(requested).toMatchObject({
        actor_type: 'PERSON',
        actor: 'rui@example.com',
        action: 'ENRICHMENT_REQUESTED',
        object_kind: 'ENRICHMENT_REQUEST',
        after: { productEans: ['7891234567895', '7891234567896'] },
        reason_code: 'APP_REQUEST',
        at: new Date('2026-12-01T06:00:00Z'),
      });
      expect(finished).toMatchObject({
        actor_type: 'SYSTEM',
        action: 'ENRICHMENT_SUCCEEDED',
        reason_code: 'SUCCEEDED',
        at: new Date('2026-12-01T06:30:00Z'),
      });
      const open = await rows(`SELECT action FROM ${A}.event_log WHERE run_id = '556'`);
      expect(open.map((r) => r.action)).toEqual(['ENRICHMENT_REQUESTED']);
    });

    it('takes in run_event once its table exists and the view is refreshed (BE-6)', async () => {
      // TEST ONLY: the job-owned table of design 4.5, created here because BE-6 has not shipped it yet
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schemas.results.sql}`);
      await pool.query(
        `CREATE TABLE ${schemas.results.sql}.run_event (
           id BIGSERIAL PRIMARY KEY, run_id TEXT NOT NULL, job_run_id BIGINT, at TIMESTAMPTZ NOT NULL DEFAULT now(),
           kind TEXT NOT NULL, params JSONB NOT NULL DEFAULT '{}'::jsonb)`
      );
      await pool.query(
        `INSERT INTO ${schemas.results.sql}.run_event (run_id, job_run_id, at, kind, params) VALUES
           ('555', 42, '2026-12-01T06:05:00Z', 'BUDGET_EXHAUSTED', '{"code": "BUDGET_EXHAUSTED", "credits": 0}'),
           ('555', 42, '2026-12-01T06:01:00Z', 'RUN_STARTED', '{"actor_type": "AI"}')`
      );
      expect(await rows(`SELECT * FROM ${A}.event_log WHERE source = 'run_event'`)).toEqual([]);
      await pool.query(`SELECT ${A}.refresh_event_log()`);
      const events = await rows(`SELECT * FROM ${A}.event_log WHERE source = 'run_event' ORDER BY at`);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        event_id: expect.stringMatching(/^j:\d+$/),
        actor_type: 'SYSTEM',
        actor_id: '42',
        action: 'BUDGET_EXHAUSTED',
        object_kind: 'RUN',
        object_id: '555',
        run_id: '555',
        after: { code: 'BUDGET_EXHAUSTED', credits: 0 },
        reason_code: 'BUDGET_EXHAUSTED',
        at: new Date('2026-12-01T06:05:00Z'),
      });
      expect(events[0].actor_type).toBe('AI');
      const [counts] = await rows(`SELECT count(*) AS n, count(DISTINCT event_id) AS d FROM ${A}.event_log`);
      expect(counts.n).toBe(counts.d);
    });
  });

  describe('GET /api/audit', () => {
    beforeAll(async () => {
      // 130 events at the same instant: the cursor must break the tie by event id
      await pool.query(
        `INSERT INTO ${A}.audit_event (product_ean, event_type, field_key, reason, actor, actor_id, created_at)
         SELECT '7890000000001', 'EVIDENCE_ADDED', 'attribute.weight', 'bulk ' || n, 'bia@example.com', 'u-9',
                '2026-12-05T12:00:00.123456Z'
         FROM generate_series(1, 130) AS n`
      );
    });

    it('pages through the whole log with the cursor, without gaps or repeats', async () => {
      const get = call();
      const seen: string[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const reply = await get('/api/audit', cursor ? { cursor } : {});
        expect(reply.status).toBe(200);
        expect(reply.body!.events!.length).toBeLessThanOrEqual(50);
        seen.push(...reply.body!.events!.map((e) => String(e.id)));
        cursor = reply.body!.nextCursor;
        pages += 1;
      } while (cursor && pages < 20);
      const [total] = await rows(`SELECT count(*)::int AS n FROM ${A}.event_log`);
      expect(seen).toHaveLength(total.n);
      expect(new Set(seen).size).toBe(total.n);
    });

    it('keeps microseconds in the event time', async () => {
      const reply = await call()('/api/audit', { q: 'bulk 7' });
      expect(reply.body!.events![0]!.at).toBe('2026-12-05T12:00:00.123456Z');
    });

    it('filters by actor type, action, object and time', async () => {
      const get = call();
      const system = await get('/api/audit', { actorType: 'SYSTEM' });
      expect(system.body!.events!.map((e) => (e.actor as { type: string }).type)).not.toContain('PERSON');
      expect(system.body!.events!.length).toBeGreaterThan(0);
      const settings = await get('/api/audit', { object: 'SETTING' });
      expect(settings.body!.events!.every((e) => (e.object as { kind: string }).kind === 'SETTING')).toBe(true);
      const one = await get('/api/audit', { object: 'SETTING:app:global' });
      expect(one.body!.events).toHaveLength(1);
      const approvals = await get('/api/audit', { action: 'REVIEW_UPDATED' });
      expect(approvals.body!.events).toHaveLength(1);
      const window = await get('/api/audit', { from: '2026-12-01T06:00:00Z', to: '2026-12-01T07:00:00Z' });
      // from is inclusive, to exclusive (the settings change at 07:00 is out); the run events were added above
      expect(window.body!.events!.map((e) => e.action)).toEqual([
        'ENRICHMENT_SUCCEEDED',
        'BUDGET_EXHAUSTED',
        'RUN_STARTED',
        'ENRICHMENT_REQUESTED',
      ]);
    });

    it('treats hostile text as text', async () => {
      const get = call();
      for (const q of ["'; DROP TABLE audit_event; --", '%', '\\']) {
        const reply = await get('/api/audit', { q });
        expect(reply.status, q).toBe(200);
        expect(reply.body!.events, q).toEqual([]);
      }
      expect((await rows(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`${A}.audit_event`]))[0].ok).toBe(true);
    });

    it('finds an event by the words of its reason', async () => {
      const reply = await call()('/api/audit', { q: 'label says' });
      expect(reply.body!.events!.map((e) => e.action)).toEqual(['ATTRIBUTE_OVERRIDDEN']);
    });
  });

  describe('GET /api/audit/export', () => {
    it('is refused while team_member does not exist', async () => {
      expect((await call()('/api/audit/export', { format: 'csv' }, ADMIN_HEADERS)).status).toBe(403);
    });

    describe('with a team', () => {
      beforeAll(async () => {
        // TEST ONLY: team_member in the shape of design 4.2 (BE-4 ships the real one)
        await pool.query(
          `CREATE TABLE ${A}.team_member (email TEXT PRIMARY KEY CHECK (email = lower(email)), roles TEXT[] NOT NULL,
             active BOOLEAN NOT NULL DEFAULT TRUE)`
        );
        await pool.query(
          `INSERT INTO ${A}.team_member (email, roles, active) VALUES
             ('ana.admin@example.com', '{ADMIN}', TRUE), ('rita@example.com', '{REVIEWER}', TRUE),
             ('old.admin@example.com', '{ADMIN}', FALSE)`
        );
      });

      it('is refused to a member who is not ADMIN, and to an inactive ADMIN', async () => {
        expect((await call()('/api/audit/export', { format: 'csv' }, REVIEWER_HEADERS)).status).toBe(403);
        const old = { 'x-forwarded-email': 'old.admin@example.com', 'x-forwarded-user': '7' };
        expect((await call()('/api/audit/export', { format: 'csv' }, old)).status).toBe(403);
      });

      it('exports every matching event as CSV', async () => {
        const reply = await call()('/api/audit/export', { format: 'csv' }, ADMIN_HEADERS);
        expect(reply.status).toBe(200);
        const [total] = await rows(`SELECT count(*)::int AS n FROM ${A}.event_log`);
        const lines = reply.text.split('\r\n').filter(Boolean);
        expect(lines[0]).toMatch(/^event_id,at,actor_type,actor,actor_id,action/);
        // one reason holds a comma, none a line break: one line per event
        expect(lines).toHaveLength(total.n + 1);
        expect(reply.headers['x-export-truncated']).toBe('false');
      });

      it('applies the filters to the JSON lines export', async () => {
        const reply = await call()('/api/audit/export', { format: 'jsonl', object: 'SETTING' }, ADMIN_HEADERS);
        const events = reply.text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events.length).toBeGreaterThan(0);
        expect(events.every((e) => e.object_kind === 'SETTING')).toBe(true);
        expect(events.find((e) => e.object_id === 'app:global')).toMatchObject({ before: 'en', after: 'pt-BR' });
      });
    });
  });
});
