import {
  type Criticality,
  type CriticalityRules,
  defaultCriticality,
  effectiveCriticality,
  isCriticality,
  loadCriticalityRules,
} from './evidence-rules';
import type { Queryable } from './lakebase-lock';
import type { CurrentRun } from './review-decision';

/**
 * What stops an approval (design 4.7). One pure function over facts ({@link blockersOf}) decides; one reader
 * ({@link computeBlockers}) gathers the facts, so the review bundle and `PUT review` can never
 * disagree: both ask {@link computeBlockers}.
 */

export type BlockerCode =
  | 'NO_CONTENT'
  | 'ATTRIBUTE_TO_CHECK'
  | 'CRITICAL_WITHOUT_EVIDENCE'
  | 'REQUIRED_MISSING'
  | 'VALIDATION_ERROR'
  | 'IMAGES_NOT_CONFIRMED'
  | 'IMAGE_PROCESSING'
  | 'IMAGES_BELOW_MINIMUM'
  | 'RIGHTS_NOT_CLEARED'
  | 'SAME_PERSON_EDIT';

/** The shape the UI renders: where the blocker is, which message, and its parameters. */
export interface Blocker {
  code: BlockerCode;
  target: { kind: 'attribute' | 'images' | 'text'; key: string };
  messageCode: `blockers.${BlockerCode}`;
  params: Record<string, string | number>;
}

export type CheckState = 'TO_CHECK' | 'VERIFIED_BY_RULE' | 'ACCEPTED' | 'EDITED' | 'CLEARED';

export interface AttributeFact {
  code: string;
  /** The value shown: the active edit, or the AI value. */
  value: string | null;
  required: boolean;
  applicable: boolean;
  criticality: Criticality;
  checkState: CheckState;
  hasEvidence: boolean;
}

export interface IssueFact {
  code: string;
  severity: string;
  field: string | null;
}

/**
 * The image set of a product, when it has one (server/images/facts.ts reads it). `selected` counts the publishable
 * selection; `requireRightsCleared` is the `images.require_rights_cleared` rule of the product's category.
 */
export interface ImageFacts {
  confirmed: boolean;
  processing: boolean;
  selected: number;
  minimum: number;
  rightsCleared: boolean;
  requireRightsCleared: boolean;
}

/** Reads the image facts of a product; registered once by the image routes, with the database the caller gives. */
export type ImageFactsProvider = (
  db: Queryable,
  schemas: ReviewSchemas,
  ean: string,
  run: CurrentRun | undefined
) => Promise<ImageFacts | undefined>;

let imageFactsProvider: ImageFactsProvider | undefined;

/** Registers (or, with undefined, removes) the provider {@link computeBlockers} asks when no image facts are given. */
export function registerImageFactsProvider(provider: ImageFactsProvider | undefined): void {
  imageFactsProvider = provider;
}

export interface BlockerPolicy {
  requireSecondPerson: boolean;
}

export interface BlockerFacts {
  hasContent: boolean;
  attributes: AttributeFact[];
  issues: IssueFact[];
  images: ImageFacts | undefined;
  /** Who wrote the active edits of the product. */
  editedBy: string[];
  /** Who is approving. */
  approver: string;
  policy: BlockerPolicy;
}

const blocker = (
  code: BlockerCode,
  kind: Blocker['target']['kind'],
  key: string,
  params: Blocker['params'] = {}
): Blocker => ({ code, target: { kind, key }, messageCode: `blockers.${code}`, params });

const byCode = (a: AttributeFact, b: AttributeFact) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);

/**
 * The blockers of a product, in the order of design 4.7 (content, attributes to check, critical without evidence,
 * required missing, validation, images, people), attributes of one kind by code, so the answer is stable.
 */
export function blockersOf(facts: BlockerFacts): Blocker[] {
  const attributes = [...facts.attributes].sort(byCode);
  const filled = (attribute: AttributeFact) => Boolean(attribute.value?.trim());
  const critical = attributes.filter((attribute) => filled(attribute) && attribute.criticality === 'CRITICAL');
  const named = (code: BlockerCode, attribute: AttributeFact) =>
    blocker(code, 'attribute', attribute.code, { attribute: attribute.code });
  const found: Blocker[] = [];
  if (!facts.hasContent) found.push(blocker('NO_CONTENT', 'text', 'content'));
  // CLEARED undoes a check: the value is unchecked again until a person accepts or edits it (QA ruling, PR #53).
  const unchecked = (attribute: AttributeFact) =>
    attribute.checkState === 'TO_CHECK' || attribute.checkState === 'CLEARED';
  for (const attribute of critical) {
    if (attribute.hasEvidence && unchecked(attribute)) found.push(named('ATTRIBUTE_TO_CHECK', attribute));
  }
  for (const attribute of critical) {
    if (!attribute.hasEvidence) found.push(named('CRITICAL_WITHOUT_EVIDENCE', attribute));
  }
  for (const attribute of attributes) {
    if (attribute.applicable && attribute.required && !filled(attribute))
      found.push(named('REQUIRED_MISSING', attribute));
  }
  for (const issue of facts.issues.filter((item) => item.severity === 'ERROR')) {
    found.push(blocker('VALIDATION_ERROR', 'text', issue.field ?? issue.code, { issue: issue.code }));
  }
  const images = facts.images;
  if (images) {
    if (!images.confirmed) found.push(blocker('IMAGES_NOT_CONFIRMED', 'images', 'set'));
    if (images.processing) found.push(blocker('IMAGE_PROCESSING', 'images', 'set'));
    if (images.selected < images.minimum) {
      found.push(
        blocker('IMAGES_BELOW_MINIMUM', 'images', 'set', { selected: images.selected, minimum: images.minimum })
      );
    }
    if (images.requireRightsCleared && !images.rightsCleared) {
      found.push(blocker('RIGHTS_NOT_CLEARED', 'images', 'set'));
    }
  }
  if (facts.policy.requireSecondPerson && facts.editedBy.includes(facts.approver)) {
    found.push(blocker('SAME_PERSON_EDIT', 'text', 'edits'));
  }
  return found;
}

/** The two schemas the review reads, as quoted SQL identifiers. */
export interface ReviewSchemas {
  /** The app schema. */
  S: string;
  /** The results schema. */
  results: string;
}

const unquoted = (identifier: string) => identifier.replace(/^"|"$/g, '').replace(/""/g, '"');

/** A rule has verified a value when it has evidence, no validation issue and a confidence of at least this. */
export const VERIFIED_CONFIDENCE = 0.7;

/**
 * The review policy of a deployment, from its environment: off unless set to `true`. Whether image rights must be
 * cleared is no longer a deployment flag: it is the `images.require_rights_cleared` rule, per category.
 */
export function readBlockerPolicy(env: NodeJS.ProcessEnv = process.env): BlockerPolicy {
  return { requireSecondPerson: env.APPROVAL_REQUIRE_SECOND_PERSON === 'true' };
}

export interface AttributeCriticality {
  attributeId: string;
  name: string | null;
  unit: string | null;
  role: string | null;
  default: Criticality;
  override: Criticality | null;
  effective: Criticality;
  /** 0 until someone first saves an override. */
  revision: number;
}

/**
 * The criticality of the attributes of a subcategory: the contract's `unit` and `attribute_role` from
 * attribute_requirement_source when the loader has added those columns (no signal, so STANDARD, until then), and the
 * overrides saved on the Rules screen on top.
 */
export async function readCriticality(
  db: Queryable,
  schemas: ReviewSchemas,
  subcategoryId: string,
  rules: CriticalityRules
): Promise<AttributeCriticality[]> {
  const table = `${schemas.results}.attribute_requirement_source`;
  const exists = await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
  const overrides = await db.query(
    `SELECT attribute_id, criticality, revision FROM ${schemas.S}.attribute_criticality_override WHERE subcategory_id = $1`,
    [subcategoryId]
  );
  const overrideOf = new Map(overrides.rows.map((row) => [String(row.attribute_id), row]));
  const attributes = new Map<string, { name: string | null; unit: string | null; role: string | null }>();
  if (exists.rows[0]?.exists === true) {
    const columns = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'attribute_requirement_source' AND column_name IN ('unit', 'attribute_role')`,
      [unquoted(schemas.results)]
    );
    const present = new Set(columns.rows.map((row) => String(row.column_name)));
    const unit = present.has('unit') ? 'unit::text' : 'NULL::text';
    const role = present.has('attribute_role') ? 'attribute_role::text' : 'NULL::text';
    const found = await db.query(
      `SELECT attribute_id, attribute_name, ${unit} AS unit, ${role} AS role FROM ${table}
       WHERE subcategory_id = $1 ORDER BY sort_order NULLS LAST, attribute_id`,
      [subcategoryId]
    );
    for (const row of found.rows) {
      attributes.set(String(row.attribute_id), {
        name: typeof row.attribute_name === 'string' ? row.attribute_name : null,
        unit: typeof row.unit === 'string' ? row.unit : null,
        role: typeof row.role === 'string' ? row.role : null,
      });
    }
  }
  for (const id of overrideOf.keys())
    if (!attributes.has(id)) attributes.set(id, { name: null, unit: null, role: null });
  return [...attributes].map(([attributeId, signals]) => {
    const saved = overrideOf.get(attributeId);
    const override = isCriticality(saved?.criticality) ? saved.criticality : null;
    const fallback = defaultCriticality(signals, rules);
    return {
      attributeId,
      ...signals,
      default: fallback,
      override,
      effective: effectiveCriticality(fallback, override),
      revision: Number(saved?.revision ?? 0),
    };
  });
}

/** An attribute of the current result as the review shows it. */
export interface ReviewAttribute extends AttributeFact {
  name: string | null;
  confidence: number | null;
  aiValue: string | null;
  edited: boolean;
}

export interface ReviewFacts {
  hasContent: boolean;
  subcategoryId: string | null;
  contentProfile: string | null;
  attributes: ReviewAttribute[];
  issues: IssueFact[];
}

const parseUrls = (json: unknown): number => {
  if (typeof json !== 'string' || !json.trim()) return 0;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()).length : 0;
  } catch {
    return 0;
  }
};

/** The attributes, validation issues and criticality of a product's current result. Empty before it has one. */
export async function readReviewFacts(
  db: Queryable,
  schemas: ReviewSchemas,
  ean: string,
  run: CurrentRun | undefined
): Promise<ReviewFacts> {
  if (!run) return { hasContent: false, subcategoryId: null, contentProfile: null, attributes: [], issues: [] };
  const { S, results } = schemas;
  const head = await db.query(
    `SELECT subcategory_id, content_profile FROM ${results}.product_enrichment WHERE ean = $1`,
    [ean]
  );
  const subcategoryId = typeof head.rows[0]?.subcategory_id === 'string' ? head.rows[0].subcategory_id : null;
  const contentProfile = typeof head.rows[0]?.content_profile === 'string' ? head.rows[0].content_profile : null;
  const rules = loadCriticalityRules(contentProfile ?? 'default');
  const criticality = subcategoryId ? await readCriticality(db, schemas, subcategoryId, rules) : [];
  const criticalityOf = new Map(criticality.map((item) => [item.attributeId, item.effective]));
  const found = await db.query(
    `SELECT a.attribute_code AS code, a.attribute_name AS name, a.attribute_value AS ai_value, a.required, a.applicable,
            a.confidence, a.evidence_urls_json, o.id AS override_id, o.value AS override_value, c.state AS check_state,
            EXISTS (
              SELECT 1 FROM ${S}.attribute_evidence m
              WHERE m.product_ean = a.ean AND m.attribute_code = a.attribute_code AND m.active = TRUE
                AND m.override_id IS NOT DISTINCT FROM o.id AND (m.override_id IS NOT NULL OR m.run_id = a.run_id)
            ) AS manual_evidence,
            EXISTS (
              SELECT 1 FROM ${results}.validation_issue i
              WHERE i.ean = a.ean AND i.run_id = a.run_id AND i.field = a.attribute_code
                AND i.severity IN ('ERROR', 'WARNING')
            ) AS has_issue
     FROM ${results}.product_attribute a
     LEFT JOIN ${S}.attribute_override o
       ON o.product_ean = a.ean AND o.attribute_code = a.attribute_code AND o.active = TRUE
     LEFT JOIN ${S}.attribute_check c
       ON c.product_ean = a.ean AND c.run_id = a.run_id AND c.attribute_code = a.attribute_code
     WHERE a.ean = $1 AND a.run_id = $2
     ORDER BY a.row_id`,
    [ean, run.runId]
  );
  const attributes = found.rows.map((row): ReviewAttribute => {
    const code = String(row.code);
    const edited = row.override_id !== null && row.override_id !== undefined;
    const aiValue = typeof row.ai_value === 'string' ? row.ai_value : null;
    const confidence = typeof row.confidence === 'number' ? row.confidence : null;
    const hasEvidence = row.manual_evidence === true || (!edited && parseUrls(row.evidence_urls_json) > 0);
    const verified = hasEvidence && row.has_issue !== true && confidence !== null && confidence >= VERIFIED_CONFIDENCE;
    const stored = row.check_state === 'ACCEPTED' || row.check_state === 'CLEARED' ? row.check_state : null;
    const checkState: CheckState = edited ? 'EDITED' : (stored ?? (verified ? 'VERIFIED_BY_RULE' : 'TO_CHECK'));
    return {
      code,
      name: typeof row.name === 'string' ? row.name : null,
      value: edited ? (typeof row.override_value === 'string' ? row.override_value : null) : aiValue,
      aiValue,
      confidence,
      required: row.required === true,
      applicable: row.applicable !== false,
      criticality: criticalityOf.get(code) ?? defaultCriticality({}, rules),
      checkState,
      hasEvidence,
      edited,
    };
  });
  const issues = await db.query(
    `SELECT issue_code, severity, field FROM ${results}.validation_issue WHERE ean = $1 AND run_id = $2 ORDER BY row_id`,
    [ean, run.runId]
  );
  return {
    hasContent: run.hasContent,
    subcategoryId,
    contentProfile,
    attributes,
    issues: issues.rows.map((row) => ({
      code: String(row.issue_code),
      severity: String(row.severity),
      field: typeof row.field === 'string' ? row.field : null,
    })),
  };
}

export interface ComputedBlockers {
  facts: ReviewFacts;
  blockers: Blocker[];
}

/** The one function the review bundle and the approval share: what stands between this product and an approval. */
export async function computeBlockers(
  db: Queryable,
  schemas: ReviewSchemas,
  ean: string,
  run: CurrentRun | undefined,
  options: { approver: string; policy?: BlockerPolicy; images?: ImageFacts | undefined }
): Promise<ComputedBlockers> {
  const facts = await readReviewFacts(db, schemas, ean, run);
  const images = options.images ?? (await imageFactsProvider?.(db, schemas, ean, run));
  const editors = await db.query(
    `SELECT DISTINCT created_by FROM ${schemas.S}.attribute_override WHERE product_ean = $1 AND active = TRUE`,
    [ean]
  );
  const blockers = blockersOf({
    hasContent: facts.hasContent,
    attributes: facts.attributes,
    issues: facts.issues,
    images,
    editedBy: editors.rows.map((row) => String(row.created_by)),
    approver: options.approver,
    policy: options.policy ?? readBlockerPolicy(),
  });
  return { facts, blockers };
}

/**
 * The criticality of one attribute of a product, and the content profile of its result (which carries the editorial
 * validators). STANDARD when the product has no result yet or its subcategory has no signal for the attribute.
 */
export async function criticalityOfAttribute(
  db: Queryable,
  schemas: ReviewSchemas,
  ean: string,
  attributeCode: string
): Promise<{ criticality: Criticality; contentProfile: string | null }> {
  const head = await db.query(
    `SELECT subcategory_id, content_profile FROM ${schemas.results}.product_enrichment WHERE ean = $1`,
    [ean]
  );
  const subcategoryId = typeof head.rows[0]?.subcategory_id === 'string' ? head.rows[0].subcategory_id : null;
  const contentProfile = typeof head.rows[0]?.content_profile === 'string' ? head.rows[0].content_profile : null;
  const rules = loadCriticalityRules(contentProfile ?? 'default');
  if (!subcategoryId) return { criticality: defaultCriticality({}, rules), contentProfile };
  const found = (await readCriticality(db, schemas, subcategoryId, rules)).find(
    (item) => item.attributeId === attributeCode
  );
  return { criticality: found?.effective ?? defaultCriticality({}, rules), contentProfile };
}
