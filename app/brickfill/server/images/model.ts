import type { ImageFacts } from '../blockers';

/**
 * The pure rules of the image set (design 4.10): what a valid selection is, what a reason must look like, and what the
 * blockers read. Nothing here touches the database or the network.
 */

export const REJECT_CODES = [
  'WATERMARK',
  'LOW_RESOLUTION',
  'WRONG_PRODUCT',
  'POOR_BACKGROUND_OR_CROP',
  'DUPLICATE',
  'OTHER',
] as const;
export type RejectCode = (typeof REJECT_CODES)[number];

export const RIGHTS_STATES = ['NOT_CHECKED', 'CLEARED', 'FLAGGED'] as const;
export type RightsState = (typeof RIGHTS_STATES)[number];

export const VARIANTS = ['thumb', 'preview', 'normalized', 'original'] as const;
export type Variant = (typeof VARIANTS)[number];

export const isRejectCode = (value: unknown): value is RejectCode =>
  typeof value === 'string' && (REJECT_CODES as readonly string[]).includes(value);
export const isRightsState = (value: unknown): value is RightsState =>
  typeof value === 'string' && (RIGHTS_STATES as readonly string[]).includes(value);
export const isVariant = (value: unknown): value is Variant =>
  typeof value === 'string' && (VARIANTS as readonly string[]).includes(value);

/** An image of the effective set, as the set rules see it. */
export interface EffectiveImage {
  id: string;
  selected: boolean;
  position: number | null;
  /** Has a normalized rendition: only such an image can be part of the published set. */
  ready: boolean;
  /** Rejected, by the agent or by a person. */
  rejected: boolean;
  rights: RightsState;
}

export interface SetItem {
  id: string;
  selected: boolean;
  position: number | null;
}

export type SetProblem =
  | 'DUPLICATE_ID'
  | 'UNKNOWN_IMAGE'
  | 'COVER_REQUIRED'
  | 'POSITIONS_NOT_CONTIGUOUS'
  | 'UNSELECTED_HAS_POSITION'
  | 'TOO_MANY'
  | 'NOT_SELECTABLE';

export type SetCheck = { ok: true } | { ok: false; problem: SetProblem; id?: string };

/** Applies the listed items to the current set; an image that is not listed keeps what it has. */
export function mergeSet(
  current: readonly EffectiveImage[],
  items: readonly SetItem[]
): { ok: true; next: EffectiveImage[] } | { ok: false; problem: 'DUPLICATE_ID' | 'UNKNOWN_IMAGE'; id: string } {
  const known = new Set(current.map((image) => image.id));
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) return { ok: false, problem: 'DUPLICATE_ID', id: item.id };
    seen.add(item.id);
    if (!known.has(item.id)) return { ok: false, problem: 'UNKNOWN_IMAGE', id: item.id };
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  return {
    ok: true,
    next: current.map((image) => {
      const item = byId.get(image.id);
      return item ? { ...image, selected: item.selected, position: item.position } : { ...image };
    }),
  };
}

/**
 * The invariants of a saved set: only ready, un-rejected images are selected, at most `max`, the selected positions are
 * exactly 1..n (so exactly one cover, at position 1), and an image that is not selected has no position.
 */
export function validateSet(images: readonly EffectiveImage[], rules: { max: number }): SetCheck {
  for (const image of images) {
    if (!image.selected && image.position !== null)
      return { ok: false, problem: 'UNSELECTED_HAS_POSITION', id: image.id };
  }
  const selected = images.filter((image) => image.selected);
  for (const image of selected) {
    if (!image.ready || image.rejected) return { ok: false, problem: 'NOT_SELECTABLE', id: image.id };
  }
  if (selected.length > rules.max) return { ok: false, problem: 'TOO_MANY' };
  if (selected.length === 0) return { ok: true };
  const positions = selected.map((image) => image.position);
  if (!positions.every((position) => Number.isInteger(position) && (position as number) >= 1)) {
    return { ok: false, problem: positions.some((p) => p === 1) ? 'POSITIONS_NOT_CONTIGUOUS' : 'COVER_REQUIRED' };
  }
  const sorted = (positions as number[]).slice().sort((a, b) => a - b);
  if (sorted[0] !== 1) return { ok: false, problem: 'COVER_REQUIRED' };
  if (!sorted.every((position, index) => position === index + 1))
    return { ok: false, problem: 'POSITIONS_NOT_CONTIGUOUS' };
  return { ok: true };
}

/** Renumbers the selected images 1..n in their current order; the others lose their position. */
export function compactPositions<T extends { selected: boolean; position: number | null }>(images: readonly T[]): T[] {
  const order = images
    .map((image, index) => ({ image, index }))
    .filter(({ image }) => image.selected)
    .sort((a, b) => (a.image.position ?? Infinity) - (b.image.position ?? Infinity) || a.index - b.index);
  const renumbered = new Map(order.map(({ index }, rank) => [index, rank + 1]));
  return images.map((image, index) => ({
    ...image,
    position: image.selected ? (renumbered.get(index) ?? null) : null,
  }));
}

const trimmed = (value: unknown): string | null => (typeof value === 'string' ? value.trim() : null);
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const MAX_NOTE = 500;

/** A rejection needs a reason code from the closed list; OTHER needs a note. */
export function parseRejection(
  body: unknown
): { ok: true; reasonCode: RejectCode; note: string | null } | { ok: false } {
  const input = object(body);
  if (!input || !isRejectCode(input.reasonCode)) return { ok: false };
  const note = input.note === undefined || input.note === null ? '' : trimmed(input.note);
  if (note === null || note.length > MAX_NOTE) return { ok: false };
  if (input.reasonCode === 'OTHER' && !note) return { ok: false };
  return { ok: true, reasonCode: input.reasonCode, note: note || null };
}

/** A restore needs a reason of 3 to 500 characters. */
export function parseRestore(body: unknown): { ok: true; reason: string } | { ok: false } {
  const reason = trimmed(object(body)?.reason);
  return reason !== null && reason.length >= 3 && reason.length <= MAX_NOTE ? { ok: true, reason } : { ok: false };
}

/** A rights change takes a state from the closed list and an optional short note. */
export function parseRightsChange(
  body: unknown
): { ok: true; state: RightsState; note: string | null } | { ok: false } {
  const input = object(body);
  if (!input || !isRightsState(input.state)) return { ok: false };
  const note = input.note === undefined || input.note === null ? '' : trimmed(input.note);
  if (note === null || note.length > MAX_NOTE) return { ok: false };
  return { ok: true, state: input.state, note: note || null };
}

/**
 * What the blockers read. `selected` is the publishable selection: a FLAGGED image is never published, and an image
 * without a rendition cannot be. Rights are cleared when every selected image is CLEARED.
 */
export function imageFactsOf(input: {
  images: readonly EffectiveImage[];
  confirmed: boolean;
  processing: boolean;
  minimum: number;
  requireRightsCleared: boolean;
}): ImageFacts {
  const selected = input.images.filter((image) => image.selected);
  return {
    confirmed: input.confirmed,
    processing: input.processing,
    selected: selected.filter((image) => image.ready && !image.rejected && image.rights !== 'FLAGGED').length,
    minimum: input.minimum,
    rightsCleared: selected.every((image) => image.rights === 'CLEARED'),
    requireRightsCleared: input.requireRightsCleared,
  };
}
