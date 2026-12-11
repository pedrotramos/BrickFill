/*
 * Synthetic `workflow` objects as the server sends them (ui-spec §8, design §4.1/§4.13), one per state, for vitest.
 * The browser never derives a state; these payloads stand in for BE-3 until it lands. No customer data.
 */

const noFlags = { previouslyEnriched: false, exception: null, imagesToCheck: false, staleSource: false };

export const WORKFLOW_FIXTURES = {
  NOT_ENRICHED: { state: 'NOT_ENRICHED', since: null, flags: noFlags, blockers: [] },
  ENRICHING: {
    state: 'ENRICHING',
    since: '2026-12-11T09:30:00Z',
    flags: { ...noFlags, previouslyEnriched: true },
    blockers: [],
  },
  AWAITING_REVIEW: {
    state: 'AWAITING_REVIEW',
    since: '2026-12-10T18:00:00Z',
    flags: { ...noFlags, previouslyEnriched: true, imagesToCheck: true },
    blockers: [
      {
        code: 'ATTRIBUTE_TO_CHECK',
        target: { kind: 'attribute', key: 'color' },
        message_code: 'ATTRIBUTE_TO_CHECK',
        params: { attribute: 'color' },
      },
    ],
  },
  IN_REVIEW: { state: 'IN_REVIEW', since: '2026-12-11T08:12:00Z', flags: noFlags, blockers: [] },
  APPROVED: { state: 'APPROVED', since: '2026-12-11T08:40:00Z', flags: noFlags, blockers: [] },
  PUBLISHED: {
    state: 'PUBLISHED',
    since: '2026-12-09T22:00:00Z',
    publishedRunId: 'run-40',
    flags: noFlags,
    blockers: [],
  },
  REOPENED: {
    state: 'REOPENED',
    since: '2026-12-09T12:00:00Z',
    reason: { code: 'RE_ENRICHED', params: { date: '2026-12-09' } },
    publishedRunId: 'run-41',
    flags: { ...noFlags, previouslyEnriched: true },
    blockers: [],
    // a field this client does not know yet: must be ignored
    compareUrl: '/api/products/0000000000000/published-diff',
  },
  REJECTED: {
    state: 'REJECTED',
    since: '2026-12-08T15:00:00Z',
    reason: { code: 'WRONG_PRODUCT', params: {} },
    flags: { ...noFlags, exception: { code: 'JOB_FAILED', runId: 'run-39' } },
    blockers: [],
  },
} as const;
