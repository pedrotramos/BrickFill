/*
 * The shell's map (ui-spec §3.1): seven destinations in two groups, the phone tab bar, and the redirects that keep
 * every 0.4.x link alive for the whole 1.x line. Pure data and functions, so vitest covers them without a DOM.
 */

export type NavIcon =
  | 'LayoutDashboard'
  | 'ClipboardCheck'
  | 'PackageSearch'
  | 'Activity'
  | 'Scale'
  | 'Users'
  | 'History';

export interface NavItem {
  id: 'overview' | 'review' | 'catalog' | 'runs' | 'rules' | 'team' | 'audit';
  to: string;
  labelKey: string;
  icon: NavIcon;
  /** Shortcut id of its `g` sequence, when it has one. */
  shortcut?: string;
  /** Active only on the exact path (Overview is "/"). */
  end?: boolean;
}

export interface NavGroup {
  id: 'work' | 'configure';
  labelKey: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'work',
    labelKey: 'common:nav.work',
    items: [
      {
        id: 'overview',
        to: '/',
        labelKey: 'common:nav.overview',
        icon: 'LayoutDashboard',
        shortcut: 'go.overview',
        end: true,
      },
      { id: 'review', to: '/review', labelKey: 'common:nav.review', icon: 'ClipboardCheck', shortcut: 'go.review' },
      { id: 'catalog', to: '/catalog', labelKey: 'common:nav.catalog', icon: 'PackageSearch', shortcut: 'go.catalog' },
      { id: 'runs', to: '/runs', labelKey: 'common:nav.runs', icon: 'Activity', shortcut: 'go.runs' },
    ],
  },
  {
    id: 'configure',
    labelKey: 'common:nav.configure',
    items: [
      { id: 'rules', to: '/rules', labelKey: 'common:nav.rules', icon: 'Scale', shortcut: 'go.rules' },
      { id: 'team', to: '/team', labelKey: 'common:nav.team', icon: 'Users' },
      { id: 'audit', to: '/audit', labelKey: 'common:nav.audit', icon: 'History', shortcut: 'go.audit' },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

/** Phones (< 768px): these four as tabs, the rest in a "More" sheet. */
export const BOTTOM_TABS: NavItem['id'][] = ['overview', 'review', 'catalog', 'runs'];

/** The Rules sections the old Configure screens became. */
export const RULES_SECTIONS = ['settings', 'templates', 'attributes', 'instructions'] as const;
export type RulesSection = (typeof RULES_SECTIONS)[number];

interface LegacyRedirect {
  from: string;
  pattern: RegExp;
  to: (param: string) => { pathname: string; section?: RulesSection };
}

/** Old address → new one; each param stays a single encoded path segment. */
export const LEGACY_REDIRECTS: LegacyRedirect[] = [
  { from: '/catalog/:ean', pattern: /^\/catalog\/([^/]+)\/?$/, to: (ean) => ({ pathname: `/review/${ean}` }) },
  { from: '/settings', pattern: /^\/settings\/?$/, to: () => ({ pathname: '/rules', section: 'settings' }) },
  { from: '/templates', pattern: /^\/templates\/?$/, to: () => ({ pathname: '/rules', section: 'templates' }) },
  {
    from: '/templates/:id',
    pattern: /^\/templates\/([^/]+)\/?$/,
    to: (id) => ({ pathname: `/rules/templates/${id}` }),
  },
  { from: '/attributes', pattern: /^\/attributes\/?$/, to: () => ({ pathname: '/rules', section: 'attributes' }) },
  {
    from: '/instructions',
    pattern: /^\/instructions\/?$/,
    to: () => ({ pathname: '/rules', section: 'instructions' }),
  },
];

/** Re-encodes one path segment so `../` or markup in an old link can never leave its segment. */
function segment(raw: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // a malformed escape: keep the raw text, encoded below
  }
  return encodeURIComponent(decoded);
}

/** Where an old 0.4.x address now lives (query and hash kept), or null when the path is current or unknown. */
export function legacyTarget(pathname: string, search: string, hash: string): string | null {
  for (const redirect of LEGACY_REDIRECTS) {
    const match = redirect.pattern.exec(pathname);
    if (!match) continue;
    const target = redirect.to(match[1] ? segment(match[1]) : '');
    const query = new URLSearchParams(search);
    if (target.section) query.set('section', target.section);
    const queryText = query.toString();
    return `${target.pathname}${queryText ? `?${queryText}` : ''}${hash}`;
  }
  return null;
}

/**
 * A GTIN typed the way people type it (spaces, hyphens, dots; ui-spec §2 Postel): the digits when they are 8 to 14
 * long, else null. The server still validates and normalizes.
 */
export function paletteGtin(query: string): string | null {
  const trimmed = query.trim();
  if (!/^\d[\d\s.-]*\d$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[\s.-]/g, '');
  return digits.length >= 8 && digits.length <= 14 ? digits : null;
}

/** The count on a nav item: locale digits, capped at 999+; null hides it. */
export function formatNavCount(count: number | null | undefined, locale: string): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  if (count > 999) return '999+';
  return new Intl.NumberFormat(locale).format(Math.floor(count));
}
