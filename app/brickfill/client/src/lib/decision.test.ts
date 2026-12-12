import { describe, expect, it } from 'vitest';
import { ApiError } from './api-errors';
import { ConflictError } from './api/client';
import {
  CLEAR_QUICK_REASONS,
  CLEAR_REASON_MAX_LENGTH,
  CLEAR_REASON_MIN_LENGTH,
  NOTE_MAX_LENGTH,
  REJECT_REASONS,
  UNDO_SECONDS,
  approveGate,
  blockerJump,
  blockerViews,
  classifyDecisionFailure,
  clearReasonProblem,
  clearRequest,
  decisionRequest,
  isRejectReason,
  recallRejectReason,
  rejectProblem,
  rememberRejectReason,
  undoSecondsLeft,
  undoStatus,
} from './decision';

const context = { runId: 'run-2', basedOnEventId: '41' };

describe('reject reasons', () => {
  it('offers exactly the five reasons of the server, Other last', () => {
    expect([...REJECT_REASONS]).toEqual([
      'SOURCE_OUTDATED',
      'WRONG_VARIANT',
      'VALUE_CONTRADICTS_SOURCE',
      'OUT_OF_EDITORIAL_STANDARD',
      'OTHER',
    ]);
    expect(isRejectReason('OTHER')).toBe(true);
    expect(isRejectReason('LAZY')).toBe(false);
    expect(isRejectReason(undefined)).toBe(false);
  });

  it('needs a reason, and a note when the reason is Other', () => {
    expect(rejectProblem({ reason: null, note: '', suggestRule: false })).toBe('reason');
    expect(rejectProblem({ reason: 'OTHER', note: '   ', suggestRule: false })).toBe('note');
    expect(rejectProblem({ reason: 'OTHER', note: 'Wrong brand page', suggestRule: false })).toBeNull();
    expect(rejectProblem({ reason: 'WRONG_VARIANT', note: '', suggestRule: true })).toBeNull();
  });

  it('refuses a note longer than the limit instead of cutting it', () => {
    const long = 'x'.repeat(NOTE_MAX_LENGTH + 1);
    expect(rejectProblem({ reason: 'OTHER', note: long, suggestRule: false })).toBe('tooLong');
    expect(rejectProblem({ reason: 'OTHER', note: 'x'.repeat(NOTE_MAX_LENGTH), suggestRule: false })).toBeNull();
  });

  it('remembers the last reason for the next product of the session (redundant entry)', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (name: string) => store.get(name) ?? null,
      setItem: (name: string, value: string) => void store.set(name, value),
      removeItem: (name: string) => void store.delete(name),
    };
    expect(recallRejectReason(storage)).toBeNull();
    rememberRejectReason(storage, 'WRONG_VARIANT');
    expect(recallRejectReason(storage)).toBe('WRONG_VARIANT');
    store.set([...store.keys()][0]!, 'not-a-reason');
    expect(recallRejectReason(storage)).toBeNull();
    expect(recallRejectReason(null)).toBeNull();
  });
});

describe('decisionRequest', () => {
  it('approves on the run and the event the page showed, with no reason', () => {
    expect(decisionRequest({ kind: 'approve' }, context)).toEqual({
      status: 'APPROVED',
      runId: 'run-2',
      basedOnEventId: '41',
    });
  });

  it('rejects with the reason code, the trimmed note and the optional rule suggestion', () => {
    expect(
      decisionRequest({ kind: 'reject', reason: 'OTHER', note: '  not this model  ', suggestRule: false }, context)
    ).toEqual({
      status: 'REJECTED',
      reasonCode: 'OTHER',
      notes: 'not this model',
      runId: 'run-2',
      basedOnEventId: '41',
    });
    const withRule = decisionRequest(
      { kind: 'reject', reason: 'SOURCE_OUTDATED', note: '', suggestRule: true },
      context
    );
    expect(withRule).toMatchObject({ reasonCode: 'SOURCE_OUTDATED', suggestRule: { scope: 'SUBCATEGORY' } });
  });

  it('undoes with a compensating status on the latest event, never by deleting', () => {
    expect(decisionRequest({ kind: 'undo', status: 'IN_REVIEW' }, context)).toEqual({
      status: 'IN_REVIEW',
      runId: 'run-2',
      basedOnEventId: '41',
    });
  });

  it('keeps a missing run and event as null', () => {
    expect(decisionRequest({ kind: 'approve' }, { runId: null, basedOnEventId: null })).toEqual({
      status: 'APPROVED',
      runId: null,
      basedOnEventId: null,
    });
  });
});

describe('undo', () => {
  it('goes back to review when it was in review, else to pending', () => {
    expect(undoStatus('IN_REVIEW')).toBe('IN_REVIEW');
    expect(undoStatus('PENDING')).toBe('PENDING');
    expect(undoStatus(null)).toBe('PENDING');
    // an old approval or rejection never comes back by itself
    expect(undoStatus('APPROVED')).toBe('PENDING');
    expect(undoStatus('REJECTED')).toBe('PENDING');
  });

  it('counts the ten seconds down and stops at zero', () => {
    expect(UNDO_SECONDS).toBe(10);
    expect(undoSecondsLeft(1_000, 1_000)).toBe(10);
    expect(undoSecondsLeft(1_000, 1_001)).toBe(10);
    expect(undoSecondsLeft(1_000, 6_400)).toBe(5);
    expect(undoSecondsLeft(1_000, 10_999)).toBe(1);
    expect(undoSecondsLeft(1_000, 11_000)).toBe(0);
    expect(undoSecondsLeft(1_000, 99_000)).toBe(0);
    // a clock that went backwards never grants more than ten
    expect(undoSecondsLeft(5_000, 1_000)).toBe(10);
  });
});

describe('blockers', () => {
  const blockers = [
    {
      code: 'ATTRIBUTE_TO_CHECK',
      target: { kind: 'attribute' as const, key: 'weight' },
      messageCode: null,
      params: {},
    },
    {
      code: 'ATTRIBUTE_TO_CHECK',
      target: { kind: 'attribute' as const, key: 'weight' },
      messageCode: null,
      params: {},
    },
    {
      code: 'IMAGES_BELOW_MINIMUM',
      target: { kind: 'images' as const, key: 'set' },
      messageCode: null,
      params: { selected: 1, minimum: 3 },
    },
    { code: 'NO_CONTENT', target: null, messageCode: null, params: {} },
  ];

  it('lists each blocker once with its translation key and parameters', () => {
    const views = blockerViews(blockers);
    expect(views).toHaveLength(3);
    expect(views[0]).toMatchObject({ code: 'ATTRIBUTE_TO_CHECK', messageKey: 'review:blockers.ATTRIBUTE_TO_CHECK' });
    expect(views[1]).toMatchObject({ params: { selected: 1, minimum: 3 } });
    expect(new Set(views.map((view) => view.id)).size).toBe(3);
  });

  it('jumps to the attribute, the images step or the text', () => {
    expect(blockerJump(blockers[0]!)).toEqual({ kind: 'attribute', key: 'weight' });
    expect(blockerJump(blockers[2]!)).toEqual({ kind: 'images', key: 'set' });
    expect(blockerJump(blockers[3]!)).toEqual({ kind: 'text', key: '' });
  });

  it('drops a blocker with no code (a newer server) instead of showing an empty line', () => {
    expect(blockerViews([{ code: '', target: null, messageCode: null, params: {} }])).toEqual([]);
  });
});

describe('approveGate', () => {
  it('is open with nothing in the way', () => {
    expect(approveGate({ blockers: 0, canDecide: true, busy: false, loaded: true })).toEqual({
      disabled: false,
      reason: null,
    });
  });

  it('says why it is closed, most important reason first', () => {
    expect(approveGate({ blockers: 2, canDecide: true, busy: false, loaded: true })).toEqual({
      disabled: true,
      reason: 'blockers',
    });
    expect(approveGate({ blockers: 2, canDecide: false, busy: false, loaded: true })).toEqual({
      disabled: true,
      reason: 'permission',
    });
    expect(approveGate({ blockers: 0, canDecide: true, busy: true, loaded: true })).toEqual({
      disabled: true,
      reason: 'busy',
    });
    expect(approveGate({ blockers: 0, canDecide: true, busy: false, loaded: false })).toEqual({
      disabled: true,
      reason: 'loading',
    });
  });
});

describe('classifyDecisionFailure', () => {
  const conflict = { by: 'ana', at: '2026-12-12T10:00:00Z', changes: [], latestEventId: '44' };

  it('opens the conflict dialog for a stale decision', () => {
    const error = new ConflictError('stale', 'REVIEW_STALE', conflict);
    expect(classifyDecisionFailure(error)).toEqual({ kind: 'conflict', conflict, code: 'REVIEW_STALE' });
  });

  it('keeps the blockers of a refused approval instead of a dialog', () => {
    const error = new ConflictError('blocked', 'BLOCKED', conflict);
    expect(classifyDecisionFailure(error).kind).toBe('blocked');
  });

  it('opens the dialog for the other 409 codes of the server', () => {
    for (const code of ['OVERRIDE_CONFLICT', 'LAST_EVIDENCE', 'NOTHING_TO_APPROVE']) {
      expect(classifyDecisionFailure(new ConflictError('x', code, conflict)).kind).toBe('conflict');
    }
  });

  it('shows anything else as a plain error with its message', () => {
    expect(classifyDecisionFailure(new ApiError('Choose why', 400, 'REASON_REQUIRED'))).toEqual({
      kind: 'error',
      message: 'Choose why',
    });
    expect(classifyDecisionFailure(new Error('boom'))).toMatchObject({ kind: 'error', message: 'boom' });
  });
});

describe('clearing a value (R)', () => {
  it('offers five quick reasons, each once', () => {
    expect(CLEAR_QUICK_REASONS).toHaveLength(5);
    expect(new Set(CLEAR_QUICK_REASONS).size).toBe(5);
  });

  it('needs 3 to 500 characters once trimmed, the server limits', () => {
    expect([CLEAR_REASON_MIN_LENGTH, CLEAR_REASON_MAX_LENGTH]).toEqual([3, 500]);
    expect(clearReasonProblem('')).toBe('short');
    expect(clearReasonProblem('  ab  ')).toBe('short');
    expect(clearReasonProblem('abc')).toBeNull();
    expect(clearReasonProblem(`  ${'x'.repeat(500)}  `)).toBeNull();
    expect(clearReasonProblem('x'.repeat(501))).toBe('long');
  });

  it('sends the state, the trimmed reason and what the page was based on', () => {
    expect(clearRequest('  Not on the source  ', { runId: 'run-2', basedOnEventId: '41' })).toEqual({
      state: 'CLEARED',
      reason: 'Not on the source',
      runId: 'run-2',
      expectedEventId: '41',
    });
  });
});
