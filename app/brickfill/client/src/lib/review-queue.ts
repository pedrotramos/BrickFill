import { z } from 'zod';
import { ApiError } from './api-errors';
import { api } from './api/client';
import { parseWorkflow, type Workflow } from './workflow';

/*
 * The review queue as the workstation walks it (ui-spec §4.5): the products a person owes a decision on, in one
 * order, with a position, previous and next, skip, and a memory that survives a reload (sessionStorage). The list
 * comes from the catalog API (`tab=review`); this module never decides which products are in it, only keeps the
 * snapshot taken when the person started and moves through it.
 */

export type QueueSort = 'impact' | 'title';

export interface QueueItem {
  ean: string;
  title: string;
  state?: string;
}

export interface QueueContext {
  /** The order of the session. Skipping moves a product to the end. */
  eans: string[];
  titles: Record<string, string>;
  /** Products the person decided on in this session: they stay in the list (a stable position) but are not next. */
  done: string[];
  skipped: string[];
  sort: QueueSort;
}

export function createQueueContext(items: readonly QueueItem[], options: { sort: QueueSort }): QueueContext {
  const eans: string[] = [];
  const titles: Record<string, string> = {};
  for (const item of items) {
    if (!item.ean || eans.includes(item.ean)) continue;
    eans.push(item.ean);
    if (item.title) titles[item.ean] = item.title;
  }
  return { eans, titles, done: [], skipped: [], sort: options.sort };
}

export function positionOf(context: QueueContext, ean: string): { index: number; total: number } | null {
  const index = context.eans.indexOf(ean);
  return index < 0 ? null : { index: index + 1, total: context.eans.length };
}

/** The numbers of the goal-gradient bar: where the product is, how many are decided, how many are left. */
export function progressOf(
  context: QueueContext,
  ean: string
): { index: number; total: number; reviewed: number; remaining: number } | null {
  const position = positionOf(context, ean);
  if (!position) return null;
  const reviewed = context.done.filter((done) => context.eans.includes(done)).length;
  return { ...position, reviewed, remaining: position.total - reviewed };
}

/** Previous and next product of `[` and `]`: neighbours in the list, no wrapping at either end. */
export function adjacent(context: QueueContext, ean: string): { previous: string | null; next: string | null } {
  const index = context.eans.indexOf(ean);
  if (index < 0) return { previous: null, next: null };
  return { previous: context.eans[index - 1] ?? null, next: context.eans[index + 1] ?? null };
}

/** Skip: the product goes to the end of the list. No state changes anywhere; it is only a place in my queue. */
export function skipProduct(context: QueueContext, ean: string): QueueContext {
  const index = context.eans.indexOf(ean);
  if (index < 0 || index === context.eans.length - 1) return context;
  return {
    ...context,
    eans: [...context.eans.slice(0, index), ...context.eans.slice(index + 1), ean],
    skipped: context.skipped.includes(ean) ? context.skipped : [...context.skipped, ean],
  };
}

export function markDone(context: QueueContext, ean: string): QueueContext {
  return context.done.includes(ean) ? context : { ...context, done: [...context.done, ean] };
}

/** An undone decision: the product is owed a decision again, so it is next in line again. */
export function markOpen(context: QueueContext, ean: string): QueueContext {
  return context.done.includes(ean) ? { ...context, done: context.done.filter((done) => done !== ean) } : context;
}

/** The product "Next" leads to after a decision: the next open one in the list, then from the top; null when none. */
export function nextTarget(context: QueueContext, ean: string): string | null {
  const open = (candidate: string) => candidate !== ean && !context.done.includes(candidate);
  const index = context.eans.indexOf(ean);
  const after = index < 0 ? context.eans : context.eans.slice(index + 1);
  const before = index < 0 ? [] : context.eans.slice(0, index);
  return after.find(open) ?? before.find(open) ?? null;
}

/** How long the product stays open before the next one is read ahead (Doherty: it is there when asked for). */
export const PREFETCH_DELAY_MILLISECONDS = 1000;

/** The product to read ahead: the next open one below, no wrapping. */
export function prefetchTarget(context: QueueContext, ean: string): string | null {
  const index = context.eans.indexOf(ean);
  if (index < 0) return null;
  return context.eans.slice(index + 1).find((candidate) => !context.done.includes(candidate)) ?? null;
}

/* ---- kept across a reload ---- */

interface TextStorage {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
}

export const QUEUE_STORAGE_KEY = 'brickfill.review.queue';

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];

export function saveQueueContext(storage: TextStorage | null | undefined, context: QueueContext): void {
  try {
    storage?.setItem(QUEUE_STORAGE_KEY, JSON.stringify(context));
  } catch {
    // blocked or full storage: the queue lives for this page only
  }
}

export function loadQueueContext(storage: TextStorage | null | undefined): QueueContext | null {
  try {
    const raw = storage?.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return null;
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const stored = body as Record<string, unknown>;
    if (!Array.isArray(stored.eans)) return null;
    const titles: Record<string, string> = {};
    if (stored.titles && typeof stored.titles === 'object' && !Array.isArray(stored.titles)) {
      for (const [ean, title] of Object.entries(stored.titles)) if (typeof title === 'string') titles[ean] = title;
    }
    return {
      eans: strings(stored.eans),
      titles,
      done: strings(stored.done),
      skipped: strings(stored.skipped),
      sort: stored.sort === 'impact' ? 'impact' : 'title',
    };
  } catch {
    return null;
  }
}

/** A stored queue is only resumed for a product that is in it: a link to any other product starts its own. */
export function resolveQueueContext(context: QueueContext | null, ean: string): QueueContext | null {
  return context && context.eans.includes(ean) ? context : null;
}

export function sessionQueueStorage(): TextStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/* ---- the catalog page the queue is built from ---- */

export interface QueuePage {
  items: QueueItem[];
  nextCursor: string | null;
  total: number;
  /** Whether impact signals exist (ordering by impact needs them). */
  signals: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function parseQueuePage(payload: unknown): QueuePage {
  const body = asRecord(payload);
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const items: QueueItem[] = [];
  for (const row of rows) {
    const record = asRecord(row);
    if (!record || typeof record.ean !== 'string' || !record.ean) continue;
    const state = asRecord(record.workflow)?.state;
    items.push({
      ean: record.ean,
      title: typeof record.title === 'string' ? record.title : '',
      ...(typeof state === 'string' ? { state } : {}),
    });
  }
  return {
    items,
    nextCursor: typeof body?.nextCursor === 'string' ? body.nextCursor : null,
    total: typeof body?.total === 'number' && Number.isFinite(body.total) ? body.total : 0,
    signals: asRecord(body?.signals)?.available === true,
  };
}

/** Impact only when the workspace has signals; otherwise the catalog order the shell's queue count also uses. */
export function chooseQueueSort(signalsAvailable: boolean | undefined): QueueSort {
  return signalsAvailable ? 'impact' : 'title';
}

const PAGE_SIZE = 100;
/** A review session never needs more than this: the queue is a working set, not the catalog. */
const MAX_PAGES = 5;

async function readPage(sort: QueueSort, cursor: string | null, signal?: AbortSignal): Promise<QueuePage> {
  const query = new URLSearchParams({ tab: 'review', sort, limit: String(PAGE_SIZE) });
  if (cursor) query.set('cursor', cursor);
  const payload = await api.request(`/api/catalog/products?${query.toString()}`, z.unknown(), {
    signal,
    fallbackKey: 'errors:LAKEBASE_QUERY_FAILED',
  });
  return parseQueuePage(payload);
}

/** The products awaiting a decision, in the order of the session (impact first when it exists). */
export async function loadReviewQueue(
  preferred: QueueSort,
  signal?: AbortSignal
): Promise<{ items: QueueItem[]; total: number; sort: QueueSort }> {
  let sort = preferred;
  const items: QueueItem[] = [];
  let cursor: string | null = null;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let read: QueuePage;
    try {
      read = await readPage(sort, cursor, signal);
    } catch (error) {
      // no signals yet: the same queue in the catalog order
      if (sort === 'impact' && error instanceof ApiError && error.code === 'SIGNALS_UNAVAILABLE') {
        sort = 'title';
        items.length = 0;
        cursor = null;
        page = -1;
        continue;
      }
      throw error;
    }
    items.push(...read.items);
    total = read.total;
    cursor = read.nextCursor;
    if (!cursor) break;
  }
  return { items, total, sort };
}

/* ---- one product, as the catalog lists it (its workflow state, flags and thumbnail) ---- */

export interface ProductRow {
  ean: string;
  title: string;
  brand: string;
  category: string | null;
  subcategory: string | null;
  workflow: Workflow | null;
  thumbUrl: string | null;
}

export function parseProductRow(payload: unknown, ean: string): ProductRow | null {
  const body = asRecord(payload);
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  for (const row of rows) {
    const record = asRecord(row);
    if (!record || record.ean !== ean) continue;
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);
    return {
      ean,
      title: text(record.title) ?? '',
      brand: text(record.brand) ?? '',
      category: text(record.category),
      subcategory: text(record.subcategory),
      workflow: parseWorkflow(record.workflow),
      thumbUrl: text(asRecord(record.images)?.primaryThumbUrl),
    };
  }
  return null;
}

/** The catalog row of a GTIN: the search reads a GTIN typed as digits. */
export async function loadProductRow(ean: string, signal?: AbortSignal): Promise<ProductRow | null> {
  const query = new URLSearchParams({ tab: 'all', q: ean, limit: '5' });
  const payload = await api.request(`/api/catalog/products?${query.toString()}`, z.unknown(), {
    signal,
    fallbackKey: 'errors:LAKEBASE_QUERY_FAILED',
  });
  return parseProductRow(payload, ean);
}
