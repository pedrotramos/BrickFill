/*
 * The publishing order of a product's images, as pure functions (ui-spec §4.6). The order is an array of image ids:
 * index 0 is the cover (position 1), there is exactly one cover while anything is selected, and nothing here can lose or
 * duplicate an image. Every function returns a new array.
 */

export type SetProblem = 'DUPLICATE' | 'NOT_SELECTABLE' | 'TOO_MANY';

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** Puts `id` at `index` (clamped); an id that is not in the order leaves it alone. */
export function moveTo(order: readonly string[], id: string, index: number): string[] {
  const from = order.indexOf(id);
  if (from < 0) return [...order];
  const rest = order.filter((item) => item !== id);
  rest.splice(clamp(index, 0, rest.length), 0, id);
  return rest;
}

export function moveBy(order: readonly string[], id: string, delta: number): string[] {
  const from = order.indexOf(id);
  if (from < 0) return [...order];
  return moveTo(order, id, clamp(from + delta, 0, order.length - 1));
}

/** The cover is the first image, or nothing while the set is empty. */
export const coverOf = (order: readonly string[]): string | null => order[0] ?? null;

/** Appends a candidate to the order (never takes the cover); a duplicate or a full set changes nothing. */
export function addToSet(order: readonly string[], id: string, max: number): string[] {
  if (order.includes(id) || order.length >= max) return [...order];
  return [...order, id];
}

/** Adds a candidate at a position (a drop between two tiles), or moves a selected image there. */
export function insertAt(order: readonly string[], id: string, index: number, max: number): string[] {
  if (order.includes(id)) return moveTo(order, id, index);
  if (order.length >= max) return [...order];
  const next = [...order];
  next.splice(clamp(index, 0, next.length), 0, id);
  return next;
}

/** Takes an image out of the order; when it was the cover, the next one becomes the cover. */
export const removeFromSet = (order: readonly string[], id: string): string[] => order.filter((item) => item !== id);

/** P: the image becomes position 1. A candidate is selected as the cover when there is room. */
export function makeCover(order: readonly string[], id: string, max: number): string[] {
  if (order.includes(id)) return moveTo(order, id, 0);
  if (order.length >= max) return [...order];
  return [id, ...order];
}

export const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** What the server would refuse, named; null when the order is a valid set of `usable` images. */
export function setProblem(order: readonly string[], usable: ReadonlySet<string>, max: number): SetProblem | null {
  if (new Set(order).size !== order.length) return 'DUPLICATE';
  if (order.some((id) => !usable.has(id))) return 'NOT_SELECTABLE';
  if (order.length > max) return 'TOO_MANY';
  return null;
}

export interface SetItem {
  id: string;
  selected: boolean;
  position: number | null;
}

/** The request items: the order as positions 1..n, and every image that was selected and no longer is, as not selected. */
export function toSetItems(order: readonly string[], previouslySelected: readonly string[]): SetItem[] {
  const items: SetItem[] = order.map((id, index) => ({ id, selected: true, position: index + 1 }));
  for (const id of previouslySelected) {
    if (!order.includes(id)) items.push({ id, selected: false, position: null });
  }
  return items;
}

/* ---- lifting with the keyboard: Space lifts, arrows move, Space drops, Esc cancels ---- */

export interface Lift {
  id: string;
  /** Index (0-based) in the order when it was lifted. */
  from: number;
  /** The order at that moment, which Esc brings back. */
  before: string[];
}

export function lift(order: readonly string[], id: string): Lift | null {
  const from = order.indexOf(id);
  return from < 0 ? null : { id, from, before: [...order] };
}

export const liftMove = (order: readonly string[], held: Lift, delta: number): string[] =>
  moveBy(order, held.id, delta);

/** Where the image was and where it ended, as positions (1-based) for people. */
export function drop(order: readonly string[], held: Lift): { order: string[]; from: number; to: number } {
  return { order: [...order], from: held.from + 1, to: order.indexOf(held.id) + 1 };
}

export const cancelLift = (held: Lift): string[] => [...held.before];

/* ---- live-region text (WCAG 2.2, 2.5.7: every drag has a keyboard path, and the screen says what happened) ---- */

export type AnnounceEvent =
  | { kind: 'lifted'; position: number; total: number }
  | { kind: 'moved'; from: number; to: number; total: number }
  | { kind: 'dropped'; from: number; to: number; total: number }
  | { kind: 'cancelled'; position: number; total: number }
  | { kind: 'edge'; edge: 'first' | 'last' }
  | { kind: 'cover'; from: number }
  | { kind: 'added'; position: number; total: number }
  | { kind: 'removed'; total: number }
  | { kind: 'full'; max: number }
  | { kind: 'rejected'; total: number }
  | { kind: 'restored' };

export interface Announcement {
  key: string;
  params: Record<string, string | number>;
}

/** A message key of the `images` namespace and its parameters; the component says it in the person's language. */
export function announce(event: AnnounceEvent): Announcement {
  const { kind, ...params } = event;
  if (event.kind === 'edge') return { key: `images:live.edge.${event.edge}`, params: {} };
  // the plural form of "removed" counts what is left
  if (event.kind === 'removed') return { key: 'images:live.removed', params: { count: event.total } };
  return { key: `images:live.${kind}`, params: params as Record<string, number> };
}
