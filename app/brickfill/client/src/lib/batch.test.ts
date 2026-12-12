import { describe, expect, it } from 'vitest';
import {
  BatchSchema,
  EligibilitySchema,
  eligibilityRows,
  groupDropped,
  nextToJudge,
  parseBatchId,
  recallBatch,
  rememberBatch,
  forgetBatch,
  releaseLock,
  batchAvailability,
  sampleModeState,
  sampleLink,
  samplePhase,
  sampleProgress,
  stepOf,
  type Batch,
  type SampleItem,
} from './batch';

const ID = '00000000-0000-4000-8000-000000000007';

function item(ean: string, verdict: SampleItem['verdict'] = null): SampleItem {
  return {
    ean,
    title: `Product ${ean}`,
    subcategoryId: null,
    verdict,
    defectReason: verdict === 'DEFECT' ? 'OTHER' : null,
  };
}

function batch(overrides: Partial<Batch> = {}): Batch {
  const sample = overrides.sample ?? [item('1'), item('2'), item('3'), item('4'), item('5')];
  return {
    id: ID,
    state: 'SAMPLING',
    categoryId: 'C-PHONES',
    size: 40,
    sampleSize: sample.length,
    ruleVersion: 1,
    rule: { sampleRate: 0.1, sampleMin: 5, sampleMax: 25, maxDefects: 0, maxSize: 200 },
    eligibilityHash: 'a'.repeat(64),
    createdBy: 'rita@x.com',
    createdAt: '2026-12-09T09:00:00.000Z',
    sample,
    locked: true,
    lockedReason: 'SAMPLE_INCOMPLETE',
    releasedBy: null,
    releasedAt: null,
    ...overrides,
  };
}

const judged = (verdicts: SampleItem['verdict'][]) =>
  verdicts.map((verdict, index) => item(String(index + 1), verdict));

describe('sampleProgress', () => {
  it('counts what was judged and the defects, from the products themselves', () => {
    expect(sampleProgress(judged(['PASS', 'DEFECT', null, null, 'PASS']), 1)).toEqual({
      total: 5,
      reviewed: 3,
      defects: 1,
      remaining: 2,
      maxDefects: 1,
      percent: 60,
    });
  });

  it('is zero and never divides by zero for an empty sample', () => {
    expect(sampleProgress([], 0)).toMatchObject({ total: 0, reviewed: 0, percent: 0, remaining: 0 });
  });
});

describe('samplePhase (the sample-state machine)', () => {
  it('is EMPTY, JUDGING, COMPLETE or OVER_LIMIT, and a defect over the limit wins over everything', () => {
    expect(samplePhase(sampleProgress([], 0))).toBe('EMPTY');
    expect(samplePhase(sampleProgress(judged([null, null]), 0))).toBe('JUDGING');
    expect(samplePhase(sampleProgress(judged(['PASS', null]), 0))).toBe('JUDGING');
    expect(samplePhase(sampleProgress(judged(['PASS', 'PASS']), 0))).toBe('COMPLETE');
    // judging is not over, but the limit is already broken: the batch is blocked now, not at the end
    expect(samplePhase(sampleProgress(judged(['DEFECT', null]), 0))).toBe('OVER_LIMIT');
    expect(samplePhase(sampleProgress(judged(['DEFECT', 'PASS']), 0))).toBe('OVER_LIMIT');
  });

  it('allows defects up to the limit and no more', () => {
    expect(samplePhase(sampleProgress(judged(['DEFECT', 'PASS']), 1))).toBe('COMPLETE');
    expect(samplePhase(sampleProgress(judged(['DEFECT', 'DEFECT']), 1))).toBe('OVER_LIMIT');
  });
});

describe('releaseLock: the release stays locked until the sample is complete and defects are within the limit', () => {
  it('is locked while any sample product is not judged', () => {
    const lock = releaseLock(batch({ sample: judged(['PASS', 'PASS', 'PASS', 'PASS', null]) }));
    expect(lock).toEqual({ locked: true, reason: 'SAMPLE_INCOMPLETE' });
  });

  it('is locked when defects are above the limit, even when the whole sample is judged', () => {
    const lock = releaseLock(
      batch({
        sample: judged(['PASS', 'PASS', 'PASS', 'PASS', 'DEFECT']),
        state: 'BLOCKED',
        lockedReason: 'DEFECTS_ABOVE_LIMIT',
      })
    );
    expect(lock).toEqual({ locked: true, reason: 'DEFECTS_ABOVE_LIMIT' });
  });

  it('unlocks only with every product judged and defects within the limit', () => {
    const open = batch({ sample: judged(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']), locked: false, lockedReason: null });
    expect(releaseLock(open)).toEqual({ locked: false, reason: null });
    const tolerant = batch({
      sample: judged(['PASS', 'PASS', 'PASS', 'PASS', 'DEFECT']),
      rule: { sampleRate: 0.1, sampleMin: 5, sampleMax: 25, maxDefects: 1, maxSize: 200 },
      locked: false,
      lockedReason: null,
    });
    expect(releaseLock(tolerant)).toEqual({ locked: false, reason: null });
  });

  it('never unlocks on its own what the server still locks (the server decides, the page only adds)', () => {
    const done = judged(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    expect(releaseLock(batch({ sample: done, locked: true, lockedReason: 'SAMPLE_TOO_SMALL' }))).toEqual({
      locked: true,
      reason: 'SAMPLE_TOO_SMALL',
    });
    // a lock without a reason fails closed
    expect(releaseLock(batch({ sample: done, locked: true, lockedReason: null })).locked).toBe(true);
  });

  it('never unlocks what the sample itself says is not done, even if the server said open (stale data)', () => {
    const stale = batch({ sample: judged(['PASS', null, 'PASS', 'PASS', 'PASS']), locked: false, lockedReason: null });
    expect(releaseLock(stale)).toEqual({ locked: true, reason: 'SAMPLE_INCOMPLETE' });
  });

  it('an empty sample is never a pass', () => {
    expect(releaseLock(batch({ sample: [], locked: false, lockedReason: null })).locked).toBe(true);
  });

  it('a released or cancelled batch has nothing left to release', () => {
    expect(releaseLock(batch({ state: 'RELEASED', locked: false, lockedReason: null }))).toEqual({
      locked: true,
      reason: 'RELEASED',
    });
    expect(releaseLock(batch({ state: 'CANCELLED', locked: true, lockedReason: 'CANCELLED' }))).toEqual({
      locked: true,
      reason: 'CANCELLED',
    });
  });
});

describe('nextToJudge', () => {
  const sample = judged(['PASS', null, 'PASS', null, null]);

  it('is the first product without a verdict', () => {
    expect(nextToJudge(sample)).toBe('2');
  });

  it('continues after the product being looked at, and wraps around to what was skipped', () => {
    expect(nextToJudge(sample, '2')).toBe('4');
    expect(nextToJudge(sample, '5')).toBe('2');
    expect(nextToJudge(sample, '3')).toBe('4');
  });

  it('does not offer the product that was just judged, and is null when every product has a verdict', () => {
    expect(nextToJudge(judged(['PASS', 'PASS']), '1')).toBeNull();
    expect(nextToJudge([item('1'), item('2', 'PASS')], '1')).toBeNull();
    expect(nextToJudge([])).toBeNull();
  });
});

describe('stepOf (which of the three steps is the live one)', () => {
  it('is 1 with no batch, or a cancelled one', () => {
    expect(stepOf(null)).toBe(1);
    expect(stepOf(batch({ state: 'CANCELLED', lockedReason: 'CANCELLED' }))).toBe(1);
  });

  it('is 2 while the sample is being judged or blocked, 3 once only the release is left, then done', () => {
    expect(stepOf(batch())).toBe(2);
    expect(stepOf(batch({ sample: judged(['DEFECT', 'PASS', 'PASS', 'PASS', 'PASS']), state: 'BLOCKED' }))).toBe(2);
    expect(
      stepOf(batch({ sample: judged(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']), locked: false, lockedReason: null }))
    ).toBe(3);
    expect(stepOf(batch({ state: 'RELEASED', locked: false, lockedReason: null }))).toBe('done');
  });
});

describe('eligibilityRows', () => {
  it('orders the reasons by how many products they hold, and keeps a reason this build does not know', () => {
    const rows = eligibilityRows([
      { reason: 'IMAGES_NOT_READY', count: 8 },
      { reason: 'CRITICAL_NOT_VERIFIED', count: 41 },
      { reason: 'SOMETHING_NEW', count: 8 },
      { reason: 'EXCEPTION', count: 0 },
    ]);
    expect(rows.map((row) => row.reason)).toEqual(['CRITICAL_NOT_VERIFIED', 'IMAGES_NOT_READY', 'SOMETHING_NEW']);
    expect(rows.find((row) => row.reason === 'SOMETHING_NEW')).toMatchObject({ known: false, count: 8 });
    expect(rows[0]).toMatchObject({ known: true });
  });

  it('is empty for nothing', () => {
    expect(eligibilityRows([])).toEqual([]);
  });
});

describe('groupDropped', () => {
  it('groups the products that left the batch by why, most first', () => {
    expect(
      groupDropped([
        { ean: '1', reason: 'CHANGED_SINCE_DRAWN' },
        { ean: '2', reason: 'EXCEPTION' },
        { ean: '3', reason: 'CHANGED_SINCE_DRAWN' },
      ])
    ).toEqual([
      { reason: 'CHANGED_SINCE_DRAWN', count: 2 },
      { reason: 'EXCEPTION', count: 1 },
    ]);
  });
});

describe('links and memory', () => {
  it('opens a sample product in the workstation with the batch it belongs to', () => {
    expect(sampleLink('7900000001065', ID)).toBe(`/review/7900000001065?batch=${ID}`);
    expect(sampleLink('a/b', ID)).toBe(`/review/a%2Fb?batch=${ID}`);
  });

  it('only takes a batch id that looks like one the server made', () => {
    expect(parseBatchId(ID)).toBe(ID);
    expect(parseBatchId('0000000a-0000-4000-8000-00000000000b')).not.toBeNull();
    expect(parseBatchId('0000000A-0000-4000-8000-00000000000B')).toBeNull();
    expect(parseBatchId('../../etc')).toBeNull();
    expect(parseBatchId('')).toBeNull();
    expect(parseBatchId(null)).toBeNull();
  });

  it('remembers the open batch so coming back resumes it, and survives a storage that throws', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    expect(recallBatch(storage)).toBeNull();
    rememberBatch(storage, ID);
    expect(recallBatch(storage)).toBe(ID);
    forgetBatch(storage);
    expect(recallBatch(storage)).toBeNull();
    store.set('brickfill.batch.open', 'not a batch id');
    expect(recallBatch(storage)).toBeNull();
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => rememberBatch(broken, ID)).not.toThrow();
    expect(recallBatch(broken)).toBeNull();
    expect(() => forgetBatch(broken)).not.toThrow();
  });
});

describe('the server answers, parsed tolerantly', () => {
  it('reads a batch and ignores fields it does not know', () => {
    const parsed = BatchSchema.parse({
      id: ID,
      state: 'BLOCKED',
      categoryId: 'C-PHONES',
      size: 39,
      sampleSize: 5,
      seed: ID,
      ruleVersion: 1,
      rule: { sampleRate: 0.1, sampleMin: 5, sampleMax: 25, maxDefects: 0, maxSize: 200, minImageConsistency: 80 },
      eligibilityHash: 'b'.repeat(64),
      createdBy: 'rita@x.com',
      createdAt: null,
      sample: [{ ean: '1', title: null, subcategoryId: 'S', verdict: 'DEFECT', defectReason: 'OTHER', extra: true }],
      progress: { reviewed: 1, total: 1, defects: 1, maxDefects: 0 },
      locked: true,
      lockedReason: 'DEFECTS_ABOVE_LIMIT',
      releasedBy: null,
      releasedAt: null,
      somethingNew: 1,
    });
    expect(parsed.sample[0]).toMatchObject({ ean: '1', title: null, verdict: 'DEFECT' });
    expect(parsed.rule.maxDefects).toBe(0);
  });

  it('turns an unknown lock reason or verdict into "not known", never into an unlock', () => {
    const parsed = BatchSchema.parse({
      id: ID,
      state: 'SAMPLING',
      categoryId: 'C',
      size: 1,
      sampleSize: 1,
      ruleVersion: 1,
      rule: {},
      eligibilityHash: 'c'.repeat(64),
      createdBy: 'x',
      sample: [{ ean: '1', verdict: 'MAYBE' }],
      locked: true,
      lockedReason: 'SOMETHING_NEW',
    });
    expect(parsed.sample[0]!.verdict).toBeNull();
    expect(releaseLock(parsed).locked).toBe(true);
  });

  it('reads the eligibility', () => {
    const parsed = EligibilitySchema.parse({
      categoryId: 'C-PHONES',
      eligible: 40,
      eligibleTotal: 40,
      scanned: 43,
      truncated: false,
      maxSize: 200,
      sampleSize: 5,
      eligibilityHash: 'd'.repeat(64),
      notEligible: [{ reason: 'CRITICAL_NOT_VERIFIED', count: 3 }],
    });
    expect(parsed).toMatchObject({ eligible: 40, sampleSize: 5, maxSize: 200 });
    expect(parsed.notEligible).toEqual([{ reason: 'CRITICAL_NOT_VERIFIED', count: 3 }]);
  });
});

const ready = (roles: string[], capabilities: string[] | undefined, batchEnabled: boolean | undefined) =>
  ({ state: 'ready', roles, capabilities, batchEnabled }) as const;
const BATCH_CAPABILITIES = ['catalog.read', 'review.act', 'review.decide', 'review.batch'];

describe('batchAvailability: the feature needs the role, the capability AND the workspace switch; unknown means no', () => {
  it('is closed while the identity is loading or when it failed, never open', () => {
    expect(batchAvailability({ state: 'loading' })).toBe('loading');
    expect(batchAvailability({ state: 'failed' })).toBe('failed');
  });

  it('a missing capability list or switch is unknown, so closed', () => {
    expect(batchAvailability(ready(['REVIEWER'], undefined, true))).toBe('failed');
    expect(batchAvailability(ready(['REVIEWER'], BATCH_CAPABILITIES, undefined))).toBe('feature-off');
  });

  it('opens for a reviewer or an administrator holding the capability with the switch on', () => {
    expect(batchAvailability(ready(['REVIEWER'], BATCH_CAPABILITIES, true))).toBe('allowed');
    expect(batchAvailability(ready(['ADMIN'], BATCH_CAPABILITIES, true))).toBe('allowed');
  });

  it('the switch off closes it for everyone, an administrator included, and says it is the switch', () => {
    expect(batchAvailability(ready(['ADMIN'], BATCH_CAPABILITIES, false))).toBe('feature-off');
    expect(batchAvailability(ready(['REVIEWER'], BATCH_CAPABILITIES.slice(0, 3), false))).toBe('feature-off');
  });

  it('a requester never has it, with the switch on or off', () => {
    expect(batchAvailability(ready(['REQUESTER'], ['catalog.read', 'enrich.request'], true))).toBe('no-role');
    expect(batchAvailability(ready(['REQUESTER'], ['catalog.read', 'enrich.request'], false))).toBe('no-role');
    expect(batchAvailability(ready([], [], true))).toBe('no-role');
  });

  it('a reviewer without the capability while the switch is on has no role for it', () => {
    expect(batchAvailability(ready(['REVIEWER'], ['catalog.read', 'review.act'], true))).toBe('no-role');
  });
});

describe('sampleModeState: what a ?batch= address really is', () => {
  const sample = [item('7'), item('8', 'PASS')];
  const live = batch({ sample });
  const input = (over: Partial<Parameters<typeof sampleModeState>[0]> = {}) => ({
    status: 'ready' as const,
    errorCode: null,
    batch: live,
    ean: '7',
    ...over,
  });

  it('is loading while the batch is read', () => {
    expect(sampleModeState(input({ status: 'loading', batch: null }))).toBe('loading');
  });

  it('is active only for a product of the sample of an open batch', () => {
    expect(sampleModeState(input())).toBe('active');
    expect(sampleModeState(input({ batch: batch({ sample, state: 'BLOCKED' }) }))).toBe('active');
  });

  it('a batch the server does not know (an old, foreign or made-up id) is not found', () => {
    expect(sampleModeState(input({ status: 'error', errorCode: 'BATCH_NOT_FOUND', batch: null }))).toBe('not-found');
    expect(sampleModeState(input({ status: 'error', errorCode: 'INVALID_BATCH', batch: null }))).toBe('not-found');
  });

  it('a refusal (the feature is off, or the person has no right to it) is unavailable, not an error to retry', () => {
    expect(sampleModeState(input({ status: 'error', errorCode: 'BATCH_DISABLED', batch: null }))).toBe('unavailable');
    expect(sampleModeState(input({ status: 'error', errorCode: 'FORBIDDEN', batch: null }))).toBe('unavailable');
  });

  it('any other failure is an error with Retry', () => {
    expect(sampleModeState(input({ status: 'error', errorCode: 'BATCH_FAILED', batch: null }))).toBe('error');
    expect(sampleModeState(input({ status: 'error', errorCode: null, batch: null }))).toBe('error');
  });

  it('a released or cancelled batch is closed, whatever the product', () => {
    expect(sampleModeState(input({ batch: batch({ sample, state: 'RELEASED' }) }))).toBe('closed');
    expect(sampleModeState(input({ batch: batch({ sample, state: 'CANCELLED' }) }))).toBe('closed');
    expect(sampleModeState(input({ batch: batch({ sample, state: 'CANCELLED' }), ean: '999' }))).toBe('closed');
  });

  it('a product outside the sample of an open batch is not in the sample', () => {
    expect(sampleModeState(input({ ean: '999' }))).toBe('not-in-sample');
  });

  it('leaves sample mode the moment access is lost (the switch turned off, or the capability gone), whatever was loaded', () => {
    expect(sampleModeState(input({ access: 'feature-off' }))).toBe('unavailable');
    expect(sampleModeState(input({ access: 'no-role' }))).toBe('unavailable');
    expect(sampleModeState(input({ access: 'feature-off', status: 'loading', batch: null }))).toBe('unavailable');
    expect(sampleModeState(input({ access: 'feature-off', batch: batch({ sample, state: 'RELEASED' }) }))).toBe(
      'unavailable'
    );
  });

  it('stays in sample mode while access is allowed, still being read, or unreadable (the server refuses on every call)', () => {
    for (const access of ['allowed', 'loading', 'failed'] as const) {
      expect(sampleModeState(input({ access }))).toBe('active');
    }
  });

  it('and comes back when access does: the same sample is active again', () => {
    expect(sampleModeState(input({ access: 'feature-off' }))).toBe('unavailable');
    expect(sampleModeState(input({ access: 'allowed' }))).toBe('active');
  });
});
