import { describe, expect, it } from 'vitest';
import {
  RunDetailSchema,
  RunListSchema,
  failuresAcrossRuns,
  finishedRuns,
  formatDuration,
  runDurationMs,
  groupExceptions,
  hasOpenRun,
  receipt,
  runPhase,
  splitRuns,
  stageIndex,
  trackerOf,
  type Run,
  type RunItem,
} from './runs';

const counts = (over: Partial<Run['counts']> = {}): Run['counts'] => ({
  total: 4,
  queued: 0,
  running: 0,
  succeeded: 4,
  failed: 0,
  cancelled: 0,
  ...over,
});

const run = (over: Partial<Run> = {}): Run => ({
  id: '41',
  source: 'USER',
  requestedBy: 'rui@example.com',
  requestedAt: '2026-12-12T09:00:00.000Z',
  state: 'SUCCEEDED',
  collectImages: true,
  counts: counts(),
  creditsEstimated: 32,
  creditsActual: 29,
  startedAt: '2026-12-12T09:05:00.000Z',
  finishedAt: '2026-12-12T10:00:00.000Z',
  ...over,
});

const item = (ean: string, over: Partial<RunItem> = {}): RunItem => ({
  ean,
  title: `Product ${ean}`,
  stage: 'DONE',
  state: 'SUCCEEDED',
  errorCode: null,
  creditsEstimated: 8,
  creditsActual: 7,
  durationMs: 60_000,
  jobRunUrl: null,
  attempt: 1,
  cancelRequested: false,
  stalled: false,
  ...over,
});

describe('stageIndex', () => {
  it('maps the job stages onto the four the person sees; images are scored during verification', () => {
    expect(['QUEUED', 'SEARCH', 'CAPTURE', 'WRITE', 'VERIFY', 'IMAGES', 'DONE', 'WHAT'].map(stageIndex)).toEqual([
      -1, 0, 1, 2, 3, 3, 4, -1,
    ]);
  });
});

describe('trackerOf', () => {
  it('puts the run at its most advanced running product and marks the earlier stages done', () => {
    const tracker = trackerOf([
      item('1', { state: 'RUNNING', stage: 'WRITE' }),
      item('2', { state: 'RUNNING', stage: 'SEARCH' }),
      item('3', { state: 'SUCCEEDED', stage: 'DONE' }),
    ]);
    expect(tracker.current).toBe(2);
    expect(tracker.stages).toEqual(['done', 'done', 'current', 'upcoming']);
    expect(tracker.finished).toBe(false);
    expect(tracker.waiting).toBe(false);
  });

  it('waits, with every stage upcoming, while products are only queued', () => {
    const tracker = trackerOf([item('1', { state: 'QUEUED', stage: 'QUEUED' })]);
    expect(tracker).toMatchObject({ current: null, waiting: true, finished: false });
    expect(tracker.stages).toEqual(['upcoming', 'upcoming', 'upcoming', 'upcoming']);
  });

  it('is finished, every stage done, once nothing is open', () => {
    const tracker = trackerOf([item('1'), item('2', { state: 'FAILED', stage: 'CAPTURE', errorCode: 'X' })]);
    expect(tracker).toMatchObject({ current: null, waiting: false, finished: true });
    expect(tracker.stages).toEqual(['done', 'done', 'done', 'done']);
  });

  it('counts the products whose images are being collected, as a sub-line', () => {
    const tracker = trackerOf([
      item('1', { state: 'RUNNING', stage: 'IMAGES' }),
      item('2', { state: 'RUNNING', stage: 'IMAGES' }),
      item('3', { state: 'RUNNING', stage: 'WRITE' }),
    ]);
    expect(tracker.current).toBe(3);
    expect(tracker.imagesActive).toBe(2);
  });

  it('is finished with no items at all, not stuck waiting', () => {
    expect(trackerOf([])).toMatchObject({ finished: true, waiting: false });
  });
});

describe('groupExceptions', () => {
  it('groups failed products by code, the largest group first, with the action the registry gives', () => {
    const groups = groupExceptions([
      item('1', { state: 'FAILED', errorCode: 'BLANK_SCREENSHOT' }),
      item('2', { state: 'FAILED', errorCode: 'NO_SOURCES_FOUND' }),
      item('3', { state: 'FAILED', errorCode: 'BLANK_SCREENSHOT' }),
      item('4', { state: 'FAILED', errorCode: 'BLANK_SCREENSHOT' }),
      item('5'),
    ]);
    expect(groups.map((g) => [g.code, g.count])).toEqual([
      ['BLANK_SCREENSHOT', 3],
      ['NO_SOURCES_FOUND', 1],
    ]);
    expect(groups[0]).toMatchObject({
      retryable: true,
      retryCredits: 1,
      creditsTotal: 3,
      action: 'RETRY',
      eans: ['1', '3', '4'],
    });
    expect(groups[1]).toMatchObject({ retryable: false, action: 'ATTACH_EVIDENCE', creditsTotal: null });
  });

  it('keeps a code it has never seen as its own group, not retryable', () => {
    const [group] = groupExceptions([item('1', { state: 'FAILED', errorCode: 'BRAND_NEW' })]);
    expect(group).toMatchObject({ code: 'BRAND_NEW', retryable: false, action: 'NONE', known: false });
  });

  it('files a failure with no code under UNKNOWN', () => {
    const [group] = groupExceptions([item('1', { state: 'FAILED', errorCode: null })]);
    expect(group?.code).toBe('UNKNOWN');
  });

  it('does not know the credits of a retry that depends on the stage', () => {
    const [group] = groupExceptions([item('1', { state: 'FAILED', errorCode: 'JOB_FAILED' })]);
    expect(group).toMatchObject({ retryable: true, retryCredits: null, creditsTotal: null });
  });
});

describe('runPhase', () => {
  it('tells apart done, done with failures, failed, cancelled and the two open states', () => {
    expect(runPhase(run())).toBe('DONE');
    expect(runPhase(run({ counts: counts({ succeeded: 3, failed: 1 }) }))).toBe('DONE_WITH_FAILURES');
    expect(runPhase(run({ state: 'FAILED', counts: counts({ succeeded: 0, failed: 4 }) }))).toBe('FAILED');
    expect(runPhase(run({ state: 'CANCELLED' }))).toBe('CANCELLED');
    expect(runPhase(run({ state: 'RUNNING' }))).toBe('RUNNING');
    expect(runPhase(run({ state: 'QUEUED' }))).toBe('QUEUED');
  });
});

describe('receipt', () => {
  it('compares the credits reserved with the credits spent', () => {
    expect(receipt(run())).toEqual({ estimated: 32, actual: 29, delta: -3 });
  });

  it('has no delta while the actual cost is not known', () => {
    expect(receipt(run({ creditsActual: null }))).toEqual({ estimated: 32, actual: null, delta: null });
  });
});

describe('splitRuns', () => {
  const now = new Date('2026-12-12T12:00:00Z');
  it('keeps open runs first, then the last 24 hours, then the older ones', () => {
    const open = run({ id: '3', state: 'RUNNING', finishedAt: null, counts: counts({ running: 1, succeeded: 3 }) });
    const recent = run({ id: '2', finishedAt: '2026-12-12T01:00:00.000Z' });
    const old = run({ id: '1', requestedAt: '2026-12-02T09:00:00.000Z', finishedAt: '2026-12-02T10:00:00.000Z' });
    const split = splitRuns([old, recent, open], now);
    expect(split.open.map((r) => r.id)).toEqual(['3']);
    expect(split.recent.map((r) => r.id)).toEqual(['2']);
    expect(split.older.map((r) => r.id)).toEqual(['1']);
  });
});

describe('polling and the completion notice', () => {
  it('polls only while a run is open', () => {
    expect(hasOpenRun([run()])).toBe(false);
    expect(hasOpenRun([run(), run({ id: '9', state: 'RUNNING' })])).toBe(true);
    expect(hasOpenRun([run({ state: 'QUEUED' })])).toBe(true);
    expect(hasOpenRun([])).toBe(false);
  });

  it('announces a run once, on the read where it goes from open to finished', () => {
    const before = [run({ id: '1', state: 'RUNNING' }), run({ id: '2' })];
    const after = [run({ id: '1' }), run({ id: '2' })];
    expect(finishedRuns(before, after).map((r) => r.id)).toEqual(['1']);
    expect(finishedRuns(after, after)).toEqual([]);
    // a run that appears already finished (first read) is not news
    expect(finishedRuns([], after)).toEqual([]);
  });
});

describe('schemas', () => {
  it('reads the list and the detail of the runs API, ignoring what it does not know', () => {
    expect(RunListSchema.safeParse({ runs: [{ ...run(), extra: 1 }] }).success).toBe(true);
    expect(RunDetailSchema.safeParse({ ...run(), items: [{ ...item('1'), extra: 1 }] }).success).toBe(true);
  });

  it('refuses a run without an id', () => {
    expect(RunListSchema.safeParse({ runs: [{ ...run(), id: undefined }] }).success).toBe(false);
  });
});

describe('durations', () => {
  it('writes hours and minutes, or "under a minute", and nothing while unknown', () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(-5)).toBeNull();
    expect(formatDuration(30_000)).toMatch(/^< 1\s?min$/);
    expect(formatDuration(14 * 60_000)).toMatch(/^14\s?min$/);
    expect(formatDuration((3 * 60 + 12) * 60_000)).toMatch(/^3\s?hr 12\s?min$/);
  });

  it('measures a finished run start to finish and an open one start to now', () => {
    const now = new Date('2026-12-12T10:30:00Z');
    expect(runDurationMs({ startedAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:20:00Z' }, now)).toBe(
      20 * 60_000
    );
    expect(runDurationMs({ startedAt: '2026-12-12T09:00:00Z', finishedAt: null }, now)).toBe(90 * 60_000);
    expect(runDurationMs({ startedAt: null, finishedAt: null }, now)).toBeNull();
  });
});

describe('failuresAcrossRuns', () => {
  it('lists a failed product once, and not at all when a newer run took it again', () => {
    const failed = (ean: string) => item(ean, { state: 'FAILED', errorCode: 'BLANK_SCREENSHOT' });
    const older = { id: '1', requestedAt: '2026-12-10T09:00:00Z', items: [failed('a'), failed('b')] };
    const newer = { id: '2', requestedAt: '2026-12-11T09:00:00Z', items: [item('a'), failed('c')] };
    expect(failuresAcrossRuns([older, newer]).map((i) => i.ean)).toEqual(['c', 'b']);
  });
});
