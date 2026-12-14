import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * What an edit of an attribute must bring, by the attribute's criticality (design 4.7). It replaces the single rule
 * "every edit needs evidence" that manual-evidence.ts carried:
 *
 * - CRITICAL: evidence (a source URL with the excerpt that proves it, or a screenshot);
 * - STANDARD: a source, or a reason of at least {@link MIN_REASON_LENGTH} characters;
 * - EDITORIAL: no evidence, but the deterministic validators pass (the subset of the quality rules the content
 *   manifest carries). The authority stays in Python: the publish job re-runs the editorial validators.
 *
 * Attribute names are the retailer's and are never read here: the default comes from the contract's `unit` and
 * `attribute_role` (see {@link defaultCriticality}), and a person can override any attribute.
 */
export const CRITICALITIES = ['CRITICAL', 'STANDARD', 'EDITORIAL'] as const;
export type Criticality = (typeof CRITICALITIES)[number];
export const isCriticality = (value: unknown): value is Criticality =>
  typeof value === 'string' && (CRITICALITIES as readonly string[]).includes(value);

export const MIN_REASON_LENGTH = 10;

export interface CriticalityRules {
  critical_roles: string[];
  standard_roles: string[];
  critical_when_unit: boolean;
}

/** What the contract says about an attribute; both may be missing (the loader has not added the columns yet). */
export interface AttributeSignals {
  unit?: string | null;
  role?: string | null;
}

/** Mirrors the `default` profile; used only when the manifest is missing or predates the criticality block. */
export const FALLBACK_CRITICALITY_RULES: CriticalityRules = {
  critical_roles: ['size', 'model'],
  standard_roles: ['color', 'brand', 'manufacturer', 'supplier', 'taxonomy', 'other'],
  critical_when_unit: true,
};

/** CRITICAL by a unit or a critical role, STANDARD otherwise: no signal never makes an attribute CRITICAL. */
export function defaultCriticality(signals: AttributeSignals, rules: CriticalityRules): Criticality {
  if (rules.critical_when_unit && signals.unit?.trim()) return 'CRITICAL';
  const role = signals.role?.trim();
  if (role && rules.critical_roles.includes(role)) return 'CRITICAL';
  return 'STANDARD';
}

export function effectiveCriticality(defaultValue: Criticality, override: Criticality | null | undefined): Criticality {
  return override ?? defaultValue;
}

export interface EditorialRules {
  maxLength: number;
  forbidEmojis: boolean;
  forbidLinks: boolean;
}

export type EditorialViolation = 'LENGTH' | 'EMOJI' | 'LINK';

const EMOJI = /\p{Extended_Pictographic}/u;
const LINK = /(?:https?:\/\/|www\.)\S+/i;

/** Every editorial rule the value breaks, once each, always in the same order. */
export function editorialViolations(value: string, rules: EditorialRules): EditorialViolation[] {
  const broken: EditorialViolation[] = [];
  if (value.length > rules.maxLength) broken.push('LENGTH');
  if (rules.forbidEmojis && EMOJI.test(value)) broken.push('EMOJI');
  if (rules.forbidLinks && LINK.test(value)) broken.push('LINK');
  return broken;
}

/** The evidence of an edit as the check sees it: it only matters that there is one. */
export interface EvidenceLike {
  sourceUrl?: string | undefined;
  excerpt?: string | undefined;
  note?: string | undefined;
  screenshotPath?: string | undefined;
}

export interface EditInput {
  value: string;
  reason: string;
  evidence?: EvidenceLike | undefined;
}

export type EditRefusal =
  | { code: 'EVIDENCE_MISSING' }
  | { code: 'REASON_OR_SOURCE_REQUIRED' }
  | { code: 'EDITORIAL_RULE_FAILED'; rules: EditorialViolation[] };

/** Why an edit of an attribute of this criticality cannot be saved, or undefined when it can. */
export function checkEdit(
  criticality: Criticality,
  input: EditInput,
  editorial: EditorialRules
): EditRefusal | undefined {
  switch (criticality) {
    case 'CRITICAL':
      return input.evidence ? undefined : { code: 'EVIDENCE_MISSING' };
    case 'STANDARD':
      return input.evidence || input.reason.trim().length >= MIN_REASON_LENGTH
        ? undefined
        : { code: 'REASON_OR_SOURCE_REQUIRED' };
    case 'EDITORIAL': {
      const rules = editorialViolations(input.value, editorial);
      return rules.length ? { code: 'EDITORIAL_RULE_FAILED', rules } : undefined;
    }
  }
}

const RulesBlock = z.object({
  critical_roles: z.array(z.string()),
  standard_roles: z.array(z.string()),
  critical_when_unit: z.boolean(),
});
const ManifestPart = z.object({
  criticality: z.record(z.string(), RulesBlock).optional(),
  profile_defaults: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

type ManifestPart = z.infer<typeof ManifestPart>;

/** The part of config/content-manifest.json this module reads; missing or malformed means the built-in defaults. */
function readManifest(path = join(process.cwd(), 'config', 'content-manifest.json')): ManifestPart {
  if (!existsSync(path)) return {};
  const parsed = ManifestPart.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : {};
}

/** The criticality rules of a content profile; an unknown profile uses `default`. */
export function loadCriticalityRules(profile = 'default', path?: string): CriticalityRules {
  const block = readManifest(path).criticality;
  return block?.[profile] ?? block?.default ?? FALLBACK_CRITICALITY_RULES;
}

const DEFAULT_EDITORIAL_MAX = 300;

/**
 * The editorial validators of a profile: the length limit is the profile's short-description maximum (the longest
 * free text it allows), and emojis and links are refused wherever the profile does (every shipped profile does).
 */
export function loadEditorialRules(profile = 'default', path?: string): EditorialRules {
  const defaults = readManifest(path).profile_defaults;
  const chosen = defaults?.[profile] ?? defaults?.default;
  const max = chosen?.short_description_max_length;
  return {
    maxLength: typeof max === 'number' && max > 0 ? max : DEFAULT_EDITORIAL_MAX,
    forbidEmojis: true,
    forbidLinks: true,
  };
}
