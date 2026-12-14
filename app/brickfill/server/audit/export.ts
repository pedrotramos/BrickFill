import type { Row } from '../settings-events';
import { eventLogQuery, type AuditFilters } from './event-log';

/** GET /api/audit/export: the filtered event log as CSV or JSON lines, streamed page by page, at most EXPORT_CAP rows. */

export const EXPORT_CAP = 100_000;
export const EXPORT_BATCH = 1000;
export const EXPORT_FORMATS = ['csv', 'jsonl'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_COLUMNS = [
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
] as const;

interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}

/** Where the export goes: a response, in the route. `write` returning false means "wait for drain". */
export interface ExportSink {
  write(chunk: string): boolean | void;
  drain?(): Promise<void>;
}

// A cell a spreadsheet would run as a formula (OWASP CSV injection): prefixed with a quote so it reads as text.
const FORMULA = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let cell =
    value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (FORMULA.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/** The value of one export column for a row of eventLogQuery (`at` is the microsecond UTC text). */
const columnValue = (row: Row, column: (typeof EXPORT_COLUMNS)[number]) =>
  column === 'at' ? (row.at_text ?? null) : (row[column] ?? null);

export const csvHeader = () => `${EXPORT_COLUMNS.join(',')}\r\n`;

export const csvLine = (row: Row) =>
  `${EXPORT_COLUMNS.map((column) => csvCell(columnValue(row, column))).join(',')}\r\n`;

export const jsonlLine = (row: Row) =>
  `${JSON.stringify(Object.fromEntries(EXPORT_COLUMNS.map((column) => [column, columnValue(row, column)])))}\n`;

/** Whether more than `cap` events match: counts at most cap + 1 rows. */
export async function exceedsCap(db: Db, S: string, filters: AuditFilters, cap: number = EXPORT_CAP) {
  const page = eventLogQuery(S, filters, cap + 1);
  const result = await db.query(`SELECT count(*)::int AS n FROM (${page.text}) AS capped`, page.params);
  return Number(result.rows[0]?.n ?? 0) > cap;
}

/**
 * Writes the events matching `filters`, newest first, in pages of `batch` rows (keyset on the cursor of the last
 * row), so memory stays bounded whatever the size of the log. Stops at `cap` rows.
 */
export async function writeExport(
  db: Db,
  S: string,
  filters: AuditFilters,
  format: ExportFormat,
  sink: ExportSink,
  options: { batch?: number; cap?: number } = {}
): Promise<{ rows: number }> {
  const { batch = EXPORT_BATCH, cap = EXPORT_CAP } = options;
  const line = format === 'csv' ? csvLine : jsonlLine;
  const write = async (chunk: string) => {
    if (sink.write(chunk) === false && sink.drain) await sink.drain();
  };
  if (format === 'csv') await write(csvHeader());
  let written = 0;
  let cursor = filters.cursor;
  while (written < cap) {
    const size = Math.min(batch, cap - written);
    const page = eventLogQuery(S, { ...filters, cursor }, size);
    const { rows } = await db.query(page.text, page.params);
    if (rows.length) await write(rows.map(line).join(''));
    written += rows.length;
    if (rows.length < size) break;
    const last = rows[rows.length - 1]!;
    cursor = { at: String(last.at_text), eventId: String(last.event_id) };
  }
  return { rows: written };
}
