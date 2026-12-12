import { resolveEvidenceVolumePath } from './evidence-policy';
import { readEnrichmentConfig } from './enrichment-job';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** UI languages shipped with the client bundle. */
export const UI_LANGUAGES = ['en', 'pt-BR', 'es'] as const;

export interface PostgresSchema {
  /** Bare name, used in advisory-lock keys and messages. */
  name: string;
  /** Double-quoted identifier, safe to interpolate in SQL. */
  sql: string;
}

export function postgresSchema(variable: string, value: string): PostgresSchema {
  if (!IDENTIFIER.test(value)) throw new Error(`${variable} is not a valid identifier: ${value}`);
  return { name: value, sql: `"${value}"` };
}

/** Postgres schema the app creates and owns: reviews, edits, manual evidence, settings and audit. */
export function readAppSchema(env: NodeJS.ProcessEnv = process.env): PostgresSchema {
  return postgresSchema('LAKEBASE_APP_SCHEMA', env.LAKEBASE_APP_SCHEMA?.trim() || 'brickfill_app');
}

// Databricks Apps rejects an env entry with an empty value, so the bundle passes "none" for an unset optional value.
const optional = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : null;
};

export interface SettingsDefaults {
  contentLanguage: string;
  catalogLanguage: string;
  contentProfile: string;
  market: string | null;
}

/** Deployment defaults (bundle variables) shown in Settings until someone saves app-level settings. */
export function readSettingsDefaults(env: NodeJS.ProcessEnv = process.env): SettingsDefaults {
  const contentLanguage = optional(env.CONTENT_LANGUAGE_DEFAULT) ?? 'en';
  return {
    contentLanguage,
    // Empty means the catalog is written in the content language, as in the platform bundle.
    catalogLanguage: optional(env.CATALOG_LANGUAGE_DEFAULT) ?? contentLanguage,
    contentProfile: optional(env.CONTENT_PROFILE_DEFAULT) ?? 'default',
    market: optional(env.MARKET_DEFAULT),
  };
}

/** The SETTINGS_EDITORS variable (comma-separated). Since 1.0 it only seeds RULES_EDITOR members: see bootstrapMembers. */
export function readSettingsEditors(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    (optional(env.SETTINGS_EDITORS) ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * E-mails allowed to change the agent's additional instructions (comma-separated): AGENT_INSTRUCTIONS_EDITORS, else
 * SETTINGS_EDITORS. Unlike Settings, nobody may edit them while both are unset: the text goes into every prompt.
 */
export function readInstructionEditors(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const own = new Set(
    (optional(env.AGENT_INSTRUCTIONS_EDITORS) ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
  return own.size ? own : readSettingsEditors(env);
}

const EMAIL_LIST_ITEM = /^[^\s@,]+@[^\s@,]+$/;

function emailList(value: string | undefined): string[] {
  return (optional(value) ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length <= 254 && EMAIL_LIST_ITEM.test(item));
}

/** E-mails that become ADMIN on the first start (comma-separated APP_ADMINS; `none` or unset = nobody). */
export function readAppAdmins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(emailList(env.APP_ADMINS));
}

export interface BootstrapMember {
  email: string;
  roles: ('RULES_EDITOR' | 'ADMIN')[];
}

/**
 * Who the deployment variables make a team member on the first start (design 4.2): SETTINGS_EDITORS and
 * AGENT_INSTRUCTIONS_EDITORS become RULES_EDITOR, APP_ADMINS becomes ADMIN; one entry per person, sorted by e-mail.
 */
export function bootstrapMembers(env: NodeJS.ProcessEnv = process.env): BootstrapMember[] {
  const roles = new Map<string, Set<BootstrapMember['roles'][number]>>();
  const add = (email: string, role: BootstrapMember['roles'][number]) => {
    const held = roles.get(email) ?? new Set<BootstrapMember['roles'][number]>();
    roles.set(email, held.add(role));
  };
  for (const email of emailList(env.SETTINGS_EDITORS)) add(email, 'RULES_EDITOR');
  for (const email of emailList(env.AGENT_INSTRUCTIONS_EDITORS)) add(email, 'RULES_EDITOR');
  for (const email of readAppAdmins(env)) add(email, 'ADMIN');
  return [...roles.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([email, set]) => ({ email, roles: (['RULES_EDITOR', 'ADMIN'] as const).filter((role) => set.has(role)) }));
}

/** Time zone of the workspace (TIMEZONE_ID, as the jobs' `timezone_id`): the "today" and the month of the limits. */
export function readTimezone(env: NodeJS.ProcessEnv = process.env): string {
  const zone = optional(env.TIMEZONE_ID);
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

export interface PublicConfig {
  /**
   * Absolute root of the evidence Volume (`/Volumes/<catalog>/<schema>/<volume>`), or null: the evidence read policy
   * only serves absolute paths, so the client builds them from it (it is already the prefix of every evidence path).
   */
  evidenceRoot: string | null;
  /** Enrichment from the screens: on when the app knows the job; the most products one request may enrich. */
  enrichment: { enabled: boolean; maxProducts: number };
  uiDefaultLanguage: string;
  contentLanguageDefault: string;
  brand: {
    customerName: string | null;
    customerLogoUrl: string | null;
    accentColor: string | null;
  };
}

function logoUrl(value: string | undefined): string | null {
  const url = optional(value);
  if (!url) return null;
  return /^https:\/\/[^\s"'<>]+$/.test(url) || /^\/[^\s"'<>]*$/.test(url) ? url : null;
}

/** Configuration the client needs before rendering: default UI language and optional co-branding. */
export function readPublicConfig(env: NodeJS.ProcessEnv = process.env): PublicConfig {
  const language = optional(env.UI_DEFAULT_LANGUAGE);
  const accent = optional(env.BRAND_ACCENT_COLOR);
  const customerName = optional(env.BRAND_CUSTOMER_NAME);
  const enrichment = readEnrichmentConfig(env);
  return {
    evidenceRoot: resolveEvidenceVolumePath(env.DATABRICKS_VOLUME_EVIDENCE) ?? null,
    enrichment: { enabled: enrichment.jobId !== null, maxProducts: enrichment.maxProducts },
    uiDefaultLanguage: language && (UI_LANGUAGES as readonly string[]).includes(language) ? language : 'en',
    contentLanguageDefault: readSettingsDefaults(env).contentLanguage,
    brand: {
      customerName: customerName ? customerName.slice(0, 80) : null,
      customerLogoUrl: logoUrl(env.BRAND_CUSTOMER_LOGO_URL),
      accentColor: accent && /^#[0-9A-Fa-f]{6}$/.test(accent) ? accent : null,
    },
  };
}
