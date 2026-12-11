import { describe, expect, it } from 'vitest';
import { csvCell, csvHeader, csvLine, exceedsCap, EXPORT_CAP, EXPORT_COLUMNS, jsonlLine, writeExport } from './export';

describe('csvCell', () => {
  it('writes plain text as is', () => {
    expect(csvCell('APPROVED')).toBe('APPROVED');
  });

  it('writes nothing for null', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });

  it('quotes commas, quotes and line breaks (RFC 4180)', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line 1\nline 2')).toBe('"line 1\nline 2"');
    expect(csvCell('cr\rhere')).toBe('"cr\rhere"');
  });

  it.each(['=HYPERLINK("https://evil.example")', '+1+1', '-2+3', '@SUM(A1)', '\tTAB', '\rCR'])(
    'neutralizes a spreadsheet formula: %j',
    (value) => {
      const cell = csvCell(value);
      expect(cell.replace(/^"/, '').startsWith("'")).toBe(true);
    }
  );

  it('writes objects and lists as JSON', () => {
    expect(csvCell({ productEans: ['1', '2'] })).toBe('"{""productEans"":[""1"",""2""]}"');
    expect(csvCell(['s1', 's2'])).toBe('"[""s1"",""s2""]"');
  });

  it('writes dates in ISO 8601', () => {
    expect(csvCell(new Date('2026-12-01T10:00:00.000Z'))).toBe('2026-12-01T10:00:00.000Z');
  });
});

const row = {
  event_id: 'a:1',
  at_text: '2026-12-01T10:00:00.123456Z',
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
  reason: 'ok, checked',
  reason_code: null,
  run_id: null,
  rule_id: null,
  sample_ids: null,
  request_id: null,
  source: 'audit',
};

describe('the export lines', () => {
  it('has one CSV header per column, in order', () => {
    expect(csvHeader()).toBe(`${EXPORT_COLUMNS.join(',')}\r\n`);
    expect(EXPORT_COLUMNS[0]).toBe('event_id');
    expect(EXPORT_COLUMNS).toContain('actor_id');
  });

  it('writes one CSV line per row with the columns of the header', () => {
    expect(csvLine(row)).toBe(
      'a:1,2026-12-01T10:00:00.123456Z,PERSON,rita@example.com,123,REVIEW_UPDATED,PRODUCT,7891234567895,' +
        'review.status,7891234567895,IN_REVIEW,APPROVED,"ok, checked",,,,,,audit\r\n'
    );
  });

  it('writes one JSON object per line with the same columns', () => {
    const line = jsonlLine({ ...row, reason: 'two\nlines' });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    const parsed = JSON.parse(line);
    expect(Object.keys(parsed)).toEqual([...EXPORT_COLUMNS]);
    expect(parsed.at).toBe('2026-12-01T10:00:00.123456Z');
    expect(parsed.reason).toBe('two\nlines');
  });
});

/** A fake event_log: rows a:N..a:1, newest first; answers the keyset query of writeExport page by page. */
function fakeLog(total: number) {
  const all = Array.from({ length: total }, (_unused, index) => {
    const n = total - index;
    return { ...row, event_id: `a:${String(n).padStart(6, '0')}`, at_text: '2026-12-01T10:00:00.000000Z' };
  });
  const queries: { text: string; params: unknown[] }[] = [];
  return {
    queries,
    db: {
      async query(text: string, params: unknown[] = []) {
        queries.push({ text, params });
        const limit = Number(params[params.length - 1]);
        const after = text.includes('(at, event_id) <') ? String(params[params.length - 2]) : null;
        const rows = all.filter((item) => after === null || item.event_id < after).slice(0, limit);
        return { rows };
      },
    },
  };
}

describe('exceedsCap', () => {
  const counting = (n: number) => {
    const seen: unknown[][] = [];
    return {
      seen,
      db: {
        async query(_text: string, params: unknown[] = []) {
          seen.push(params);
          return { rows: [{ n: Math.min(n, Number(params[params.length - 1])) }] };
        },
      },
    };
  };

  it('is false at the cap and true past it, counting at most one row past the cap', async () => {
    const atCap = counting(5);
    expect(await exceedsCap(atCap.db, '"app"', {}, 5)).toBe(false);
    const counted = atCap.seen[0]!;
    expect(counted[counted.length - 1]).toBe(6);
    expect(await exceedsCap(counting(6).db, '"app"', {}, 5)).toBe(true);
  });
});

describe('writeExport', () => {
  it('caps the export at 100,000 rows', () => {
    expect(EXPORT_CAP).toBe(100_000);
  });

  it('writes every row in pages, each page starting after the last row of the previous one', async () => {
    const { db, queries } = fakeLog(25);
    const chunks: string[] = [];
    const result = await writeExport(
      db,
      '"app"',
      {},
      'jsonl',
      { write: (chunk) => void chunks.push(chunk) },
      {
        batch: 10,
        cap: 1000,
      }
    );
    expect(result).toEqual({ rows: 25 });
    const ids = chunks
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).event_id);
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
    expect(queries).toHaveLength(3);
  });

  it('stops at the cap', async () => {
    const { db } = fakeLog(25);
    const chunks: string[] = [];
    const result = await writeExport(
      db,
      '"app"',
      {},
      'csv',
      { write: (chunk) => void chunks.push(chunk) },
      {
        batch: 10,
        cap: 12,
      }
    );
    expect(result).toEqual({ rows: 12 });
    const lines = chunks.join('').split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(13); // header + 12 rows
  });

  it('writes only the CSV header when nothing matches', async () => {
    const { db } = fakeLog(0);
    const chunks: string[] = [];
    await writeExport(db, '"app"', {}, 'csv', { write: (chunk) => void chunks.push(chunk) });
    expect(chunks.join('')).toBe(csvHeader());
  });

  it('waits for the sink when it asks to (back-pressure)', async () => {
    const { db } = fakeLog(3);
    let waited = 0;
    await writeExport(db, '"app"', {}, 'jsonl', {
      write: () => false,
      drain: async () => {
        waited += 1;
      },
    });
    expect(waited).toBeGreaterThan(0);
  });
});
