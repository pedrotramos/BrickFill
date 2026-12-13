import { useId, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router';
import { Keyboard } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { useAppConfig } from '../../lib/app-config';
import { detectPlatform, formatCombo } from '../../lib/shortcuts';
import { ArchitectureModal } from '../ArchitectureModal';
import { BrandLogo } from '../BrandLogo';
import { LanguageSwitcher } from '../LanguageSwitcher';
import { NAV_ICONS } from './icons';
import { NAV_GROUPS, formatNavCount, type NavItem } from './navigation';
import { ResumeChip } from './ResumeChip';
import type { Resume } from './shell-status';

/** Sidebar rows as in the workspace: compact, the current page on a blue wash with blue text. */
export const itemClass =
  'touch-min flex min-h-8 w-full items-center gap-2.5 py-1 rounded-md px-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const navClass = ({ isActive }: { isActive: boolean }) =>
  `${itemClass} ${
    isActive
      ? 'bg-sidebar-accent font-semibold text-sidebar-accent-foreground'
      : 'text-sidebar-foreground hover:bg-sidebar-accent/60'
  }`;

export interface ShellStatusView {
  reviewCount: number | null;
  liveRuns: number;
  resume: Resume | null;
}

function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div aria-labelledby={id} className="flex flex-col gap-0.5 not-first:pt-5" role="group">
      <p className="px-2.5 pb-1 text-xs font-medium text-muted-foreground" id={id}>
        {label}
      </p>
      {children}
    </div>
  );
}

/** The Review count (a quiet 4px tag, tabular) or the Runs live dot (dot + words, never color alone). */
export function NavMeta({ item, status }: { item: NavItem; status: ShellStatusView }) {
  const { t, i18n } = useTranslation();
  if (item.id === 'review') {
    const shown = formatNavCount(status.reviewCount, i18n.resolvedLanguage ?? 'en');
    if (!shown) return null;
    return (
      <span className="ml-auto" data-testid="nav-review-count">
        <span
          aria-hidden
          className="rounded-[4px] bg-secondary px-1.5 py-0.5 text-xs font-medium tabular-nums text-secondary-foreground"
        >
          {shown}
        </span>
        <span className="sr-only">{t('common:nav.reviewCount', { count: status.reviewCount ?? 0 })}</span>
      </span>
    );
  }
  if (item.id === 'runs' && status.liveRuns > 0) {
    return (
      <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-info" data-testid="nav-runs-live">
        <span aria-hidden className="h-2 w-2 rounded-full bg-info motion-safe:animate-pulse" />
        {t('common:nav.liveRuns', { count: status.liveRuns })}
      </span>
    );
  }
  return null;
}

export function Navigation({ status, onNavigate }: { status: ShellStatusView; onNavigate?: () => void }) {
  const { t } = useTranslation();
  return (
    <nav aria-label={t('common:nav.label')} className="flex flex-col">
      {NAV_GROUPS.map((group) => (
        <NavGroup key={group.id} label={t(group.labelKey)}>
          {group.items.map((item) => {
            const Icon = NAV_ICONS[item.icon];
            return (
              <NavLink
                className={navClass}
                data-testid={`nav-${item.id}`}
                end={item.end}
                key={item.id}
                onClick={onNavigate}
                to={item.to}
              >
                <Icon aria-hidden className="h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate">{t(item.labelKey)}</span>
                <NavMeta item={item} status={status} />
              </NavLink>
            );
          })}
        </NavGroup>
      ))}
    </nav>
  );
}

/** BrickFill logo, plus "for <customer>" (and the customer's logo) when the deployment sets co-branding. */
export function Brand({ onClick }: { onClick?: () => void }) {
  const { t } = useTranslation();
  const { brand } = useAppConfig();
  return (
    <div className="min-w-0 space-y-2">
      <Link
        aria-label={t('common:app.home')}
        className="touch-min flex w-fit items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClick}
        to="/"
      >
        <BrandLogo markClassName="h-7 w-7" />
      </Link>
      {brand.customerName || brand.customerLogoUrl ? (
        <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {brand.customerLogoUrl ? (
            <img alt={brand.customerName ?? ''} className="h-5 max-w-24 object-contain" src={brand.customerLogoUrl} />
          ) : null}
          {brand.customerName ? (
            <span className="truncate">{t('common:app.forCustomer', { name: brand.customerName })}</span>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

export function Credits({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <p className={`text-xs leading-5 text-muted-foreground ${className}`.trim()}>
      {t('common:footer.product')}
      <br />
      {t('common:footer.builtOn')} · {t('common:footer.webData')}
    </p>
  );
}

/** Help lives in the same place on every page (WCAG 3.2.6): shortcuts, "How it works", language. */
export function HelpLinks({ onShortcuts }: { onShortcuts: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <button
        className={`${itemClass} text-sidebar-foreground hover:bg-sidebar-accent/60`}
        data-testid="shell-shortcuts"
        onClick={onShortcuts}
        type="button"
      >
        <Keyboard aria-hidden className="h-4 w-4" />
        {t('common:nav.shortcuts')}
        <kbd className="ml-auto rounded-[4px] border px-1 text-xs text-muted-foreground">?</kbd>
      </button>
      <ArchitectureModal triggerClassName={`${itemClass} text-sidebar-foreground hover:bg-sidebar-accent/60`} />
      <LanguageSwitcher wide />
    </>
  );
}

export function Sidebar({
  status,
  onShortcuts,
  onSearch,
}: {
  status: ShellStatusView;
  onShortcuts: () => void;
  onSearch: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full flex-col gap-6 px-3 py-4">
      <div className="space-y-3 px-1">
        <Brand />
        <button
          className="touch-min flex min-h-8 w-full items-center gap-2 rounded-md border border-sidebar-border bg-background px-2.5 py-1 text-left text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="shell-search"
          onClick={onSearch}
          type="button"
        >
          <span className="min-w-0 flex-1">{t('common:nav.search')}</span>
          <kbd className="rounded-[4px] border px-1 text-xs">{formatCombo('Mod+k', detectPlatform()).join('')}</kbd>
        </button>
      </div>
      <Navigation status={status} />
      <div className="mt-auto space-y-2">
        <ResumeChip resume={status.resume} />
        <HelpLinks onShortcuts={onShortcuts} />
        <Credits className="px-1 pt-3" />
      </div>
    </div>
  );
}
