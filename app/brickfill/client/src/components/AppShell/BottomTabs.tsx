import { useState } from 'react';
import { NavLink } from 'react-router';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@databricks/appkit-ui/react';
import { Ellipsis } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { NAV_ICONS } from './icons';
import { BOTTOM_TABS, NAV_ITEMS } from './navigation';
import { ResumeChip } from './ResumeChip';
import { Credits, HelpLinks, itemClass, NavMeta, type ShellStatusView } from './Sidebar';

const tabClass = ({ isActive }: { isActive: boolean }) =>
  `flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-md px-1 text-[0.6875rem] leading-[0.875rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
    isActive ? 'font-semibold text-sidebar-accent-foreground' : 'text-muted-foreground'
  }`;

/** Phones (< 768px): four destinations within thumb reach and a "More" sheet with the rest (ui-spec §3.1). */
export function BottomTabs({ status, onShortcuts }: { status: ShellStatusView; onShortcuts: () => void }) {
  const { t } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const tabs = NAV_ITEMS.filter((item) => BOTTOM_TABS.includes(item.id));
  const more = NAV_ITEMS.filter((item) => !BOTTOM_TABS.includes(item.id));
  return (
    <nav
      aria-label={t('common:nav.label')}
      className="fixed inset-x-0 bottom-0 z-30 grid h-[var(--sticky-bottom)] grid-cols-5 items-start border-t bg-sidebar px-1 pt-1 pb-[env(safe-area-inset-bottom,0px)] md:hidden"
      data-testid="shell-bottom-tabs"
    >
      {tabs.map((item) => {
        const Icon = NAV_ICONS[item.icon];
        return (
          <NavLink className={tabClass} data-testid={`tab-${item.id}`} end={item.end} key={item.id} to={item.to}>
            <span className="relative">
              <Icon aria-hidden className="h-5 w-5" />
              {item.id === 'review' && status.reviewCount ? (
                <span aria-hidden className="absolute -top-1 left-3.5 h-2 w-2 rounded-full bg-warning" />
              ) : null}
              {item.id === 'runs' && status.liveRuns > 0 ? (
                <span aria-hidden className="absolute -top-1 left-3.5 h-2 w-2 rounded-full bg-info" />
              ) : null}
            </span>
            <span className="max-w-full text-center [overflow-wrap:anywhere]">{t(item.labelKey)}</span>
            {item.id === 'review' || item.id === 'runs' ? (
              <span className="sr-only">
                <NavMeta item={item} status={status} />
              </span>
            ) : null}
          </NavLink>
        );
      })}
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <button
          aria-expanded={moreOpen}
          className={tabClass({ isActive: false })}
          data-testid="tab-more"
          onClick={() => setMoreOpen(true)}
          type="button"
        >
          <Ellipsis aria-hidden className="h-5 w-5" />
          <span>{t('common:nav.more')}</span>
        </button>
        <SheetContent className="gap-0 bg-sidebar p-0 pb-[env(safe-area-inset-bottom,0px)]" side="bottom">
          <SheetHeader>
            <SheetTitle>{t('common:nav.moreTitle')}</SheetTitle>
            <SheetDescription className="sr-only">{t('common:nav.label')}</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-1 px-3 pb-4">
            {more.map((item) => {
              const Icon = NAV_ICONS[item.icon];
              return (
                <NavLink
                  className={({ isActive }) =>
                    `${itemClass} ${isActive ? 'bg-sidebar-accent font-semibold text-sidebar-accent-foreground' : ''}`
                  }
                  key={item.id}
                  onClick={() => setMoreOpen(false)}
                  to={item.to}
                >
                  <Icon aria-hidden className="h-4 w-4" />
                  {t(item.labelKey)}
                </NavLink>
              );
            })}
            <div className="my-2 border-t" />
            <ResumeChip onNavigate={() => setMoreOpen(false)} resume={status.resume} />
            <HelpLinks
              onShortcuts={() => {
                setMoreOpen(false);
                onShortcuts();
              }}
            />
            <Credits className="px-1 pt-3" />
          </div>
        </SheetContent>
      </Sheet>
    </nav>
  );
}
