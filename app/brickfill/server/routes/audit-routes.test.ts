import { describe, expect, it } from 'vitest';
import { ADMIN_HEADERS as ADMIN, mountAuditRoutes, REVIEWER_HEADERS as REVIEWER } from '../audit/test-harness';

const eventRow = (n: number) => ({
  event_id: `a:${n}`,
  at_text: `2026-12-01T10:00:${String(59 - (n % 60)).padStart(2, '0')}.000000Z`,
  actor_type: 'PERSON',
  actor: 'rita@example.com',
  actor_id: '2',
  action: 'REVIEW_UPDATED',
  object_kind: 'PRODUCT',
  object_id: '7891234567895',
  field_key: 'review.status',
  product_ean: '7891234567895',
  before: 'IN_REVIEW',
  after: 'APPROVED',
  reason: 'checked',
  reason_code: null,
  run_id: null,
  rule_id: null,
  sample_ids: null,
  request_id: null,
  source: 'audit',
});

/**
 * A fake database: `team_member` exists with ana.admin as ADMIN unless told otherwise; event_log answers with
 * `events` rows (cut to the query's LIMIT).
 */
function fakeDb(options: { events?: number; teamTable?: boolean; admins?: string[]; fail?: boolean } = {}) {
  const { events = 3, teamTable = true, admins = ['ana.admin@example.com'], fail = false } = options;
  const queries: { text: string; params: unknown[] }[] = [];
  return {
    queries,
    async query(text: string, params: unknown[] = []) {
      queries.push({ text, params });
      if (fail) throw new Error('connection refused');
      if (/to_regclass/.test(text)) return { rows: [{ exists: teamTable }] };
      if (/team_member/.test(text)) {
        const email = String(params[0]);
        return { rows: admins.includes(email) ? [{ found: 1 }] : [] };
      }
      if (/count\(\*\)/.test(text)) return { rows: [{ n: Math.min(events, Number(params[params.length - 1])) }] };
      if (/event_log/.test(text)) {
        const limit = Number(params[params.length - 1]);
        return { rows: Array.from({ length: Math.min(events, limit) }, (_unused, i) => eventRow(i + 1)) };
      }
      return { rows: [] };
    },
  };
}

const mount = (db: ReturnType<typeof fakeDb>) => mountAuditRoutes(db);

describe('GET /api/audit', () => {
  it('refuses a request without an identified user', async () => {
    const reply = await mount(fakeDb())('/api/audit', {}, {});
    expect(reply.status).toBe(401);
    expect(reply.body?.code).toBe('UNIDENTIFIED_USER');
  });

  it('answers 400 with a code for a malformed filter, without querying', async () => {
    const db = fakeDb();
    const reply = await mount(db)('/api/audit', { actorType: 'ROBOT' });
    expect(reply.status).toBe(400);
    expect(reply.body?.code).toBe('INVALID_AUDIT_QUERY');
    expect(db.queries.filter((q) => /event_log/.test(q.text))).toHaveLength(0);
  });

  it('returns a page of events and no cursor when it is the last page', async () => {
    const reply = await mount(fakeDb({ events: 3 }))('/api/audit');
    expect(reply.status).toBe(200);
    expect(reply.body?.events).toHaveLength(3);
    expect(reply.body?.nextCursor).toBeNull();
  });

  it('returns 50 events and a cursor when there are more', async () => {
    const reply = await mount(fakeDb({ events: 80 }))('/api/audit');
    expect(reply.body?.events).toHaveLength(50);
    expect(reply.body?.nextCursor).toEqual(expect.any(String));
  });

  it('answers an empty log with an empty page', async () => {
    const reply = await mount(fakeDb({ events: 0 }))('/api/audit');
    expect(reply.body).toEqual({ events: [], nextCursor: null });
  });

  it('answers 500 with a code when the database fails', async () => {
    const reply = await mount(fakeDb({ fail: true }))('/api/audit');
    expect(reply.status).toBe(500);
    expect(reply.body?.code).toBe('AUDIT_LOAD_FAILED');
  });
});

describe('GET /api/audit/export', () => {
  it('refuses a request without an identified user', async () => {
    const reply = await mount(fakeDb())('/api/audit/export', { format: 'csv' }, {});
    expect(reply.status).toBe(401);
  });

  it('refuses a signed-in user who is not ADMIN', async () => {
    const db = fakeDb();
    const reply = await mount(db)('/api/audit/export', { format: 'csv' }, REVIEWER);
    expect(reply.status).toBe(403);
    expect(reply.body?.code).toBe('AUDIT_EXPORT_FORBIDDEN');
    expect(db.queries.filter((q) => /event_log/.test(q.text))).toHaveLength(0);
  });

  it('is closed when the team table does not exist yet (no one is ADMIN before BE-4)', async () => {
    const reply = await mount(fakeDb({ teamTable: false }))('/api/audit/export', { format: 'csv' }, ADMIN);
    expect(reply.status).toBe(403);
  });

  it('is closed when the role lookup fails', async () => {
    const reply = await mount(fakeDb({ fail: true }))('/api/audit/export', { format: 'csv' }, ADMIN);
    expect(reply.status).toBe(403);
  });

  it('looks the admin up by the lower-cased e-mail', async () => {
    const db = fakeDb();
    await mount(db)('/api/audit/export', { format: 'csv' }, ADMIN);
    const lookup = db.queries.find((q) => /team_member/.test(q.text) && !/to_regclass/.test(q.text));
    expect(lookup?.params[0]).toBe('ana.admin@example.com');
  });

  it.each([{}, { format: 'xlsx' }, { format: ['csv', 'jsonl'] }])('answers 400 for the format %j', async (query) => {
    const reply = await mount(fakeDb())('/api/audit/export', query, ADMIN);
    expect(reply.status).toBe(400);
    expect(reply.body?.code).toBe('INVALID_AUDIT_QUERY');
  });

  it('answers 400 for a malformed filter', async () => {
    const reply = await mount(fakeDb())('/api/audit/export', { format: 'csv', from: 'yesterday' }, ADMIN);
    expect(reply.status).toBe(400);
  });

  it('streams a CSV attachment for an ADMIN', async () => {
    const reply = await mount(fakeDb({ events: 3 }))('/api/audit/export', { format: 'csv' }, ADMIN);
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toMatch(/^text\/csv/);
    expect(reply.headers['content-disposition']).toMatch(/^attachment; filename="brickfill-audit-.*\.csv"$/);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text.split('\r\n').filter(Boolean)).toHaveLength(4);
    expect(reply.ended).toBe(true);
  });

  it('streams JSON lines for an ADMIN', async () => {
    const reply = await mount(fakeDb({ events: 2 }))('/api/audit/export', { format: 'jsonl' }, ADMIN);
    expect(reply.headers['content-type']).toMatch(/^application\/x-ndjson/);
    expect(
      reply.text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).event_id)
    ).toEqual(['a:1', 'a:2']);
  });

  it('tells the client the cap of the export', async () => {
    const reply = await mount(fakeDb({ events: 1 }))('/api/audit/export', { format: 'csv' }, ADMIN);
    expect(reply.headers['x-export-limit']).toBe('100000');
    expect(reply.headers['x-export-truncated']).toBe('false');
  });
});
