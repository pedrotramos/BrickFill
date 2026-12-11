import { useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { useTranslation } from '../../i18n/react';
import { useShortcutListener, useShortcuts } from '../../lib/shortcuts';
import { BrandLogo } from '../BrandLogo';
import { CommandPalette } from '../CommandPalette';
import { ShortcutsDialog } from '../ShortcutsDialog';
import { BottomTabs } from './BottomTabs';
import { NAV_ITEMS } from './navigation';
import { useShellStatus } from './shell-status';
import { Sidebar } from './Sidebar';

/** The destination a path belongs to, for the phone top bar's title. */
function currentItem(pathname: string) {
  return (
    NAV_ITEMS.filter((item) => item.to !== '/')
      .sort((a, b) => b.to.length - a.to.length)
      .find((item) => pathname === item.to || pathname.startsWith(`${item.to}/`)) ??
    (pathname === '/' ? NAV_ITEMS[0] : null)
  );
}

/**
 * The app frame (ui-spec §4.1): sidebar with 7 destinations from 768px, a top bar and bottom tabs on phones, the
 * ⌘K palette and the ? dialog, and the one keyboard listener of the app.
 */
export function AppShell() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const status = useShellStatus(location.pathname);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const title = currentItem(location.pathname);

  useShortcutListener();
  useShortcuts('global', {
    palette: () => setPaletteOpen((open) => !open),
    help: () => setHelpOpen(true),
    'go.overview': () => void navigate('/'),
    'go.review': () => void navigate('/review'),
    'go.catalog': () => void navigate('/catalog'),
    'go.runs': () => void navigate('/runs'),
    'go.rules': () => void navigate('/rules'),
    'go.audit': () => void navigate('/audit'),
  });

  return (
    <div className="min-h-screen bg-background text-foreground md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      {/* off screen until focused: the first Tab stop on every page */}
      <a
        className="fixed left-4 top-3 z-50 -translate-y-[200%] rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        href="#main"
      >
        {t('common:nav.skip')}
      </a>
      {/* the column runs the page's full height; only its content sticks to the viewport */}
      <aside className="hidden border-r border-sidebar-border bg-sidebar md:block" data-testid="shell-sidebar">
        <div className="sticky top-0 h-screen overflow-y-auto">
          <Sidebar onSearch={() => setPaletteOpen(true)} onShortcuts={() => setHelpOpen(true)} status={status} />
        </div>
      </aside>
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-sidebar px-4 md:hidden">
        <Link aria-label={t('common:app.home')} className="touch-min flex items-center" to="/">
          <BrandLogo markClassName="h-7 w-7" />
        </Link>
        {title ? (
          <span className="min-w-0 truncate text-sm font-semibold" data-testid="shell-title">
            {t(title.labelKey)}
          </span>
        ) : null}
      </header>
      <main
        className="min-w-0 px-4 pt-6 pb-[calc(var(--sticky-bottom)+1.5rem)] focus:outline-none md:px-8 md:pt-7 md:pb-7"
        id="main"
        tabIndex={-1}
      >
        <Outlet />
      </main>
      <BottomTabs onShortcuts={() => setHelpOpen(true)} status={status} />
      <CommandPalette onOpenChange={setPaletteOpen} onShortcuts={() => setHelpOpen(true)} open={paletteOpen} />
      <ShortcutsDialog onOpenChange={setHelpOpen} open={helpOpen} />
    </div>
  );
}
