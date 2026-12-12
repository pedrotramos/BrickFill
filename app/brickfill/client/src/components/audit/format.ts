/*
 * Time and files for the audit screen, as pure functions: the clock and the language are arguments so the tests do not
 * depend on either. Postgres sends microseconds; `Date` reads them (it keeps the milliseconds).
 */

function parse(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];

/** "3 hours ago" in the page language; "now" for the last half minute, whichever way the two clocks differ. */
export function relativeTime(at: string, now: Date, language: string): string {
  const date = parse(at);
  if (!date) return at;
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  if (Math.abs(seconds) < 45) return rtf.format(0, 'second');
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size)
      return new Intl.RelativeTimeFormat(language, { numeric: 'always' }).format(Math.trunc(seconds / size), unit);
  }
  return new Intl.RelativeTimeFormat(language, { numeric: 'always' }).format(Math.trunc(seconds / 60), 'minute');
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The local calendar day of a time, `YYYY-MM-DD`. */
export function dayKey(at: string): string {
  const date = parse(at);
  return date ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : '';
}

/** "today", "yesterday", or the date in full, in the page language (the caller upper-cases the first letter). */
export function dayLabel(at: string, now: Date, language: string): string {
  const date = parse(at);
  if (!date) return at;
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(date) - start(now)) / 86_400_000);
  if (days === 0 || days === -1) return new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(days, 'day');
  return new Intl.DateTimeFormat(language, { dateStyle: 'long' }).format(date);
}

/** Consecutive events of the same local day, newest first as they come. */
export function groupByDay<T extends { at: string }>(
  events: readonly T[]
): Array<{ key: string; at: string; events: T[] }> {
  const groups: Array<{ key: string; at: string; events: T[] }> = [];
  for (const event of events) {
    const key = dayKey(event.at);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.events.push(event);
    else groups.push({ key, at: event.at, events: [event] });
  }
  return groups;
}

/** The file name the server proposed when it is a plain one; otherwise ours. Never a path. */
export function exportFilename(disposition: string | null, format: string): string {
  const match = disposition ? /filename="([^"]+)"/.exec(disposition) : null;
  const name = match?.[1];
  return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(name) && !name.includes('..')
    ? name
    : `brickfill-audit.${format}`;
}
