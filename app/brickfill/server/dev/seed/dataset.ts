/**
 * The synthetic catalog behind fixture mode: no real product, brand, person, URL or photo; every e-mail is on
 * fixture.example and every URL on example.com. Pure and deterministic (no clock, no randomness), so tests and
 * screenshots see the same data on every start.
 *
 * This is the core layer: the facts that exist in this release's tables. The states and scenarios that depend on
 * tables later tasks create (open work, publication, team, images, signals) are named in `showcase` and written by
 * the extension layers (./extensions) once those tables exist.
 */
export const WORKFLOW_STATES = [
  'NOT_ENRICHED',
  'ENRICHING',
  'AWAITING_REVIEW',
  'IN_REVIEW',
  'APPROVED',
  'PUBLISHED',
  'REJECTED',
  'REOPENED',
] as const;
export type WorkflowState = (typeof WORKFLOW_STATES)[number];

export const REVIEWER_EMAIL = 'maria.reviewer@fixture.example';
export const REVIEWER_ID = 'fixture-user-1';
export const AI_ACTOR = 'brickfill-enrichment';

export const RUN_CURRENT = 'run-2026-12-01';
export const RUN_NEWER = 'run-2026-12-08';
export const RUN_OLDER = 'run-2026-11-20';

export interface ProductRow {
  gtin: string;
  product_id: string;
  title: string;
  brand: string;
  department_id: string;
  department: string;
  category_id: string;
  category: string;
  subcategory_id: string;
  subcategory: string;
  is_active: boolean;
}
export interface EnrichmentRow {
  ean: string;
  product_id: string;
  source_title: string;
  source_brand: string;
  department_id: string;
  department: string;
  category_id: string;
  category: string;
  subcategory_id: string;
  subcategory: string;
  run_id: string;
  generated_title: string;
  short_description: string;
  meta_description: string;
  verified_brand: string;
  model: string;
  supplier: string;
  quality_score: number;
  status: 'ENRICHED' | 'REVIEW_REQUIRED';
  result_json: string;
  created_at: string;
  content_language: string;
  content_profile: string;
  error_count: number;
  warning_count: number;
  required_count: number;
  filled_required_count: number;
  required_coverage: number;
}
export interface AttributeRow {
  run_id: string;
  ean: string;
  row_id: number;
  attribute_code: string;
  attribute_name: string;
  attribute_value: string;
  required: boolean;
  applicable: boolean;
  confidence: number;
  evidence_urls_json: string;
  observation: string;
  created_at: string;
  normalized_value: string;
  mapping_status: string;
  source_fact_names_json: string;
}
export interface FactRow {
  run_id: string;
  ean: string;
  row_id: number;
  fact_name: string;
  fact_value: string;
  normalized_value: string;
  confidence: number;
  evidence_json: string;
  created_at: string;
}
export interface IssueRow {
  run_id: string;
  ean: string;
  row_id: number;
  issue_code: string;
  severity: 'ERROR' | 'WARNING';
  field: string;
  message: string;
  created_at: string;
  params_json: string;
}
export interface ReviewRow {
  product_ean: string;
  status: 'IN_REVIEW' | 'APPROVED' | 'REJECTED';
  assignee: string;
  notes: string;
  updated_by: string;
  updated_at: string;
  run_id: string;
}
export interface OverrideRow {
  product_ean: string;
  attribute_code: string;
  attribute_name: string;
  value: string;
  reason: string;
  created_by: string;
  created_at: string;
}
export interface AuditRow {
  product_ean: string;
  event_type: string;
  field_key: string | null;
  before_value: string | null;
  after_value: string | null;
  reason: string | null;
  actor: string;
  actor_id: string;
  created_at: string;
}

export interface Showcase {
  /** Products to open for each workflow state. */
  states: Record<WorkflowState, string[]>;
  /** The layer whose rows complete the state (core = derivable from this release's tables alone). */
  stateLayer: Record<WorkflowState, 'core' | 'workflow' | 'runs'>;
  reopened: { ean: string; publishedRunId: string; currentRunId: string };
  /** A category with at least 40 products that pass every automatic check, and the one that a human would catch. */
  batch: { category: string; eligible: string[]; defect: string };
  images: { withCandidates: string; withoutCandidates: string };
  /** A product in review with an audit trail: two sessions edit it to produce the 409. */
  conflictPair: string;
  /** Products a finished run failed on, for the Runs screen. */
  failedRun: { blankScreenshot: string; noSources: string; succeeded: string[] };
}

export interface CoreDataset {
  products: ProductRow[];
  enrichments: EnrichmentRow[];
  attributes: AttributeRow[];
  facts: FactRow[];
  issues: IssueRow[];
  reviews: ReviewRow[];
  overrides: OverrideRow[];
  audit: AuditRow[];
  showcase: Showcase;
}

function withCheckDigit(body: string): string {
  const sum = [...body].reverse().reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 3 : 1), 0);
  return body + String((10 - (sum % 10)) % 10);
}
const ean = (sequence: number) => withCheckDigit(`790${String(sequence).padStart(9, '0')}`);

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}`;
const stamp = (n: number, hour = 9) => `${day(n)}T${String(hour).padStart(2, '0')}:00:00`;
const instant = (n: number, hour = 9) => `${stamp(n, hour)}Z`;

interface Spec {
  sequence: number;
  brand: string;
  model: string;
  kind: 'phone' | 'headphone' | 'blender';
  /** undefined = never enriched */
  enrich?: { run: string; status: 'ENRICHED' | 'REVIEW_REQUIRED'; quality: number; warnings?: number; errors?: number };
  review?: { status: ReviewRow['status']; run: string; when: number; notes?: string };
}

const CATEGORY = {
  phone: { dept: ['D-ELEC', 'Electronics'], cat: ['C-PHONES', 'Phones'], sub: ['S-SMART', 'Smartphones'] },
  headphone: { dept: ['D-ELEC', 'Electronics'], cat: ['C-AUDIO', 'Audio'], sub: ['S-HEAD', 'Headphones'] },
  blender: { dept: ['D-HOME', 'Home'], cat: ['C-KITCHEN', 'Kitchen'], sub: ['S-BLEND', 'Blenders'] },
} as const;

const COLORS = ['Black', 'White', 'Blue', 'Green', 'Silver'];
const STORAGE = ['128 GB', '256 GB', '512 GB'];

function attributesFor(spec: Spec): { code: string; name: string; value: string; required: boolean; fact: string }[] {
  const n = spec.sequence;
  if (spec.kind === 'phone') {
    return [
      { code: 'storage', name: 'Storage', value: STORAGE[n % 3]!, required: true, fact: 'Storage' },
      { code: 'color', name: 'Color', value: COLORS[n % 5]!, required: true, fact: 'Color' },
      { code: 'screen_size', name: 'Screen size', value: `${6 + (n % 4) / 10} in`, required: true, fact: 'Display' },
      { code: 'ram', name: 'RAM', value: `${4 + 2 * (n % 3)} GB`, required: false, fact: 'Memory' },
    ];
  }
  if (spec.kind === 'headphone') {
    return [
      { code: 'color', name: 'Color', value: COLORS[n % 5]!, required: true, fact: 'Color' },
      {
        code: 'connection',
        name: 'Connection',
        value: n % 2 ? 'Bluetooth 5.3' : 'Wired',
        required: true,
        fact: 'Connectivity',
      },
      { code: 'battery_life', name: 'Battery life', value: `${20 + (n % 5) * 5} h`, required: false, fact: 'Battery' },
    ];
  }
  return [
    { code: 'power', name: 'Power', value: `${600 + (n % 4) * 200} W`, required: true, fact: 'Power' },
    { code: 'capacity', name: 'Capacity', value: `${1 + (n % 3) * 0.5} L`, required: true, fact: 'Capacity' },
    { code: 'color', name: 'Color', value: COLORS[n % 5]!, required: false, fact: 'Color' },
  ];
}

const SPECS: Spec[] = [];
const BRANDS = ['Lumen', 'Nordic', 'Kestrel'];
// 43 smartphones that pass every automatic check (the batch category); #17 is the seeded defect (below)
for (let n = 1; n <= 43; n += 1) {
  SPECS.push({
    sequence: n,
    brand: BRANDS[n % 3]!,
    model: `Aurora S${n}`,
    kind: 'phone',
    enrich: { run: RUN_CURRENT, status: 'ENRICHED', quality: 0.9 + (n % 9) / 100 },
  });
}
const headphone = (n: number, extra: Partial<Spec>): Spec => ({
  sequence: 100 + n,
  brand: BRANDS[n % 3]!,
  model: `Echo H${n}`,
  kind: 'headphone',
  ...extra,
});
const enriched = (quality: number, run = RUN_CURRENT, status: 'ENRICHED' | 'REVIEW_REQUIRED' = 'ENRICHED') => ({
  run,
  status,
  quality,
  warnings: status === 'REVIEW_REQUIRED' ? 2 : 0,
});
SPECS.push(
  headphone(1, {
    enrich: enriched(0.82, RUN_CURRENT, 'REVIEW_REQUIRED'),
    review: { status: 'IN_REVIEW', run: RUN_CURRENT, when: 3 },
  }),
  headphone(2, {
    enrich: enriched(0.84, RUN_CURRENT, 'REVIEW_REQUIRED'),
    review: { status: 'IN_REVIEW', run: RUN_CURRENT, when: 4 },
  }),
  headphone(3, { enrich: enriched(0.93), review: { status: 'APPROVED', run: RUN_CURRENT, when: 3 } }),
  headphone(4, { enrich: enriched(0.95), review: { status: 'APPROVED', run: RUN_CURRENT, when: 2 } }),
  headphone(5, {
    enrich: enriched(0.7, RUN_CURRENT, 'REVIEW_REQUIRED'),
    review: { status: 'REJECTED', run: RUN_CURRENT, when: 5, notes: 'Wrong product page used as the source.' },
  }),
  headphone(6, { enrich: enriched(0.91) }),
  headphone(7, { enrich: enriched(0.9) }),
  headphone(8, { enrich: enriched(0.92, RUN_NEWER), review: { status: 'APPROVED', run: RUN_OLDER, when: 1 } }),
  headphone(9, { enrich: enriched(0.88) }),
  headphone(10, { enrich: enriched(0.89) })
);
const blender = (n: number, extra: Partial<Spec>): Spec => ({
  sequence: 200 + n,
  brand: 'Kestrel',
  model: `Whirl B${n}`,
  kind: 'blender',
  ...extra,
});
SPECS.push(
  blender(1, {}),
  blender(2, {}),
  blender(3, {}),
  blender(4, {}),
  blender(5, { enrich: enriched(0.93) }),
  blender(6, { enrich: enriched(0.94) })
);

const specEan = (sequence: number) => ean(sequence);
const DEFECT_SEQUENCE = 17;
const sourceUrl = (code: string, sequence: number) => `https://shop.example.com/p/${specEan(sequence)}/${code}`;

function build(): CoreDataset {
  const products: ProductRow[] = [];
  const enrichments: EnrichmentRow[] = [];
  const attributes: AttributeRow[] = [];
  const facts: FactRow[] = [];
  const issues: IssueRow[] = [];
  const reviews: ReviewRow[] = [];
  const overrides: OverrideRow[] = [];
  const audit: AuditRow[] = [];

  for (const spec of SPECS) {
    const c = CATEGORY[spec.kind];
    const code = specEan(spec.sequence);
    const title = `${spec.brand} ${spec.model}`;
    products.push({
      gtin: code,
      product_id: `FX-${String(spec.sequence).padStart(5, '0')}`,
      title: title.toUpperCase(),
      brand: spec.brand,
      department_id: c.dept[0],
      department: c.dept[1],
      category_id: c.cat[0],
      category: c.cat[1],
      subcategory_id: c.sub[0],
      subcategory: c.sub[1],
      is_active: true,
    });
    if (!spec.enrich) continue;
    const e = spec.enrich;
    const attrs = attributesFor(spec);
    const required = attrs.filter((a) => a.required).length;
    enrichments.push({
      ean: code,
      product_id: `FX-${String(spec.sequence).padStart(5, '0')}`,
      source_title: title.toUpperCase(),
      source_brand: spec.brand,
      department_id: c.dept[0],
      department: c.dept[1],
      category_id: c.cat[0],
      category: c.cat[1],
      subcategory_id: c.sub[0],
      subcategory: c.sub[1],
      run_id: e.run,
      generated_title: `${title} ${attrs[0]!.value}, ${attrs[1]!.value}`,
      short_description: `${title}: a synthetic ${c.sub[1].toLowerCase().replace(/s$/, '')} for the BrickFill fixture catalog.`,
      meta_description: `Buy the ${title} with ${attrs[0]!.value}.`,
      verified_brand: spec.brand,
      model: spec.model,
      supplier: 'Fixture Distribution Ltd',
      quality_score: e.quality,
      status: e.status,
      result_json: JSON.stringify({ fact_sheet: [], faq: [], attributes: [] }),
      created_at: stamp(e.run === RUN_NEWER ? 8 : 1),
      content_language: 'en',
      content_profile: 'default',
      error_count: e.errors ?? 0,
      warning_count: e.warnings ?? 0,
      required_count: required,
      filled_required_count: required,
      required_coverage: 1,
    });
    attrs.forEach((a, index) => {
      // The seeded defect: the value on record says 128 GB but the page the evidence points at says 256 GB.
      const wrong = spec.sequence === DEFECT_SEQUENCE && a.code === 'storage';
      const value = wrong ? '128 GB' : a.value;
      const evidenceValue = wrong ? '256 GB' : a.value;
      attributes.push({
        run_id: e.run,
        ean: code,
        row_id: index + 1,
        attribute_code: a.code,
        attribute_name: a.name,
        attribute_value: value,
        required: a.required,
        applicable: true,
        confidence: wrong ? 0.93 : 0.9 + (index % 5) / 100,
        evidence_urls_json: JSON.stringify([sourceUrl(a.code, spec.sequence)]),
        observation: `${a.name} read from the manufacturer page.`,
        created_at: stamp(1),
        normalized_value: value,
        mapping_status: 'MAPPED',
        source_fact_names_json: JSON.stringify([a.fact]),
      });
      facts.push({
        run_id: e.run,
        ean: code,
        row_id: index + 1,
        fact_name: a.fact,
        fact_value: evidenceValue,
        normalized_value: evidenceValue,
        confidence: 0.95,
        evidence_json: JSON.stringify([
          {
            url: sourceUrl(a.code, spec.sequence),
            excerpt: `${a.fact}: ${evidenceValue}`,
            source_tier: 'official',
          },
        ]),
        created_at: stamp(1),
      });
    });
    for (let i = 0; i < (e.warnings ?? 0); i += 1) {
      issues.push({
        run_id: e.run,
        ean: code,
        row_id: i + 1,
        issue_code: i === 0 ? 'TITLE_TOO_SHORT' : 'LOW_CONFIDENCE',
        severity: 'WARNING',
        field: i === 0 ? 'generated_title' : `attribute.${attrs[0]!.code}`,
        message: i === 0 ? 'The title is short for the category.' : 'The value has a single source.',
        created_at: stamp(1),
        params_json: JSON.stringify({ min: 70, max: 160, actual: 38 }),
      });
    }
  }

  for (const spec of SPECS) {
    if (!spec.review) continue;
    const code = specEan(spec.sequence);
    const r = spec.review;
    reviews.push({
      product_ean: code,
      status: r.status,
      assignee: '',
      notes: r.notes ?? '',
      updated_by: REVIEWER_EMAIL,
      updated_at: instant(r.when),
      run_id: r.run,
    });
    const first = attributesFor(spec)[0]!;
    if (r.status === 'IN_REVIEW') {
      overrides.push({
        product_ean: code,
        attribute_code: first.code,
        attribute_name: first.name,
        value: `${first.value} (checked)`,
        reason: 'Confirmed on the manufacturer page.',
        created_by: REVIEWER_EMAIL,
        created_at: instant(r.when, 8),
      });
      audit.push({
        product_ean: code,
        event_type: 'ATTRIBUTE_OVERRIDDEN',
        field_key: `attribute.${first.code}`,
        before_value: first.value,
        after_value: `${first.value} (checked)`,
        reason: 'Confirmed on the manufacturer page.',
        actor: REVIEWER_EMAIL,
        actor_id: REVIEWER_ID,
        created_at: instant(r.when, 8),
      });
    }
    audit.push({
      product_ean: code,
      event_type: 'REVIEW_UPDATED',
      field_key: 'status',
      before_value: 'PENDING',
      after_value: r.status,
      reason: r.notes ?? null,
      actor: REVIEWER_EMAIL,
      actor_id: REVIEWER_ID,
      created_at: instant(r.when, 10),
    });
  }

  const phones = SPECS.filter((spec) => spec.kind === 'phone').map((spec) => specEan(spec.sequence));
  const states: Record<WorkflowState, string[]> = {
    NOT_ENRICHED: [201, 202, 203].map(specEan),
    ENRICHING: [204].map(specEan),
    AWAITING_REVIEW: [106, 107, 109, 110, 205, 206].map(specEan),
    IN_REVIEW: [101, 102].map(specEan),
    APPROVED: [103].map(specEan),
    PUBLISHED: [104].map(specEan),
    REJECTED: [105].map(specEan),
    REOPENED: [108].map(specEan),
  };
  const showcase: Showcase = {
    states,
    stateLayer: {
      NOT_ENRICHED: 'core',
      ENRICHING: 'runs',
      AWAITING_REVIEW: 'core',
      IN_REVIEW: 'core',
      APPROVED: 'core',
      PUBLISHED: 'workflow',
      REJECTED: 'core',
      REOPENED: 'workflow',
    },
    reopened: { ean: specEan(108), publishedRunId: RUN_OLDER, currentRunId: RUN_NEWER },
    batch: { category: 'C-PHONES', eligible: phones, defect: specEan(DEFECT_SEQUENCE) },
    images: { withCandidates: specEan(106), withoutCandidates: specEan(107) },
    conflictPair: specEan(101),
    failedRun: { blankScreenshot: specEan(201), noSources: specEan(202), succeeded: [205, 206].map(specEan) },
  };
  return { products, enrichments, attributes, facts, issues, reviews, overrides, audit, showcase };
}

/** The core dataset (a fresh copy on every call: callers may not share mutable rows). */
export function buildCoreDataset(): CoreDataset {
  return build();
}
