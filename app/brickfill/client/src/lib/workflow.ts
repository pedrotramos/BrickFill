/*
 * The one workflow-state vocabulary (ui-spec §3.2). The server derives the state (design §4.1, one SQL fragment);
 * this module only reads it and says how to draw it. Nothing here decides a state from review or enrichment fields.
 */

export const WORKFLOW_STATES = [
  'NOT_ENRICHED',
  'ENRICHING',
  'AWAITING_REVIEW',
  'IN_REVIEW',
  'APPROVED',
  'PUBLISHED',
  'REOPENED',
  'REJECTED',
] as const;

export type WorkflowState = (typeof WORKFLOW_STATES)[number];

/** States where a person owes a decision: the Review count and the "Needs review" tab. */
export const REVIEW_PENDING_STATES = ['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED'] as const satisfies WorkflowState[];

export type WorkflowTone = 'neutral' | 'quiet' | 'info' | 'success' | 'warning' | 'danger';

/** Lucide icon names, resolved to components by `WorkflowBadge` (keeps this module free of React). */
export type WorkflowIcon =
  | 'CircleDashed'
  | 'LoaderCircle'
  | 'Clock'
  | 'Eye'
  | 'CircleCheck'
  | 'CircleCheckBig'
  | 'RotateCcw'
  | 'CircleX';

export interface StatePresentation {
  icon: WorkflowIcon;
  tone: WorkflowTone;
  /** outline: no fill; soft: tone wash; solid: tone fill with its foreground. */
  fill: 'outline' | 'soft' | 'solid';
  border: 'solid' | 'dashed';
  /** Name of the `--state-<token>-{fg,bg,border}` custom properties in index.css. */
  token: string;
  labelKey: `workflow:state.${WorkflowState}`;
  spins?: boolean;
}

/** The mapping table of ui-spec §3.2. States sharing a tone differ by icon, label and fill or dash. */
export const WORKFLOW_PRESENTATION: Record<WorkflowState, StatePresentation> = {
  NOT_ENRICHED: {
    icon: 'CircleDashed',
    tone: 'neutral',
    fill: 'outline',
    border: 'solid',
    token: 'not-enriched',
    labelKey: 'workflow:state.NOT_ENRICHED',
  },
  ENRICHING: {
    icon: 'LoaderCircle',
    tone: 'info',
    fill: 'soft',
    border: 'solid',
    token: 'enriching',
    labelKey: 'workflow:state.ENRICHING',
    spins: true,
  },
  AWAITING_REVIEW: {
    icon: 'Clock',
    tone: 'warning',
    fill: 'soft',
    border: 'solid',
    token: 'awaiting',
    labelKey: 'workflow:state.AWAITING_REVIEW',
  },
  IN_REVIEW: {
    icon: 'Eye',
    tone: 'quiet',
    fill: 'soft',
    border: 'solid',
    token: 'in-review',
    labelKey: 'workflow:state.IN_REVIEW',
  },
  APPROVED: {
    icon: 'CircleCheck',
    tone: 'success',
    fill: 'soft',
    border: 'solid',
    token: 'approved',
    labelKey: 'workflow:state.APPROVED',
  },
  PUBLISHED: {
    icon: 'CircleCheckBig',
    tone: 'success',
    fill: 'solid',
    border: 'solid',
    token: 'published',
    labelKey: 'workflow:state.PUBLISHED',
  },
  REOPENED: {
    icon: 'RotateCcw',
    tone: 'warning',
    fill: 'soft',
    border: 'dashed',
    token: 'reopened',
    labelKey: 'workflow:state.REOPENED',
  },
  REJECTED: {
    icon: 'CircleX',
    tone: 'danger',
    fill: 'soft',
    border: 'solid',
    token: 'rejected',
    labelKey: 'workflow:state.REJECTED',
  },
};

export function isWorkflowState(value: unknown): value is WorkflowState {
  return typeof value === 'string' && (WORKFLOW_STATES as readonly string[]).includes(value);
}

/** How to draw a state code; null for a code this client does not know (drawn neutral with the raw code). */
export function presentationFor(state: string | null | undefined): StatePresentation | null {
  return isWorkflowState(state) ? WORKFLOW_PRESENTATION[state] : null;
}

/* ---- flags: orthogonal to the state, shown only when true ---- */

export type FlagKey = 'previouslyEnriched' | 'exception' | 'imagesToCheck';

export interface FlagPresentation {
  icon: 'History' | 'TriangleAlert' | 'Images';
  tone: WorkflowTone;
  labelKey: `workflow:flag.${FlagKey}`;
}

/** Order of the tags next to the state. `staleSource` is never drawn in 1.0 (design §4.13, phase 3). */
export const FLAG_PRESENTATION: Record<FlagKey, FlagPresentation> = {
  previouslyEnriched: { icon: 'History', tone: 'neutral', labelKey: 'workflow:flag.previouslyEnriched' },
  exception: { icon: 'TriangleAlert', tone: 'danger', labelKey: 'workflow:flag.exception' },
  imagesToCheck: { icon: 'Images', tone: 'warning', labelKey: 'workflow:flag.imagesToCheck' },
};

const FLAG_ORDER: FlagKey[] = ['previouslyEnriched', 'exception', 'imagesToCheck'];

/* ---- the server object, read tolerantly (Postel) ---- */

type Json = Record<string, unknown>;

const record = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

const TARGET_KINDS = ['attribute', 'images', 'text'] as const;

export interface Blocker {
  code: string;
  target: { kind: 'attribute' | 'images' | 'text'; key: string } | null;
  messageCode: string | null;
  params: Record<string, unknown>;
}

export interface Workflow {
  /** One of WORKFLOW_STATES, or an unknown code from a newer server (drawn neutral, never guessed). */
  state: WorkflowState | (string & {});
  since: string | null;
  reason: { code: string; params: Record<string, unknown> } | null;
  publishedRunId: string | null;
  flags: {
    previouslyEnriched: boolean;
    exception: { code: string; runId: string | null } | null;
    imagesToCheck: boolean;
    staleSource: boolean;
  };
  blockers: Blocker[];
}

/** One blocker; accepts the server's snake_case `message_code`. Malformed entries give null. */
function parseBlocker(raw: unknown): Blocker | null {
  const body = record(raw);
  const code = text(body?.code);
  if (!body || !code) return null;
  const target = record(body.target);
  const kind = TARGET_KINDS.find((value) => value === target?.kind) ?? 'text';
  return {
    code,
    target: target ? { kind, key: text(target.key) ?? '' } : null,
    messageCode: text(body.messageCode ?? body.message_code),
    params: record(body.params) ?? {},
  };
}

function parseReason(raw: unknown): Workflow['reason'] {
  const body = record(raw);
  const code = text(body?.code);
  return body && code ? { code, params: record(body.params) ?? {} } : null;
}

function parseFlags(raw: unknown): Workflow['flags'] {
  const body = record(raw) ?? {};
  const exception = record(body.exception);
  const exceptionCode = text(exception?.code);
  return {
    previouslyEnriched: body.previouslyEnriched === true,
    exception: exception && exceptionCode ? { code: exceptionCode, runId: text(exception.runId) } : null,
    imagesToCheck: body.imagesToCheck === true,
    staleSource: body.staleSource === true,
  };
}

/** The `workflow` object of a product row or detail; null when there is no usable state. */
export function parseWorkflow(payload: unknown): Workflow | null {
  const body = record(payload);
  const state = text(body?.state);
  if (!body || !state) return null;
  const blockers = Array.isArray(body.blockers)
    ? body.blockers.map(parseBlocker).filter((blocker): blocker is Blocker => blocker !== null)
    : [];
  return {
    state: state.trim(),
    since: text(body.since),
    reason: parseReason(body.reason),
    publishedRunId: text(body.publishedRunId),
    flags: parseFlags(body.flags),
    blockers,
  };
}

/** The flags to draw, in their fixed order. */
export function activeFlags(workflow: Pick<Workflow, 'flags'>): FlagKey[] {
  return FLAG_ORDER.filter((flag) => Boolean(workflow.flags[flag]));
}
