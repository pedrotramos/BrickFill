import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  auditEvent,
  decodeCursor,
  encodeCursor,
  eventLogQuery,
  PAGE_SIZE,
  parseAuditFilters,
  type AuditFilters,
} from './event-log';

const S = '"brickfill_app"';
const filtersOf = (query: Record<string, unknown>): AuditFilters => {
  const parsed = parseAuditFilters(query);
  if ('error' in parsed) throw new Error(`unexpected error: ${parsed.error}`);
  return parsed.filters;
};
const errorOf = (query: Record<string, unknown>) => {
  const parsed = parseAuditFilters(query);
  return 'error' in parsed ? parsed.error : undefined;
};

describe('parseAuditFilters', () => {
  it('has no filter for an empty query', () => {
    expect(filtersOf({})).toEqual({});
  });

  it('reads every filter of GET /api/audit', () => {
    const cursor = encodeCursor({ at: '2026-12-01T10:00:00.123456Z', eventId: 'a:42' });
    expect(
      filtersOf({
        actorType: 'AI',
        q: '  shoe  ',
        from: '2026-12-01',
        to: '2026-12-02T00:00:00Z',
        action: 'REVIEW_UPDATED',
        object: 'PRODUCT:7891234567895',
        cursor,
      })
    ).toEqual({
      actorType: 'AI',
      q: 'shoe',
      from: '2026-12-01',
      to: '2026-12-02T00:00:00Z',
      action: 'REVIEW_UPDATED',
      objectKind: 'PRODUCT',
      objectId: '7891234567895',
      cursor: { at: '2026-12-01T10:00:00.123456Z', eventId: 'a:42' },
    });
  });

  it('takes an object kind alone', () => {
    expect(filtersOf({ object: 'SETTING' })).toEqual({ objectKind: 'SETTING' });
  });

  it('keeps the colons of an object id (settings ids are scope:scope_id)', () => {
    expect(filtersOf({ object: 'SETTING:category:shoes' })).toEqual({
      objectKind: 'SETTING',
      objectId: 'category:shoes',
    });
  });

  it('ignores a blank text search', () => {
    expect(filtersOf({ q: '   ' })).toEqual({});
  });

  it.each([
    ['an unknown actor type', { actorType: 'ROBOT' }],
    ['a lower-case actor type', { actorType: 'person' }],
    ['a repeated parameter', { action: ['APPROVED', 'IN_REVIEW'] }],
    ['an object filter given as an object', { object: { kind: 'PRODUCT' } }],
    ['an action with SQL in it', { action: "APPROVED' OR '1'='1" }],
    ['an object kind with SQL in it', { object: 'PRODUCT;DROP TABLE x:1' }],
    ['an object id over 200 characters', { object: `PRODUCT:${'9'.repeat(201)}` }],
    ['a text search over 200 characters', { q: 'x'.repeat(201) }],
    ['a date that does not exist', { from: '2026-02-30' }],
    ['a date in another format', { from: '01/12/2026' }],
    ['a datetime without a zone', { to: '2026-12-01T10:00:00' }],
    ['a cursor that is not ours', { cursor: 'not-a-cursor' }],
  ])('rejects %s', (_name, query) => {
    expect(errorOf(query)).toEqual(expect.any(String));
  });
});

describe('the cursor', () => {
  it('round-trips the position of the last row (microseconds and event id)', () => {
    const position = { at: '2026-12-01T10:00:00.000001Z', eventId: 'r:9:end' };
    expect(decodeCursor(encodeCursor(position))).toEqual(position);
  });

  it.each([
    ['empty', ''],
    ['not base64 JSON', Buffer.from('hello').toString('base64url')],
    ['a JSON object', Buffer.from(JSON.stringify({ at: 'x', eventId: 'a:1' })).toString('base64url')],
    ['a bad timestamp', Buffer.from(JSON.stringify(['yesterday', 'a:1'])).toString('base64url')],
    ['an unknown id prefix', Buffer.from(JSON.stringify(['2026-12-01T10:00:00.000000Z', 'x:1'])).toString('base64url')],
    [
      'SQL in the id',
      Buffer.from(JSON.stringify(['2026-12-01T10:00:00.000000Z', "a:1' OR 1=1 --"])).toString('base64url'),
    ],
    ['too long', 'A'.repeat(500)],
  ])('is refused when %s', (_name, text) => {
    expect(decodeCursor(text)).toBeNull();
  });
});

describe('eventLogQuery', () => {
  it('orders newest first with the event id as tiebreaker and fetches one row past the page', () => {
    const query = eventLogQuery(S, {}, PAGE_SIZE + 1);
    expect(query.text).toMatch(/FROM "brickfill_app"\.event_log/);
    expect(query.text).toMatch(/ORDER BY at DESC, event_id DESC/);
    expect(query.params[query.params.length - 1]).toBe(51);
  });

  it('passes every filter value as a parameter, never inside the SQL text', () => {
    const query = eventLogQuery(
      S,
      filtersOf({
        actorType: 'PERSON',
        action: 'APPROVED',
        object: 'PRODUCT:7891234567895',
        from: '2026-12-01',
        to: '2026-12-02',
        q: "50%_off'",
        cursor: encodeCursor({ at: '2026-12-01T10:00:00.000000Z', eventId: 's:7' }),
      }),
      10
    );
    for (const value of ['PERSON', 'APPROVED', '7891234567895', '2026-12-01', "50%_off'", 's:7']) {
      expect(query.text).not.toContain(value);
    }
    expect(query.params).toEqual(
      expect.arrayContaining(['PERSON', 'APPROVED', 'PRODUCT', '7891234567895', '2026-12-01', '2026-12-02', 's:7'])
    );
  });

  it('searches the event id too, so a pasted `a:12` finds its event', () => {
    const query = eventLogQuery(S, filtersOf({ q: 'a:12' }), 10);
    expect(query.text).toMatch(/concat_ws\([^)]*\bevent_id\b[^)]*\)\s+ILIKE/);
    expect(query.params).toContain('%a:12%');
  });

  it('escapes LIKE wildcards in the text search, so % and _ match themselves', () => {
    const query = eventLogQuery(S, filtersOf({ q: '50%_off\\' }), 10);
    expect(query.params).toContain('%50\\%\\_off\\\\%');
  });
});

describe('auditEvent', () => {
  it('maps a view row to the API shape (who, what, when, why)', () => {
    expect(
      auditEvent({
        event_id: 'a:1',
        at_text: '2026-12-01T10:00:00.123456Z',
        at: new Date('2026-12-01T10:00:00.123Z'),
        actor_type: 'PERSON',
        actor: 'rita@example.com',
        actor_id: '123',
        action: 'REVIEW_UPDATED',
        object_kind: 'PRODUCT',
        object_id: '7891234567895',
        field_key: 'review.status',
        product_ean: '7891234567895',
        before: 'IN_REVIEW',
        after: 'APPROVED',
        reason: 'Checked against the label.',
        reason_code: null,
        run_id: 'run-1',
        rule_id: null,
        sample_ids: null,
        request_id: null,
        source: 'audit',
      })
    ).toEqual({
      id: 'a:1',
      at: '2026-12-01T10:00:00.123456Z',
      actor: { type: 'PERSON', name: 'rita@example.com' },
      action: 'REVIEW_UPDATED',
      object: { kind: 'PRODUCT', id: '7891234567895', label: 'review.status' },
      productEan: '7891234567895',
      before: 'IN_REVIEW',
      after: 'APPROVED',
      reason: 'Checked against the label.',
      reasonCode: null,
      runId: 'run-1',
      ruleId: null,
      sampleIds: null,
      requestId: null,
      source: 'audit',
    });
  });
});

describe('event ids are unique across the sources of event_log', () => {
  const migration = readFileSync(join(__dirname, '..', 'migrations', '040_events.sql'), 'utf8');

  it('gives each source its own id prefix', () => {
    const prefixes = [...migration.matchAll(/'([a-z]):'\s*\|\|/g)].map((match) => match[1]);
    expect(new Set(prefixes)).toEqual(new Set(['a', 's', 'r', 'j']));
  });

  it('keeps every source on one prefix (no prefix shared by two tables)', () => {
    const byPrefix = new Map<string, Set<string>>();
    for (const match of migration.matchAll(/'([a-z]):'\s*\|\|\s*(\w+)\.id/g)) {
      byPrefix.set(match[1]!, (byPrefix.get(match[1]!) ?? new Set()).add(match[2]!));
    }
    const aliases = [...byPrefix.values()].map((set) => [...set]);
    for (const set of aliases) expect(set).toHaveLength(1);
    expect(new Set(aliases.flat()).size).toBe(aliases.length);
  });

  it('suffixes the second row of an enrichment request, so requested and finished never share an id', () => {
    expect(migration).toMatch(/'r:'\s*\|\|\s*\w+\.id::text\s*\|\|\s*':end'/);
  });
});
