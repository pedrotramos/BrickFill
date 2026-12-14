import { describe, expect, it } from 'vitest';
import { resources } from '../i18n/resources';
import type { MessageTree } from '../i18n/translator';
import {
  SHORTCUTS,
  createShortcutMatcher,
  formatCombo,
  isEditableTarget,
  isSingleKey,
  loadSingleKeysEnabled,
  saveSingleKeysEnabled,
  shortcutGroups,
  type KeyEventLike,
} from './shortcuts';

const key = (k: string, extra: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key: k,
  code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  target: { tagName: 'BODY' },
  ...extra,
});

const ids = (defs: readonly { id: string }[]) => defs.map((def) => def.id);

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, value: string) => void data.set(name, value),
    removeItem: (name: string) => void data.delete(name),
    data,
  };
}

describe('the shortcut registry', () => {
  it('pairs J with previous and K with next, in the lists and in the workstation (the owner asked for it: do not flip back)', () => {
    const keysOf = (id: string) => SHORTCUTS.find((def) => def.id === id)?.keys;
    expect(keysOf('workstation.previous')).toEqual(['j']);
    expect(keysOf('workstation.next')).toEqual(['k']);
    expect(keysOf('lists.previous')).toEqual(['j']);
    expect(keysOf('lists.next')).toEqual(['k']);
  });

  it('declares the global keys of ui-spec §5', () => {
    const global = SHORTCUTS.filter((def) => def.scope === 'global');
    expect(ids(global)).toEqual(
      expect.arrayContaining([
        'palette',
        'help',
        'go.overview',
        'go.review',
        'go.catalog',
        'go.runs',
        'go.rules',
        'go.audit',
      ])
    );
    expect(SHORTCUTS.find((def) => def.id === 'palette')?.keys).toEqual(['Mod+k']);
    expect(SHORTCUTS.find((def) => def.id === 'go.runs')?.keys).toEqual(['g', 'u']);
  });

  it('has unique ids and no two shortcuts with the same keys in the same scope', () => {
    expect(new Set(ids(SHORTCUTS)).size).toBe(SHORTCUTS.length);
    const combos = SHORTCUTS.map((def) => `${def.scope}|${def.keys.join(' ')}`);
    expect(new Set(combos).size).toBe(combos.length);
  });

  it('has a label in every language for every shortcut', () => {
    for (const language of ['en', 'pt-BR', 'es'] as const) {
      const tree = resources[language].shortcuts;
      for (const def of SHORTCUTS) {
        const [, dotted] = def.labelKey.split(':');
        const label = dotted.split('.').reduce<unknown>((node, part) => (node as MessageTree)?.[part], tree);
        expect(typeof label, `${language} ${def.labelKey}`).toBe('string');
      }
    }
  });

  it('tells a character-key shortcut from a chord', () => {
    expect(isSingleKey({ keys: ['a'] })).toBe(true);
    expect(isSingleKey({ keys: ['Shift+r'] })).toBe(true);
    expect(isSingleKey({ keys: ['g', 'o'] })).toBe(true);
    expect(isSingleKey({ keys: ['?'] })).toBe(true);
    expect(isSingleKey({ keys: ['Mod+k'] })).toBe(false);
    expect(isSingleKey({ keys: ['Mod+Enter'] })).toBe(false);
    expect(isSingleKey({ keys: ['Alt+ArrowLeft'] })).toBe(false);
  });

  it('needs a chord for every consequential action', () => {
    for (const id of ['workstation.approve']) {
      expect(isSingleKey(SHORTCUTS.find((def) => def.id === id)!)).toBe(false);
    }
  });
});

describe('the ? dialog is generated from the registry', () => {
  it('lists every registered shortcut exactly once, grouped', () => {
    const groups = shortcutGroups(SHORTCUTS, 'mac');
    const listed = groups.flatMap((group) => group.items.map((item) => item.id));
    expect(listed.sort()).toEqual(ids(SHORTCUTS).sort());
  });

  it('keeps each group within seven shortcuts (Miller)', () => {
    for (const group of shortcutGroups(SHORTCUTS, 'mac')) {
      expect(group.items.length, group.id).toBeLessThanOrEqual(7);
      expect(group.items.length).toBeGreaterThan(0);
    }
  });

  it('prints keys for the platform', () => {
    expect(formatCombo('Mod+k', 'mac')).toEqual(['⌘', 'K']);
    expect(formatCombo('Mod+k', 'other')).toEqual(['Ctrl', 'K']);
    expect(formatCombo('Mod+Enter', 'other')).toEqual(['Ctrl', 'Enter']);
    expect(formatCombo('Shift+r', 'mac')).toEqual(['⇧', 'R']);
    expect(formatCombo('Alt+ArrowLeft', 'mac')).toEqual(['⌥', '←']);
    expect(formatCombo('?', 'mac')).toEqual(['?']);
  });
});

describe('isEditableTarget', () => {
  it('treats text fields, selects, contenteditable and dialogs as typing places', () => {
    expect(isEditableTarget({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', getAttribute: (name) => (name === 'role' ? 'combobox' : null) })).toBe(
      true
    );
    expect(
      isEditableTarget({ tagName: 'BUTTON', closest: (selector) => (selector.includes('dialog') ? {} : null) })
    ).toBe(true);
  });

  it('leaves buttons, checkboxes, the page body and missing targets to the shortcuts', () => {
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableTarget({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isEditableTarget({ tagName: 'BODY' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
  });
});

describe('createShortcutMatcher', () => {
  const context = (over: Partial<Parameters<ReturnType<typeof createShortcutMatcher>['handle']>[1]> = {}) => ({
    scopes: new Set(['global', 'workstation'] as const),
    singleKeysEnabled: true,
    now: 0,
    ...over,
  });

  it('fires a chord and a single key', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key('k', { metaKey: true }), context())?.id).toBe('palette');
    expect(matcher.handle(key('a'), context())?.id).toBe('workstation.accept');
  });

  it('uses Ctrl for Mod outside the Mac and does not take ⌘ there', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'other');
    expect(matcher.handle(key('k', { ctrlKey: true }), context())?.id).toBe('palette');
    expect(matcher.handle(key('k', { metaKey: true }), context())).toBeNull();
  });

  it('never fires a single key while a field has focus', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    const field = { tagName: 'INPUT', type: 'text' };
    expect(matcher.handle(key('a', { target: field }), context())).toBeNull();
    expect(matcher.handle(key('?', { shiftKey: true, target: field }), context())).toBeNull();
    expect(matcher.handle(key('g', { target: field }), context())).toBeNull();
    expect(matcher.handle(key('o', { target: field }), context({ now: 100 }))).toBeNull();
  });

  it('still opens the palette from a field (a chord is not a character key)', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(
      matcher.handle(key('k', { metaKey: true, target: { tagName: 'INPUT', type: 'search' } }), context())?.id
    ).toBe('palette');
  });

  it('turns every single key off when the user switches them off, and keeps chords', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    const off = context({ singleKeysEnabled: false });
    expect(matcher.handle(key('a'), off)).toBeNull();
    expect(matcher.handle(key('?', { shiftKey: true }), off)).toBeNull();
    expect(matcher.handle(key('g'), off)).toBeNull();
    expect(matcher.handle(key('o'), { ...off, now: 100 })).toBeNull();
    expect(matcher.handle(key('k', { metaKey: true }), off)?.id).toBe('palette');
  });

  it('only fires shortcuts of the active scopes', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key('a'), context({ scopes: new Set(['global']) }))).toBeNull();
  });

  it('runs a g-sequence within a second and forgets it after', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key('g'), context({ now: 0 }))).toBeNull();
    expect(matcher.handle(key('r'), context({ now: 400 }))?.id).toBe('go.review');
    expect(matcher.handle(key('g'), context({ now: 1000 }))).toBeNull();
    // too late: "r" is read alone (the workstation clear-value key), not as "g r"
    expect(matcher.handle(key('r'), context({ now: 2500 }))?.id).toBe('workstation.clear');
  });

  it('matches letters by position so the layout language does not move them', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    // a layout that prints another character on the A key still presses KeyA
    expect(matcher.handle(key('q', { code: 'KeyA' }), context())?.id).toBe('workstation.accept');
  });

  it('separates Shift+R (reject product) from R (clear value)', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key('R', { shiftKey: true, code: 'KeyR' }), context())?.id).toBe('workstation.reject');
    expect(matcher.handle(key('r'), context())?.id).toBe('workstation.clear');
  });

  it('ignores keys with modifiers the shortcut did not ask for', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key('a', { metaKey: true }), context())).toBeNull();
    expect(matcher.handle(key('a', { altKey: true }), context())).toBeNull();
  });

  it('ignores malformed events', () => {
    const matcher = createShortcutMatcher(SHORTCUTS, 'mac');
    expect(matcher.handle(key(''), context())).toBeNull();
    expect(matcher.handle({ ...key('a'), key: undefined as unknown as string }, context())).toBeNull();
  });
});

describe('single-key preference', () => {
  it('defaults to on and survives a round trip', () => {
    const storage = memoryStorage();
    expect(loadSingleKeysEnabled(storage)).toBe(true);
    saveSingleKeysEnabled(storage, false);
    expect(loadSingleKeysEnabled(storage)).toBe(false);
    saveSingleKeysEnabled(storage, true);
    expect(loadSingleKeysEnabled(storage)).toBe(true);
  });

  it('reads garbage as on and survives a storage that throws', () => {
    expect(loadSingleKeysEnabled(memoryStorage({ 'brickfill.shortcuts.singleKeys': '{nope' }))).toBe(true);
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    expect(loadSingleKeysEnabled(broken)).toBe(true);
    expect(() => saveSingleKeysEnabled(broken, false)).not.toThrow();
    expect(loadSingleKeysEnabled(null)).toBe(true);
  });
});
