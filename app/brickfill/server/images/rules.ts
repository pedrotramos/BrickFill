import { loadContentManifest, type ContentManifest } from '../content-manifest';
import type { Queryable } from '../lakebase-lock';
import { explainRules, type ExplainResponse, type Place, type RuleTemplate } from '../rules/explain';
import { activeScopes, activeTemplates } from '../rules/store';
import { text } from '../settings-events';

/**
 * The `images.*` rules (design 4.11) as the app reads them: the effective value of each `images_*` key for a product's
 * place in the catalog, resolved by `explain` exactly as the job resolves them, so the Rules screen, the gallery and the
 * blockers all show the same numbers and `explain` says where each one came from.
 */

export const IMAGE_RULE_KEYS = [
  'images_enabled',
  'images_required',
  'images_min_images',
  'images_max_images',
  'images_recommended_min',
  'images_max_candidates',
  'images_reject_below',
  'images_min_side',
  'images_min_sharpness',
  'images_canvas',
  'images_aspect',
  'images_background',
  'images_fill_percent',
  'images_format',
  'images_allow_non_white',
  'images_allowed_roles',
  'images_min_consistency',
  'images_require_rights_cleared',
] as const;

export interface ImageRules {
  enabled: boolean;
  required: boolean;
  minImages: number;
  maxImages: number;
  recommendedMin: number;
  maxCandidates: number;
  rejectBelow: number;
  minSide: number;
  minSharpness: number;
  canvas: number;
  aspect: string;
  background: string;
  fillPercent: number;
  format: string;
  allowNonWhite: boolean;
  allowedRoles: string[];
  minConsistency: number;
  requireRightsCleared: boolean;
}

/** The neutral e-commerce values of the default profile (content/profiles/default.json). */
export const DEFAULT_IMAGE_RULES: ImageRules = {
  enabled: true,
  required: false,
  minImages: 1,
  maxImages: 5,
  recommendedMin: 3,
  maxCandidates: 12,
  rejectBelow: 600,
  minSide: 1000,
  minSharpness: 20,
  canvas: 2000,
  aspect: '1:1',
  background: '#FFFFFF',
  fillPercent: 85,
  format: 'jpeg',
  allowNonWhite: false,
  allowedRoles: ['FRONT', 'BACK', 'SIDE', 'ANGLE', 'DETAIL', 'IN_USE'],
  minConsistency: 80,
  requireRightsCleared: false,
};

const integer = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
const flag = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
const choice = (value: unknown, fallback: string, allowed: readonly string[]) =>
  typeof value === 'string' && allowed.includes(value) ? value : fallback;

/**
 * The typed rules of an `explain` answer. A value that is not valid for its key (a hand-edited record) falls back to the
 * default instead of loosening a rule, and the minimum never exceeds the maximum.
 */
export function imageRulesFrom(response: Pick<ExplainResponse, 'effective'>): ImageRules {
  const value = (key: (typeof IMAGE_RULE_KEYS)[number]) => response.effective.find((item) => item.key === key)?.value;
  const d = DEFAULT_IMAGE_RULES;
  const roles = value('images_allowed_roles');
  const maxImages = integer(value('images_max_images'), d.maxImages, 1, 20);
  return {
    enabled: flag(value('images_enabled'), d.enabled),
    required: flag(value('images_required'), d.required),
    minImages: Math.min(integer(value('images_min_images'), d.minImages, 0, 20), maxImages),
    maxImages,
    recommendedMin: integer(value('images_recommended_min'), d.recommendedMin, 0, 20),
    maxCandidates: integer(value('images_max_candidates'), d.maxCandidates, 1, 30),
    rejectBelow: integer(value('images_reject_below'), d.rejectBelow, 100, 2000),
    minSide: integer(value('images_min_side'), d.minSide, 200, 5000),
    minSharpness: integer(value('images_min_sharpness'), d.minSharpness, 0, 1000),
    canvas: integer(value('images_canvas'), d.canvas, 600, 4000),
    aspect: choice(value('images_aspect'), d.aspect, ['1:1']),
    background: choice(value('images_background'), d.background, ['#FFFFFF', '#F5F5F5', '#FAFAFA']),
    fillPercent: integer(value('images_fill_percent'), d.fillPercent, 50, 100),
    format: choice(value('images_format'), d.format, ['jpeg', 'webp']),
    allowNonWhite: flag(value('images_allow_non_white'), d.allowNonWhite),
    allowedRoles:
      Array.isArray(roles) && roles.length > 0 && roles.every((role) => typeof role === 'string')
        ? (roles as string[])
        : d.allowedRoles,
    minConsistency: integer(value('images_min_consistency'), d.minConsistency, 0, 100),
    requireRightsCleared: flag(value('images_require_rights_cleared'), d.requireRightsCleared),
  };
}

export interface RuleSources {
  /** The app schema, as a quoted SQL identifier. */
  S: string;
  /** The results schema, as a quoted SQL identifier. */
  results: string;
}

let cachedManifest: ContentManifest | undefined;
const manifestOf = () => (cachedManifest ??= loadContentManifest());

/** Where a product sits in the catalog, from its current result; empty before it has one. */
async function placeOf(db: Queryable, results: string, ean: string): Promise<Place> {
  const found = await db.query(
    `SELECT department_id, department, category_id, category, subcategory_id, subcategory
     FROM ${results}.product_enrichment WHERE ean = $1`,
    [ean]
  );
  const row = found.rows[0];
  if (!row) return {};
  return {
    department_id: text(row.department_id),
    department: text(row.department),
    category_id: text(row.category_id),
    category: text(row.category),
    subcategory_id: text(row.subcategory_id),
    subcategory: text(row.subcategory),
  };
}

/** The `images.*` rules of one product: the profile, the global settings, its template and its scopes, key by key. */
export async function readImageRules(
  db: Queryable,
  sources: RuleSources,
  ean: string,
  options: { manifest?: ContentManifest; deploymentProfile?: string } = {}
): Promise<ImageRules> {
  const { S, results } = sources;
  const place = await placeOf(db, results, ean);
  const app = await db.query(`SELECT * FROM ${S}.app_settings WHERE id = 1`);
  const scopes = await activeScopes(db, S);
  const templates = await activeTemplates(db, S);
  const row = app.rows[0];
  const response = explainRules({
    manifest: options.manifest ?? manifestOf(),
    deploymentProfile: options.deploymentProfile ?? 'default',
    snapshot: {
      app: row
        ? {
            contentProfile: text(row.content_profile),
            overrides: (row.overrides ?? {}) as Record<string, unknown>,
            version: Number(row.version),
          }
        : null,
      scopes,
      templates: templates as RuleTemplate[],
      instructionsVersion: null,
    },
    place,
    target: { scope: 'subcategory', id: place.subcategory_id ?? '', name: place.subcategory ?? '' },
  });
  return imageRulesFrom(response);
}
