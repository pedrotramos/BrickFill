import { describe, expect, it, vi } from 'vitest';
import { EMPTY_DRAFT, createSampleDraftStore, sampleDraftKey, scopeSampleDrafts } from './sample-draft';

const A = sampleDraftKey('00000000-0000-4000-8000-000000000001', '7900000001065');
const OTHER_ITEM = sampleDraftKey('00000000-0000-4000-8000-000000000001', '7900000001072');
const OTHER_BATCH = sampleDraftKey('00000000-0000-4000-8000-000000000002', '7900000001065');
const drafted = { reason: 'OTHER' as const, note: 'The colour in the title is wrong', suggestRule: false };

describe('the defect draft of a sample product', () => {
  it('is empty until something is drafted', () => {
    expect(createSampleDraftStore().read(A)).toBe(EMPTY_DRAFT);
  });

  it('outlives the screen that drew it: a remount for the same batch and product finds the reason and the note', () => {
    const store = createSampleDraftStore();
    store.write(A, drafted);
    // the decision bar unmounts (access went away) and mounts again (it came back): nothing here clears it
    store.claim(A);
    expect(store.read(A)).toEqual(drafted);
  });

  it('belongs to one batch and one product: another product or another batch starts empty, and drops it', () => {
    const store = createSampleDraftStore();
    store.write(A, drafted);
    expect(store.read(OTHER_ITEM)).toBe(EMPTY_DRAFT);
    store.claim(OTHER_ITEM);
    expect(store.read(A)).toBe(EMPTY_DRAFT); // back on the first product: the draft was left behind on purpose
    store.write(A, drafted);
    store.claim(OTHER_BATCH);
    expect(store.read(A)).toBe(EMPTY_DRAFT);
  });

  it('is cleared once the defect is saved, and only for its own key', () => {
    const store = createSampleDraftStore();
    store.write(A, drafted);
    store.clear(OTHER_ITEM);
    expect(store.read(A)).toEqual(drafted);
    store.clear(A);
    expect(store.read(A)).toBe(EMPTY_DRAFT);
  });

  it('tells its readers when it changes, and gives the same object back while it does not (a stable snapshot)', () => {
    const store = createSampleDraftStore();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.write(A, drafted);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.read(A)).toBe(store.read(A));
    store.claim(A); // same key: no change, no call
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    store.clear(A);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('the draft lives as long as the workstation page that holds it', () => {
  const BATCH = '00000000-0000-4000-8000-000000000001';

  it('release drops whatever was drafted, and tells its readers', () => {
    const store = createSampleDraftStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.write(A, drafted);
    store.release();
    expect(store.read(A)).toBe(EMPTY_DRAFT);
    expect(listener).toHaveBeenCalledTimes(2);
    store.release(); // nothing left: no call
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('leaving the page (its cleanup) releases the draft: coming back to the same address starts empty', () => {
    const store = createSampleDraftStore();
    const leave = scopeSampleDrafts(store, BATCH);
    store.write(A, drafted);
    leave(); // the page unmounts: back to the batch page
    scopeSampleDrafts(store, BATCH); // browser Back: the same workstation address, a new page
    expect(store.read(A)).toBe(EMPTY_DRAFT);
  });

  it('the address leaving sample mode (no batch, or another batch) releases it too', () => {
    const store = createSampleDraftStore();
    const change = scopeSampleDrafts(store, BATCH);
    store.write(A, drafted);
    change(); // the effect re-runs for the new address: its cleanup runs first
    scopeSampleDrafts(store, null);
    expect(store.read(A)).toBe(EMPTY_DRAFT);
  });

  it("under React StrictMode (mount, cleanup, mount again) a draft typed afterwards still survives the bar's unmount and remount", () => {
    const store = createSampleDraftStore();
    // StrictMode in development: the page's effect runs, is cleaned up, and runs again before anyone types
    scopeSampleDrafts(store, BATCH)();
    const leave = scopeSampleDrafts(store, BATCH);
    store.write(A, drafted);
    // the switch goes off and on: only the decision bar unmounts and mounts; the page and its scope stay
    store.claim(A);
    expect(store.read(A)).toEqual(drafted);
    leave();
    expect(store.read(A)).toBe(EMPTY_DRAFT);
  });

  it('a page without a batch in its address has nothing to scope', () => {
    const store = createSampleDraftStore();
    store.write(A, drafted);
    const leave = scopeSampleDrafts(store, null);
    expect(store.read(A)).toEqual(drafted);
    leave();
    expect(store.read(A)).toEqual(drafted);
  });
});
