import { useEffect, useRef, useSyncExternalStore } from 'react';

/*
 * One registry of keyboard shortcuts (ui-spec §5). The ? dialog is generated from it, so help cannot drift.
 * Rules (WCAG 2.1.4): character-key shortcuts never fire while a field, select or dialog has focus and can be
 * switched off; chords (⌘/Ctrl, Alt) keep working. Letters match by key position (`KeyA`), so a keyboard layout
 * or the interface language never moves them; symbols match by the character typed.
 */

export type ShortcutScope = 'global' | 'lists' | 'workstation' | 'gallery' | 'batch';
export type ShortcutGroupId =
  | 'general'
  | 'navigation'
  | 'lists'
  | 'workstationValues'
  | 'workstationProduct'
  | 'gallery'
  | 'batch';

export interface ShortcutDef {
  id: string;
  /** One combo, or two for a sequence ("g" then "o"). Combo syntax: `Mod+Shift+k`, `Alt+ArrowLeft`, `?`. */
  keys: string[];
  scope: ShortcutScope;
  group: ShortcutGroupId;
  labelKey: string;
}

const def = (id: string, keys: string[], scope: ShortcutScope, group: ShortcutGroupId): ShortcutDef => ({
  id,
  keys,
  scope,
  group,
  labelKey: `shortcuts:action.${id}`,
});

/** Every shortcut of the app. Screens bind handlers by id with `useShortcuts`. */
export const SHORTCUTS: readonly ShortcutDef[] = [
  def('palette', ['Mod+k'], 'global', 'general'),
  def('help', ['?'], 'global', 'general'),
  def('go.overview', ['g', 'o'], 'global', 'navigation'),
  def('go.review', ['g', 'r'], 'global', 'navigation'),
  def('go.catalog', ['g', 'c'], 'global', 'navigation'),
  def('go.runs', ['g', 'u'], 'global', 'navigation'),
  def('go.rules', ['g', 'l'], 'global', 'navigation'),
  def('go.audit', ['g', 'a'], 'global', 'navigation'),
  def('lists.search', ['/'], 'lists', 'lists'),
  def('lists.next', ['j'], 'lists', 'lists'),
  def('lists.previous', ['k'], 'lists', 'lists'),
  def('lists.open', ['Enter'], 'lists', 'lists'),
  def('workstation.next', ['j'], 'workstation', 'workstationValues'),
  def('workstation.previous', ['k'], 'workstation', 'workstationValues'),
  def('workstation.accept', ['a'], 'workstation', 'workstationValues'),
  def('workstation.edit', ['e'], 'workstation', 'workstationValues'),
  def('workstation.clear', ['r'], 'workstation', 'workstationValues'),
  def('workstation.compare', ['c'], 'workstation', 'workstationValues'),
  def('workstation.images', ['i'], 'workstation', 'workstationProduct'),
  def('workstation.content', ['v'], 'workstation', 'workstationProduct'),
  def('workstation.previousProduct', ['['], 'workstation', 'workstationProduct'),
  def('workstation.nextProduct', [']'], 'workstation', 'workstationProduct'),
  def('workstation.approve', ['Mod+Enter'], 'workstation', 'workstationProduct'),
  def('workstation.reject', ['Shift+r'], 'workstation', 'workstationProduct'),
  def('gallery.select', ['Space'], 'gallery', 'gallery'),
  def('gallery.cover', ['p'], 'gallery', 'gallery'),
  def('gallery.earlier', ['Alt+ArrowLeft'], 'gallery', 'gallery'),
  def('gallery.later', ['Alt+ArrowRight'], 'gallery', 'gallery'),
  def('gallery.reject', ['x'], 'gallery', 'gallery'),
  def('gallery.original', ['o'], 'gallery', 'gallery'),
  def('gallery.confirm', ['a'], 'gallery', 'gallery'),
  def('batch.pass', ['a'], 'batch', 'batch'),
  def('batch.defect', ['r'], 'batch', 'batch'),
];

export const GROUP_ORDER: ShortcutGroupId[] = [
  'general',
  'navigation',
  'lists',
  'workstationValues',
  'workstationProduct',
  'gallery',
  'batch',
];

export type Platform = 'mac' | 'other';

export function detectPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'other';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const name = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(name) ? 'mac' : 'other';
}

interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

function parseCombo(combo: string): Combo {
  // "?" and "+" are keys themselves; split on "+" only between named parts
  const parts = combo.length > 1 ? combo.split('+') : [combo];
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  return { key, mod: mods.has('Mod'), shift: mods.has('Shift'), alt: mods.has('Alt') };
}

/** A character-key shortcut (letters, symbols, Shift+letter): WCAG 2.1.4 applies, the switch turns it off. */
export function isSingleKey(shortcut: Pick<ShortcutDef, 'keys'>): boolean {
  return shortcut.keys.every((combo) => {
    const parsed = parseCombo(combo);
    return !parsed.mod && !parsed.alt;
  });
}

const KEY_LABELS: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Space: 'Space',
  Enter: 'Enter',
};

/** The keys of one combo as printed in the dialog and tooltips. */
export function formatCombo(combo: string, platform: Platform): string[] {
  const parsed = parseCombo(combo);
  const printed: string[] = [];
  if (parsed.mod) printed.push(platform === 'mac' ? '⌘' : 'Ctrl');
  if (parsed.alt) printed.push(platform === 'mac' ? '⌥' : 'Alt');
  if (parsed.shift) printed.push(platform === 'mac' ? '⇧' : 'Shift');
  printed.push(KEY_LABELS[parsed.key] ?? (parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key));
  return printed;
}

export interface ShortcutGroupView {
  id: ShortcutGroupId;
  labelKey: string;
  items: { id: string; labelKey: string; keys: string[][] }[];
}

/** The ? dialog's content: every shortcut once, in the registry's groups and order. */
export function shortcutGroups(defs: readonly ShortcutDef[], platform: Platform): ShortcutGroupView[] {
  return GROUP_ORDER.map((id) => ({
    id,
    labelKey: `shortcuts:group.${id}`,
    items: defs
      .filter((shortcut) => shortcut.group === id)
      .map((shortcut) => ({
        id: shortcut.id,
        labelKey: shortcut.labelKey,
        keys: shortcut.keys.map((combo) => formatCombo(combo, platform)),
      })),
  })).filter((group) => group.items.length > 0);
}

/* ---- where typing happens ---- */

export interface TargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image']);
const TEXT_ROLES = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton', 'listbox', 'menu', 'menuitem']);
const DIALOG_SELECTOR = '[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"]';

/** True when a key press belongs to a field, a select, an editable region or an open dialog. */
export function isEditableTarget(target: TargetLike | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((target.type ?? 'text').toLowerCase());
  const role = target.getAttribute?.('role');
  if (role && TEXT_ROLES.has(role)) return true;
  return Boolean(target.closest?.(DIALOG_SELECTOR));
}

/* ---- matching ---- */

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target?: TargetLike | null;
}

const MODIFIER_KEYS = new Set(['Shift', 'Meta', 'Control', 'Alt', 'AltGraph', 'CapsLock', 'OS']);

function comboMatches(combo: string, event: KeyEventLike, platform: Platform): boolean {
  const parsed = parseCombo(combo);
  const modPressed = platform === 'mac' ? event.metaKey : event.ctrlKey;
  const otherPressed = platform === 'mac' ? event.ctrlKey : event.metaKey;
  if (parsed.mod !== modPressed || otherPressed || parsed.alt !== event.altKey) return false;
  if (/^[a-z]$/.test(parsed.key)) {
    if (parsed.shift !== event.shiftKey) return false;
    if (event.code) return event.code === `Key${parsed.key.toUpperCase()}`;
    return event.key.toLowerCase() === parsed.key;
  }
  if (parsed.key === 'Space') return parsed.shift === event.shiftKey && (event.key === ' ' || event.code === 'Space');
  if (parsed.key.length > 1) return parsed.shift === event.shiftKey && event.key === parsed.key;
  // a symbol: the character typed already includes Shift ("?" is Shift+/ on most layouts)
  return event.key === parsed.key;
}

export interface MatchContext {
  scopes: ReadonlySet<ShortcutScope>;
  singleKeysEnabled: boolean;
  /** Milliseconds, for sequences. */
  now: number;
  /** When given, only these shortcut ids are candidates (the ones some screen handles). */
  ids?: ReadonlySet<string>;
}

/** How long the second key of a sequence ("g" then "o") may wait. */
export const SEQUENCE_MILLISECONDS = 1000;

export function createShortcutMatcher(defs: readonly ShortcutDef[], platform: Platform) {
  let pending: { combo: string; at: number } | null = null;
  return {
    handle(event: KeyEventLike, context: MatchContext): ShortcutDef | null {
      if (typeof event.key !== 'string' || !event.key || MODIFIER_KEYS.has(event.key)) return null;
      const typing = isEditableTarget(event.target);
      const candidates = defs.filter(
        (shortcut) =>
          context.scopes.has(shortcut.scope) &&
          (!context.ids || context.ids.has(shortcut.id)) &&
          (!isSingleKey(shortcut) || (context.singleKeysEnabled && !typing))
      );
      const waiting = pending && context.now - pending.at <= SEQUENCE_MILLISECONDS ? pending : null;
      pending = null;
      if (waiting) {
        const second = candidates.find(
          (shortcut) =>
            shortcut.keys.length === 2 &&
            shortcut.keys[0] === waiting.combo &&
            comboMatches(shortcut.keys[1], event, platform)
        );
        if (second) return second;
      }
      const single = candidates.find(
        (shortcut) => shortcut.keys.length === 1 && comboMatches(shortcut.keys[0], event, platform)
      );
      if (single) return single;
      const start = candidates.find(
        (shortcut) => shortcut.keys.length === 2 && comboMatches(shortcut.keys[0], event, platform)
      );
      if (start) pending = { combo: start.keys[0], at: context.now };
      return null;
    },
  };
}

/* ---- the user's switch for character keys ---- */

export interface StorageLike {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
}

export const SINGLE_KEYS_STORAGE_KEY = 'brickfill.shortcuts.singleKeys';

export function loadSingleKeysEnabled(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(SINGLE_KEYS_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveSingleKeysEnabled(storage: StorageLike | null | undefined, enabled: boolean): void {
  try {
    if (enabled) storage?.removeItem(SINGLE_KEYS_STORAGE_KEY);
    else storage?.setItem(SINGLE_KEYS_STORAGE_KEY, 'off');
  } catch {
    // a blocked storage keeps the choice for this page only
  }
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

let singleKeys = loadSingleKeysEnabled(browserStorage());
const preferenceListeners = new Set<() => void>();

export function setSingleKeysEnabled(enabled: boolean) {
  singleKeys = enabled;
  saveSingleKeysEnabled(browserStorage(), enabled);
  for (const listener of preferenceListeners) listener();
}

export function useSingleKeysEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => {
      preferenceListeners.add(listener);
      return () => preferenceListeners.delete(listener);
    },
    () => singleKeys,
    () => true
  );
}

/* ---- binding handlers: screens register, the shell listens once ---- */

type Handlers = Partial<Record<string, () => void>>;
const registrations = new Map<symbol, { scope: ShortcutScope; handlers: { current: Handlers } }>();

/** Binds handlers (by shortcut id) of one scope while the calling component is mounted. */
export function useShortcuts(scope: ShortcutScope, handlers: Handlers) {
  const ref = useRef(handlers);
  useEffect(() => {
    ref.current = handlers;
  });
  useEffect(() => {
    const id = Symbol(scope);
    registrations.set(id, { scope, handlers: ref });
    return () => void registrations.delete(id);
  }, [scope]);
}

/** The one keydown listener of the app; mounted by the shell. */
export function useShortcutListener() {
  useEffect(() => {
    const matcher = createShortcutMatcher(SHORTCUTS, detectPlatform());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const active = [...registrations.values()].reverse();
      const ids = new Set(active.flatMap((entry) => Object.keys(entry.handlers.current)));
      const scopes = new Set(active.map((entry) => entry.scope));
      const match = matcher.handle(
        {
          key: event.key,
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          target: event.target as TargetLike | null,
        },
        { scopes, ids, singleKeysEnabled: singleKeys, now: event.timeStamp || Date.now() }
      );
      if (!match) return;
      const handler = active.find((entry) => entry.scope === match.scope && entry.handlers.current[match.id]);
      const run = handler?.handlers.current[match.id];
      if (!run) return;
      event.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
