import { ApiError, translateApiError } from './api-errors';
import { parseExplain, type Explain, type RuleKeyConflict, ruleConflictFrom } from './rules';
import type { CategorySetting, CategorySettingBody, SettingsScope } from './settings';
import { loadTemplates, type CategoryTemplate, type TemplateBody, type TemplatesState } from './editors';

/*
 * Calls of the Rules screen. They differ from the older save helpers in one way: a refused save keeps the response
 * body (`RulesApiError.body`), because a 409 tells two different stories (someone saved first, or a template and an
 * override of the same category set one rule) and the screen needs `keys`, `conflict` and `currentRevision` to say which.
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export class RulesApiError extends ApiError {
  readonly body: unknown;

  constructor(message: string, status: number, code: string | null, body: unknown) {
    super(message, status, code);
    this.name = 'RulesApiError';
    this.body = body;
  }
}

async function request<T>(url: string, init: RequestInit, fallbackKey: string): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const payload = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown };
    throw new RulesApiError(
      translateApiError(payload, fallbackKey),
      response.status,
      typeof payload.code === 'string' ? payload.code : null,
      body
    );
  }
  return (await response.json()) as T;
}

export async function loadExplain(categoryId: string, signal?: AbortSignal): Promise<Explain> {
  const body = await request<unknown>(
    `/api/rules/${encodeURIComponent(categoryId)}`,
    { signal },
    'errors:RULES_LOAD_FAILED'
  );
  const explain = parseExplain(body);
  if (!explain) throw new RulesApiError('', 502, 'RULES_LOAD_FAILED', body);
  return explain;
}

const scopePath = (scope: SettingsScope, id: string) =>
  `/api/settings/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`;

export const putScopeOverrides = (scope: SettingsScope, id: string, body: CategorySettingBody) =>
  request<CategorySetting>(
    scopePath(scope, id),
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) },
    'errors:SETTINGS_SAVE_FAILED'
  );

export const putTemplateOverrides = (id: string, body: TemplateBody) =>
  request<CategoryTemplate>(
    `/api/category-templates/${encodeURIComponent(id)}`,
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) },
    'errors:TEMPLATE_SAVE_FAILED'
  );

/** The two meanings of a 409 on these routes. */
export function conflictKind(error: unknown): 'keys' | 'version' | null {
  if (!(error instanceof RulesApiError) || error.status !== 409) return null;
  return ruleConflictFrom(error.body) ? 'keys' : 'version';
}

export function keyConflictOf(error: unknown): RuleKeyConflict | null {
  return error instanceof RulesApiError ? ruleConflictFrom(error.body) : null;
}

// --- criticality (design 4.7) ----------------------------------------------------------------------------------------

export type Criticality = 'CRITICAL' | 'STANDARD' | 'EDITORIAL';
export const CRITICALITIES: readonly Criticality[] = ['CRITICAL', 'STANDARD', 'EDITORIAL'];

export interface AttributeCriticality {
  attributeId: string;
  name: string | null;
  unit: string | null;
  role: string | null;
  default: Criticality;
  override: Criticality | null;
  effective: Criticality;
  revision: number;
}

const isCriticality = (value: unknown): value is Criticality => CRITICALITIES.includes(value as Criticality);

/** Tolerant read of `GET /api/criticality/:subcategoryId`. */
export function parseCriticality(body: unknown): AttributeCriticality[] {
  const list = body && typeof body === 'object' ? (body as { attributes?: unknown }).attributes : null;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): AttributeCriticality[] => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    if (typeof row.attributeId !== 'string' || !isCriticality(row.default) || !isCriticality(row.effective)) return [];
    return [
      {
        attributeId: row.attributeId,
        name: typeof row.name === 'string' ? row.name : null,
        unit: typeof row.unit === 'string' ? row.unit : null,
        role: typeof row.role === 'string' ? row.role : null,
        default: row.default,
        override: isCriticality(row.override) ? row.override : null,
        effective: row.effective,
        revision: typeof row.revision === 'number' ? row.revision : 0,
      },
    ];
  });
}

export async function loadCriticality(subcategoryId: string, signal?: AbortSignal): Promise<AttributeCriticality[]> {
  return parseCriticality(
    await request<unknown>(
      `/api/criticality/${encodeURIComponent(subcategoryId)}`,
      { signal },
      'errors:REVIEW_LOAD_FAILED'
    )
  );
}

export const saveCriticality = (
  subcategoryId: string,
  attributeId: string,
  body: { criticality: Criticality | null; expectedRevision: number }
) =>
  request<{ revision: number }>(
    `/api/criticality/${encodeURIComponent(subcategoryId)}/${encodeURIComponent(attributeId)}`,
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) },
    'errors:REVIEW_SAVE_FAILED'
  );

// --- "Test before saving" ----------------------------------------------------------------------------------------------

export interface RuleTestPlan {
  willRun: number;
  creditsMin: number | null;
  creditsMax: number | null;
}

/** The server may not offer the test yet (404/405/501): the screen then says so instead of failing. */
export class RuleTestUnavailable extends Error {}

/** `POST /api/rules/:categoryId/test { n, overrides, dryRun }`: dry run returns the plan; the real run starts it. */
export async function planRuleTest(categoryId: string, input: { n: number; overrides: Record<string, unknown> }) {
  try {
    const body = await request<Record<string, unknown>>(
      `/api/rules/${encodeURIComponent(categoryId)}/test`,
      { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ ...input, dryRun: true }) },
      'errors:RULES_TEST_FAILED'
    );
    const estimate = (body.estimate && typeof body.estimate === 'object' ? body.estimate : {}) as Record<
      string,
      unknown
    >;
    const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    return {
      willRun: number(body.willRun) ?? input.n,
      creditsMin: number(estimate.creditsMin),
      creditsMax: number(estimate.creditsMax),
    } satisfies RuleTestPlan;
  } catch (error) {
    if (error instanceof RulesApiError && [404, 405, 501].includes(error.status)) throw new RuleTestUnavailable();
    throw error;
  }
}

export const runRuleTest = (categoryId: string, input: { n: number; overrides: Record<string, unknown> }) =>
  request<{ requestId?: string }>(
    `/api/rules/${encodeURIComponent(categoryId)}/test`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ ...input, dryRun: false }) },
    'errors:RULES_TEST_FAILED'
  );

let templatesInFlight: Promise<TemplatesState> | null = null;

/**
 * The category templates, read once for everyone who asks while a read is under way: the category switcher (synonyms)
 * and the rules of the screen both need them at mount, and a read is a request against the per-minute limit.
 */
export function loadTemplatesOnce(): Promise<TemplatesState> {
  templatesInFlight ??= loadTemplates().finally(() => {
    templatesInFlight = null;
  });
  return templatesInFlight;
}
