import { describe, expect, it } from 'vitest';
import { dayKey, dayLabel, exportFilename, groupByDay, relativeTime } from './format';

const NOW = new Date('2026-12-11T15:00:00Z');

describe('relative time', () => {
  it('says minutes, hours and days in the language of the page', () => {
    expect(relativeTime('2026-12-11T14:58:00Z', NOW, 'en')).toBe('2 minutes ago');
    expect(relativeTime('2026-12-11T12:00:00Z', NOW, 'en')).toBe('3 hours ago');
    expect(relativeTime('2026-12-08T15:00:00Z', NOW, 'en')).toBe('3 days ago');
    expect(relativeTime('2026-12-11T12:00:00Z', NOW, 'pt-BR')).toBe('há 3 horas');
    expect(relativeTime('2026-12-11T12:00:00Z', NOW, 'es')).toBe('hace 3 horas');
  });

  it('says "now" for the last seconds and for a clock that is slightly ahead', () => {
    expect(relativeTime('2026-12-11T14:59:40Z', NOW, 'en')).toBe('now');
    expect(relativeTime('2026-12-11T15:00:30Z', NOW, 'en')).toBe('now');
  });

  it('falls back to the text it was given when it is not a date', () => {
    expect(relativeTime('', NOW, 'en')).toBe('');
    expect(relativeTime('not a date', NOW, 'en')).toBe('not a date');
  });

  it('reads the microseconds Postgres sends', () => {
    expect(relativeTime('2026-12-11T12:00:00.123456Z', NOW, 'en')).toBe('3 hours ago');
  });
});

describe('days', () => {
  it('names today and yesterday, then the date', () => {
    const local = (text: string) => new Date(text);
    expect(dayLabel('2026-12-11T10:00:00', local('2026-12-11T18:00:00'), 'en')).toBe('today');
    expect(dayLabel('2026-12-10T23:00:00', local('2026-12-11T01:00:00'), 'en')).toBe('yesterday');
    expect(dayLabel('2026-12-01T10:00:00', local('2026-12-11T18:00:00'), 'en')).toMatch(/December/);
  });

  it('groups neighbours of the same local day, in the order they came', () => {
    const events = [
      { id: 'a:3', at: '2026-12-11T10:00:00' },
      { id: 'a:2', at: '2026-12-11T09:00:00' },
      { id: 'a:1', at: '2026-12-10T09:00:00' },
    ];
    const groups = groupByDay(events);
    expect(groups.map((group) => group.events.map((event) => event.id))).toEqual([['a:3', 'a:2'], ['a:1']]);
    expect(groups[0]?.key).toBe(dayKey('2026-12-11T10:00:00'));
    expect(groupByDay([])).toEqual([]);
  });
});

describe('the file of an export', () => {
  it('takes the name the server gave, when it is a plain file name', () => {
    expect(exportFilename('attachment; filename="brickfill-audit-2026-12-11.csv"', 'csv')).toBe(
      'brickfill-audit-2026-12-11.csv'
    );
  });

  it('never trusts a path or a odd name from a header', () => {
    expect(exportFilename('attachment; filename="../../etc/passwd"', 'csv')).toBe('brickfill-audit.csv');
    expect(exportFilename(null, 'jsonl')).toBe('brickfill-audit.jsonl');
  });
});
