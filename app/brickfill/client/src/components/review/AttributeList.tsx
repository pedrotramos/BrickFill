import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle, Input, Skeleton } from '@databricks/appkit-ui/react';
import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleX,
  PencilLine,
  Search,
  ShieldCheck,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatPercent } from '../../lib/formatters';
import { toCheckReasons, type AttributeGroups, type ReviewRow, type ToCheckReason } from './attribute-groups';

export type CollapsibleGroup = 'checked' | 'verified';

const REASON_ICON: Record<ToCheckReason, LucideIcon> = {
  NO_REFERENCE: TriangleAlert,
  REQUIRED_EMPTY: CircleX,
  CLEARED: CircleX,
  CHECK_FAILED: TriangleAlert,
  LOW_CONFIDENCE: TriangleAlert,
  UNVERIFIED: TriangleAlert,
};

/** One value: its label (regular), its value (bold), and the one reason it is on the list. */
function AttributeRow({
  row,
  selected,
  onSelect,
}: {
  row: ReviewRow;
  selected: boolean;
  onSelect: (code: string) => void;
}) {
  const { t } = useTranslation();
  const reasons = toCheckReasons(row);
  const reason = reasons[0] ?? null;
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  let Icon: LucideIcon = Check;
  let iconTone = 'text-muted-foreground';
  if (reason) {
    Icon = REASON_ICON[reason];
    iconTone = reason === 'REQUIRED_EMPTY' || reason === 'CLEARED' ? 'text-destructive' : 'text-warning';
  } else if (row.checkState === 'EDITED') {
    Icon = PencilLine;
    iconTone = 'text-info';
  } else if (row.checkState === 'ACCEPTED') {
    Icon = CircleCheck;
    iconTone = 'text-success';
  }
  const value = row.value?.trim();
  return (
    <li>
      <button
        ref={ref}
        aria-current={selected ? 'true' : undefined}
        className={`touch-min group relative grid w-full grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 border-l-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
          selected ? 'border-l-primary bg-muted/70' : 'border-l-transparent'
        }`}
        data-state={row.checkState}
        data-testid={`attribute-row-${row.code}`}
        type="button"
        onClick={() => onSelect(row.code)}
      >
        <Icon aria-hidden className={`mt-1 h-4 w-4 ${iconTone}`} />
        <span className="min-w-0">
          <span className="block text-xs text-muted-foreground">{row.name}</span>
          <span
            className={`block text-sm break-words ${value ? 'font-semibold' : 'text-muted-foreground'}`}
            data-testid={`attribute-value-${row.code}`}
          >
            {value || t('review:attributes.noValue')}
          </span>
          {reason ? (
            <span className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              <span data-testid={`attribute-reason-${row.code}`}>{t(`review:reason.${reason}`)}</span>
              {reasons.length > 1 ? (
                <span aria-hidden>· {t('review:reason.more', { count: reasons.length - 1 })}</span>
              ) : null}
            </span>
          ) : null}
        </span>
        <span className="flex flex-col items-end gap-1 pt-0.5 text-xs text-muted-foreground">
          {row.criticality === 'CRITICAL' ? (
            <span className="inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-medium text-foreground">
              <ShieldCheck aria-hidden className="h-3 w-3" />
              {t('review:attributes.critical')}
            </span>
          ) : null}
          {value && row.confidence !== null && row.checkState !== 'EDITED' ? (
            <span className="tabular-nums" title={t('review:attributes.confidence')}>
              {formatPercent(row.confidence * 100)}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function GroupHeading({ children, count, id }: { children: ReactNode; count: number; id: string }) {
  return (
    <h2 className="px-3 pt-4 pb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase" id={id}>
      {children} <span className="tabular-nums">· {count}</span>
    </h2>
  );
}

function CollapsibleHeading({
  id,
  label,
  count,
  open,
  onToggle,
}: {
  id: CollapsibleGroup;
  label: string;
  count: number;
  open: boolean;
  onToggle: (group: CollapsibleGroup) => void;
}) {
  return (
    <h2 className="mt-2 border-t">
      <button
        aria-controls={`attribute-group-${id}`}
        aria-expanded={open}
        className="touch-min flex w-full items-center gap-1.5 px-3 py-2.5 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`group-toggle-${id}`}
        type="button"
        onClick={() => onToggle(id)}
      >
        <ChevronRight
          aria-hidden
          className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
        />
        {label} <span className="tabular-nums">· {count}</span>
      </button>
    </h2>
  );
}

/**
 * The attributes of the product, grouped by the work they need (ui-spec §4.5.2): "To check" first, what a person
 * already checked, and "Verified by rule" collapsed. Rows are buttons; Arrow keys move through them (J and K do the same
 * from anywhere on the page).
 */
export function AttributeList({
  groups,
  order,
  selected,
  onSelect,
  search,
  onSearch,
  expanded,
  onToggle,
  loading,
  hasAttributes,
  footer,
}: {
  groups: AttributeGroups;
  /** The codes on screen, in order (for the arrow keys). */
  order: readonly string[];
  selected: string | null;
  onSelect: (code: string) => void;
  search: string;
  onSearch: (value: string) => void;
  expanded: Record<CollapsibleGroup, boolean>;
  onToggle: (group: CollapsibleGroup) => void;
  loading: boolean;
  hasAttributes: boolean;
  /** Editorial texts and other content below the groups. */
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if ((event.target as HTMLElement).tagName === 'INPUT') return;
    const current = (event.target as HTMLElement).closest('[data-testid^="attribute-row-"]');
    const code = current?.getAttribute('data-testid')?.replace('attribute-row-', '') ?? selected;
    const index = code ? order.indexOf(code) : -1;
    const next = order[Math.min(order.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    window.requestAnimationFrame(() =>
      listRef.current?.querySelector<HTMLElement>(`[data-testid="attribute-row-${CSS.escape(next)}"]`)?.focus()
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="attribute-list">
      <div className="border-b p-3">
        <div className="relative">
          <Search aria-hidden className="absolute top-2.5 left-3 h-4 w-4 text-muted-foreground" />
          <Input
            aria-label={t('review:attributes.search')}
            className="pl-9"
            data-testid="attribute-search"
            placeholder={t('review:attributes.search')}
            type="search"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
          />
        </div>
      </div>
      {/* the keys are handled on the container: each row is a real button, so Tab and Enter work as everywhere */}
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto pb-4" onKeyDown={onKeyDown}>
        {loading && !hasAttributes ? (
          <div className="space-y-3 p-4" role="status">
            <span className="sr-only">{t('review:loading')}</span>
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : !hasAttributes ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t('review:attributes.empty.title')}</EmptyTitle>
              <EmptyDescription>{t('review:attributes.empty.description')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <section aria-labelledby="attribute-group-toCheck-title" data-testid="group-toCheck">
              <GroupHeading count={groups.counts.toCheck} id="attribute-group-toCheck-title">
                {t('review:attributes.toCheck')}
              </GroupHeading>
              {groups.toCheck.length ? (
                <ul>
                  {groups.toCheck.map((row) => (
                    <AttributeRow key={row.code} row={row} selected={row.code === selected} onSelect={onSelect} />
                  ))}
                </ul>
              ) : (
                <p
                  className="mx-3 flex items-center gap-2 rounded-md bg-success-soft px-3 py-2.5 text-sm text-success"
                  data-testid="to-check-clear"
                >
                  <CircleCheck aria-hidden className="h-4 w-4 shrink-0" />
                  {search ? t('review:attributes.noMatches') : t('review:attributes.allChecked')}
                </p>
              )}
            </section>
            {groups.counts.checked ? (
              <section>
                <CollapsibleHeading
                  count={groups.counts.checked}
                  id="checked"
                  label={t('review:attributes.checked')}
                  open={expanded.checked}
                  onToggle={onToggle}
                />
                {expanded.checked ? (
                  <ul id="attribute-group-checked">
                    {groups.checked.map((row) => (
                      <AttributeRow key={row.code} row={row} selected={row.code === selected} onSelect={onSelect} />
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
            {groups.counts.verified ? (
              <section>
                <CollapsibleHeading
                  count={groups.counts.verified}
                  id="verified"
                  label={t('review:attributes.verified')}
                  open={expanded.verified}
                  onToggle={onToggle}
                />
                {expanded.verified ? (
                  <ul id="attribute-group-verified">
                    {groups.verified.map((row) => (
                      <AttributeRow key={row.code} row={row} selected={row.code === selected} onSelect={onSelect} />
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </>
        )}
        {footer}
      </div>
    </div>
  );
}
