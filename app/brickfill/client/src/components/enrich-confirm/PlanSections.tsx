import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Checkbox, Label } from '@databricks/appkit-ui/react';
import { Ban, CheckCircle2, ChevronDown, RotateCcw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import {
  budgetLevel,
  dailyAfter,
  planRunCount,
  rulesLine,
  skipGroups,
  type DescribedChange,
  type Plan,
  type PlanItem,
} from '../../lib/enrichment-plan';
import { formatNumber, formatPercent } from '../../lib/formatters';

/*
 * The parts of the confirmation, top to bottom (ui-spec 4.4): what runs, what reopens, what is skipped and why, the
 * cost, the limits, the rules. All figures are the server's; these components only lay them out.
 */

const Card = ({
  children,
  testId,
  tone = 'plain',
}: {
  children: ReactNode;
  testId: string;
  tone?: 'plain' | 'warning';
}) => (
  <section
    className={`rounded-lg border p-4 ${tone === 'warning' ? 'border-warning/40 bg-warning-soft' : 'bg-card'}`}
    data-testid={testId}
  >
    {children}
  </section>
);

const product = (item: { ean: string; title?: string | null }) => item.title?.trim() || item.ean;

/** A list of products behind a disclosure; shown on demand so the dialog stays short (Hick). */
function ProductList({ items, testId }: { items: { ean: string; title?: string | null }[]; testId: string }) {
  return (
    <ul
      className="mt-2 max-h-40 space-y-1 overflow-y-auto rounded-md border bg-background p-2 text-sm"
      data-testid={testId}
    >
      {items.map((item) => (
        <li className="flex items-baseline justify-between gap-3" key={item.ean}>
          <span className="min-w-0 truncate">{product(item)}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.ean}</span>
        </li>
      ))}
    </ul>
  );
}

function Disclosure({
  count,
  items,
  testId,
}: {
  count: number;
  items: { ean: string; title?: string | null }[];
  testId: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div>
      <button
        aria-controls={id}
        aria-expanded={open}
        className="touch-min mt-1 inline-flex min-h-8 items-center gap-1 rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        data-testid={`${testId}-toggle`}
        type="button"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDown aria-hidden className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        {open ? t('enrichment:dialog.hideProducts') : t('enrichment:dialog.showProducts', { count })}
      </button>
      <div id={id}>{open ? <ProductList items={items} testId={testId} /> : null}</div>
    </div>
  );
}

/**
 * What will run (ui-spec 4.4): the products never enriched and, set apart because it has a consequence, the products
 * already reviewed, whose review enriching again reopens. The count in the title is what the button will say.
 */
export function WillRunCard({
  plan,
  reviewed,
  included,
  canExclude,
  busy,
  onInclude,
}: {
  plan: Plan;
  /** The reviewed products of the first plan: still listed after they were left out, so they can be put back. */
  reviewed: PlanItem[];
  included: boolean;
  /** False when they are the only thing to run: leaving them out would leave nothing, which is Cancel. */
  canExclude: boolean;
  busy: boolean;
  onInclude: (include: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <Card testId="enrich-will-run">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <CheckCircle2 aria-hidden className="h-4 w-4 text-success" />
        <span data-testid="enrich-will-run-count">{t('enrichment:dialog.willRun', { count: planRunCount(plan) })}</span>
      </h3>
      {plan.willRun.length > 0 ? (
        <div className="mt-1" data-testid="enrich-never-enriched">
          <p className="text-sm text-muted-foreground">
            {t('enrichment:dialog.neverEnriched', { count: plan.willRun.length })}
          </p>
          {plan.willRun.length > 1 ? (
            <Disclosure count={plan.willRun.length} items={plan.willRun} testId="enrich-will-run-list" />
          ) : null}
        </div>
      ) : null}
      {reviewed.length > 0 ? (
        <div className="mt-3 rounded-md bg-warning-soft p-3" data-testid="enrich-reopens">
          <p className="flex items-center gap-2 text-sm font-semibold">
            <RotateCcw aria-hidden className="h-4 w-4 text-warning" />
            {t('enrichment:dialog.reopens', { count: reviewed.length })}
          </p>
          <p className="mt-1 text-sm">{t('enrichment:dialog.reopensWarning', { count: reviewed.length })}</p>
          <Disclosure count={reviewed.length} items={reviewed} testId="enrich-reopens-list" />
          {canExclude || !included ? (
            <div className="mt-2 flex items-center gap-2.5">
              <Checkbox
                checked={included}
                className="touch-target [@media(pointer:coarse)]:size-[22px]"
                data-testid="enrich-reopens-include"
                disabled={busy}
                id={id}
                onCheckedChange={(checked) => onInclude(checked === true)}
              />
              <Label className="font-normal" htmlFor={id}>
                {t('enrichment:dialog.reopensInclude')}
              </Label>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

export function SkippedCard({ plan }: { plan: Plan }) {
  const { t } = useTranslation();
  const groups = skipGroups(plan);
  if (groups.length === 0) return null;
  const known = new Set([
    'ALREADY_OPEN',
    'NOT_FOUND',
    'INACTIVE',
    'HAS_IMAGES',
    'NO_PERMISSION',
    'USER_LIMIT',
    'BUDGET',
  ]);
  return (
    <Card testId="enrich-skipped">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Ban aria-hidden className="h-4 w-4 text-muted-foreground" />
        {t('enrichment:dialog.skipped', { count: plan.skipped.length })}
      </h3>
      <ul className="mt-2 space-y-2 text-sm">
        {groups.map((group) => (
          <li data-reason={group.reason} data-testid={`enrich-skip-${group.reason}`} key={group.reason}>
            <span>
              {t(`enrichment:skip.${known.has(group.reason) ? group.reason : 'UNKNOWN'}`, {
                count: group.items.length,
              })}
            </span>
            <Disclosure count={group.items.length} items={group.items} testId={`enrich-skip-list-${group.reason}`} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** A slim bar: what was used, and what this run adds. Decorative: the figures beside it say the same in words. */
function UsageBar({ used, add, total }: { used: number; add: number; total: number }) {
  const pct = (value: number) => `${Math.min(100, Math.max(0, total > 0 ? (value / total) * 100 : 100))}%`;
  const usedWidth = pct(used);
  const addWidth = pct(Math.min(add, Math.max(0, total - used)));
  return (
    <div aria-hidden className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-secondary">
      <div className="h-full bg-muted-foreground/60" style={{ width: usedWidth }} />
      <div className="h-full bg-primary" style={{ width: addWidth }} />
    </div>
  );
}

function Row({ label, children, testId }: { label: string; children: ReactNode; testId: string }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[9.5rem_1fr] sm:gap-4" data-testid={testId}>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

export function CostCard({ plan }: { plan: Plan }) {
  const { t } = useTranslation();
  const { estimate: e } = plan;
  const daily = dailyAfter(plan);
  const level = budgetLevel(plan);
  const { workspaceUsed: used, workspaceBudget: budget } = plan.limits;
  const share = budget && budget > 0 ? (used / budget) * 100 : 0;
  return (
    <Card testId="enrich-cost">
      <h3 className="text-sm font-semibold">{t('enrichment:dialog.cost')}</h3>
      <dl className="mt-3 space-y-3">
        <Row label={t('enrichment:dialog.credits')} testId="enrich-credits">
          <p className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-lg font-semibold tabular-nums" data-testid="enrich-credits-range">
              {t('enrichment:dialog.creditsRange', {
                min: formatNumber(e.creditsMin),
                max: formatNumber(e.creditsMax),
              })}
            </span>
            <span className="text-muted-foreground tabular-nums" data-testid="enrich-credits-median">
              {t('enrichment:dialog.creditsMedian', { median: formatNumber(e.creditsMedian) })}
            </span>
          </p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {t('enrichment:dialog.perProduct', {
              median: formatNumber(e.perProduct.median),
              min: formatNumber(e.perProduct.min),
              max: formatNumber(e.perProduct.max),
            })}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="enrich-basis">
            {e.basis === 'HISTORY'
              ? t('enrichment:dialog.basisHistory', { count: e.sampleSize })
              : t('enrichment:dialog.basisDefault')}
          </p>
        </Row>
        <Row label={t('enrichment:dialog.time')} testId="enrich-time">
          <span className="tabular-nums">{t('enrichment:dialog.minutes', { count: e.minutes })}</span>
        </Row>
        <Row label={t('enrichment:dialog.daily')} testId="enrich-daily">
          {daily.limit === null ? (
            <span className="tabular-nums">
              {t('enrichment:dialog.dailyNone', { used: formatNumber(daily.used), after: formatNumber(daily.after) })}
            </span>
          ) : (
            <>
              <span className="tabular-nums">
                {t('enrichment:dialog.dailyValue', {
                  used: formatNumber(daily.used),
                  limit: formatNumber(daily.limit),
                  after: formatNumber(daily.after),
                })}
              </span>
              <UsageBar add={daily.after - daily.used} total={daily.limit} used={daily.used} />
            </>
          )}
        </Row>
        <Row label={t('enrichment:dialog.budget')} testId="enrich-budget">
          {budget === null ? (
            <span className="tabular-nums">{t('enrichment:dialog.budgetNone', { used: formatNumber(used) })}</span>
          ) : (
            <>
              <span className="tabular-nums">
                {t('enrichment:dialog.budgetValue', {
                  used: formatNumber(used),
                  budget: formatNumber(budget),
                  percent: formatPercent(share),
                })}
              </span>
              <UsageBar add={e.creditsMedian} total={budget} used={used} />
            </>
          )}
        </Row>
      </dl>
      {level === 'warning' || level === 'full' ? (
        <p
          className="mt-3 flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning"
          data-testid="enrich-budget-note"
          role="status"
        >
          <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          {level === 'full'
            ? t('enrichment:dialog.budgetFull')
            : t('enrichment:dialog.budgetWarning', { percent: formatPercent(share) })}
        </p>
      ) : null}
    </Card>
  );
}

export function ImagesChoice({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="flex items-start gap-2.5" data-testid="enrich-images">
      <Checkbox
        checked={checked}
        className="touch-target mt-0.5 [@media(pointer:coarse)]:size-[22px]"
        data-testid="enrich-images-checkbox"
        id={id}
        onCheckedChange={(value) => onChange(value === true)}
      />
      <div className="space-y-0.5">
        <Label className="font-normal" htmlFor={id}>
          {t('enrichment:dialog.images')}
        </Label>
        <p className="text-xs text-muted-foreground">{t('enrichment:dialog.imagesHint')}</p>
      </div>
    </div>
  );
}

export function RulesApplied({ plan, onNavigate }: { plan: Plan; onNavigate: () => void }) {
  const { t } = useTranslation();
  const rules = rulesLine(plan);
  const parts: string[] = [];
  if (rules.templateId && rules.templateRevision !== null) {
    parts.push(t('enrichment:dialog.rulesTemplate', { template: rules.templateId, revision: rules.templateRevision }));
  } else if (rules.templates > 0) {
    parts.push(t('enrichment:dialog.rulesTemplates', { count: rules.templates }));
  }
  if (rules.instructions !== null)
    parts.push(t('enrichment:dialog.rulesInstructions', { version: rules.instructions }));
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground" data-testid="enrich-rules">
      <ShieldCheck aria-hidden className="h-4 w-4 shrink-0" />
      <span>
        <span className="font-medium text-foreground">{t('enrichment:dialog.rules')}: </span>
        {parts.length > 0 ? parts.join(' · ') : t('enrichment:dialog.rulesDefault')}
      </span>
      <Link
        className="touch-min inline-flex items-center text-primary underline-offset-4 hover:underline"
        data-testid="enrich-see-rules"
        to="/rules"
        onClick={onNavigate}
      >
        {t('enrichment:dialog.seeRules')}
      </Link>
    </p>
  );
}

/** What changed when the plan was refreshed after a 409: the products that moved, in words. */
export function StaleNotice({ changes }: { changes: DescribedChange[] }) {
  const { t } = useTranslation();
  const label = (bucket: string) => {
    const key = `enrichment:dialog.bucket.${bucket}`;
    return t(key);
  };
  return (
    <div
      className="rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm"
      data-testid="enrich-stale"
      role="status"
    >
      <p className="flex items-center gap-2 font-semibold text-warning">
        <TriangleAlert aria-hidden className="h-4 w-4" />
        {t('enrichment:dialog.stale.title')}
      </p>
      <p className="mt-1">{t('enrichment:dialog.stale.body')}</p>
      {changes.length > 0 ? (
        <ul className="mt-2 list-disc space-y-0.5 pl-5" data-testid="enrich-stale-changes">
          {changes.map((change) => (
            <li key={change.ean}>
              {t('enrichment:dialog.stale.change', {
                title: change.title?.trim() || change.ean,
                state: label(change.to),
              })}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-muted-foreground">{t('enrichment:dialog.stale.generic')}</p>
      )}
    </div>
  );
}

export type { PlanItem };
