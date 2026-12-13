import type { RejectDraft } from './decision';

/*
 * The defect reason and note a person is writing for one product of a batch's sample. It lives outside the decision
 * bar, so a bar that unmounts and mounts again (access went away and came back) finds what was typed. It belongs to one
 * batch and one product: opening another product or another batch drops it, and saving the defect clears it. It lives
 * no longer than the workstation page holding it: leaving the page, or the address leaving sample mode, releases it, so
 * coming back to the same address (browser Back) starts empty.
 */

export const EMPTY_DRAFT: RejectDraft = Object.freeze({ reason: null, note: '', suggestRule: false });

export const sampleDraftKey = (batchId: string, ean: string) => `${batchId}\u0000${ean}`;

export interface SampleDraftStore {
  /** The draft for this batch and product; the same object while it does not change. */
  read(key: string): RejectDraft;
  write(key: string, draft: RejectDraft): void;
  /** Clears the draft of this key (a saved defect); another key's draft is left alone. */
  clear(key: string): void;
  /** The product on screen is now `key`: a draft of any other product or batch is dropped. */
  claim(key: string): void;
  /** Drops any draft: the workstation page that held it is gone. */
  release(): void;
  subscribe(listener: () => void): () => void;
}

export function createSampleDraftStore(): SampleDraftStore {
  // one slot: only the product on screen can have a draft
  let slot: { key: string; draft: RejectDraft } | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  const drop = () => {
    slot = null;
    emit();
  };
  return {
    read: (key) => (slot && slot.key === key ? slot.draft : EMPTY_DRAFT),
    write(key, draft) {
      slot = { key, draft };
      emit();
    },
    clear(key) {
      if (slot?.key === key) drop();
    },
    claim(key) {
      if (slot && slot.key !== key) drop();
    },
    release() {
      if (slot) drop();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** The one store of the page. */
export const sampleDrafts = createSampleDraftStore();

/**
 * The effect of the workstation page: while the address names a batch, the page holds the drafts, and its cleanup
 * (the page unmounting, or the address leaving that batch) releases them. Under React StrictMode the effect runs, is
 * cleaned up and runs again at mount, before anything can be typed, so that release finds nothing. The decision bar
 * unmounting (access going away) is not this cleanup: the page stays, and so does the draft.
 */
export function scopeSampleDrafts(store: SampleDraftStore, batchId: string | null): () => void {
  if (!batchId) return () => undefined;
  return () => store.release();
}
