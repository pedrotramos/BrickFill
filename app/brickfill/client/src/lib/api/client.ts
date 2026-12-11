import { z } from 'zod';
import i18n from '../../i18n';
import { ApiError, translateApiError } from '../api-errors';

/*
 * The typed way to call the app server: same-origin `/api/` paths only, JSON in and out, every 2xx body parsed by a
 * tolerant zod schema (unknown fields ignored), and 409s turned into a `ConflictError` the ConflictDialog renders.
 */

export interface ConflictChange {
  field: string | null;
  label: string | null;
  before: string | null;
  after: string | null;
}

/** What the server says about a refused save (`conflict` of a 409, design §4.13): who, when, what changed. */
export interface ConflictInfo {
  by: string | null;
  at: string | null;
  changes: ConflictChange[];
  /** The newest event id: a "keep mine" retry is based on it, so it is not refused again. */
  latestEventId: string | null;
}

function shown(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

const name = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);

/** Reads any `conflict` payload; never throws. */
export function parseConflict(raw: unknown): ConflictInfo {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const changes = Array.isArray(body.changes)
    ? body.changes
        .filter((change): change is Record<string, unknown> => Boolean(change) && typeof change === 'object')
        .map((change) => ({
          field: name(change.field),
          label: name(change.label),
          before: shown(change.before),
          after: shown(change.after),
        }))
    : [];
  return { by: name(body.by), at: name(body.at), changes, latestEventId: name(body.latestEventId) };
}

/** A save refused because someone else changed the object first (HTTP 409). */
export class ConflictError extends ApiError {
  readonly conflict: ConflictInfo;

  constructor(message: string, code: string | null, conflict: ConflictInfo) {
    super(message, 409, code);
    this.name = 'ConflictError';
    this.conflict = conflict;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** `errors:<KEY>` shown when the server gives no known code. */
  fallbackKey: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const SAME_ORIGIN_API = /^\/api\/[^\\]*$/;

function invalidResponse(status: number) {
  return new ApiError(i18n.t('errors:INVALID_RESPONSE'), status, 'INVALID_RESPONSE');
}

export function createApiClient(fetchImpl: FetchLike = (input, init) => fetch(input, init)) {
  return {
    async request<T>(url: string, schema: z.ZodType<T>, options: RequestOptions): Promise<T> {
      if (!SAME_ORIGIN_API.test(url)) throw new Error(`Refusing a non-API URL: ${url}`);
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetchImpl(url, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
        credentials: 'same-origin',
      });
      const raw = await response.text();
      let payload: unknown = null;
      try {
        payload = raw ? JSON.parse(raw) : null;
      } catch {
        if (response.ok) throw invalidResponse(response.status);
      }
      if (!response.ok) {
        const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
        const message = translateApiError(body, options.fallbackKey);
        const code = typeof body.code === 'string' ? body.code : null;
        if (response.status === 409) throw new ConflictError(message, code, parseConflict(body.conflict));
        throw new ApiError(message, response.status, code);
      }
      const parsed = schema.safeParse(payload);
      if (!parsed.success) throw invalidResponse(response.status);
      return parsed.data;
    },
  };
}

export const api = createApiClient();
