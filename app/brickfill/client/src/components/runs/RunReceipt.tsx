import { useState } from 'react';
import { Link } from 'react-router';
import { ChevronDown, ExternalLink } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';
import { formatDuration, receipt, type Run, type RunItem } from '../../lib/runs';
import { safeUrl } from '../../lib/safe-url';

/** The receipt (Uber): what the run was estimated to cost, what it cost, and per product on demand. */
export function RunReceipt({ run, items }: { run: Run; items: RunItem[] | null }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const r = receipt(run);
  const language = i18n.resolvedLanguage ?? 'en';
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 sm:p-5" data-testid="run-receipt">
      <h3 className="text-base font-semibold">{t('runs:receipt.title')}</h3>
      <dl className="grid grid-cols-3 gap-3 text-sm">
        <div>
          <dt className="text-muted-foreground">{t('runs:receipt.estimated')}</dt>
          <dd className="text-lg font-semibold tabular-nums" data-testid="receipt-estimated">
            {formatNumber(r.estimated)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('runs:receipt.actual')}</dt>
          <dd className="text-lg font-semibold tabular-nums" data-testid="receipt-actual">
            {r.actual === null ? '—' : formatNumber(r.actual)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('runs:receipt.difference')}</dt>
          <dd className="text-lg font-semibold tabular-nums" data-testid="receipt-delta">
            {r.delta === null ? '—' : `${r.delta > 0 ? '+' : ''}${formatNumber(r.delta)}`}
          </dd>
        </div>
      </dl>
      <p className="text-sm text-muted-foreground">
        {r.delta === null
          ? t('runs:receipt.pending')
          : r.delta < 0
            ? t('runs:receipt.cheaper', { count: Math.abs(r.delta) })
            : r.delta > 0
              ? t('runs:receipt.dearer', { count: r.delta })
              : t('runs:receipt.same')}
      </p>
      {items && items.length > 0 ? (
        <div>
          <button
            aria-expanded={open}
            className="touch-min inline-flex min-h-8 items-center gap-1 rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            data-testid="run-receipt-toggle"
            type="button"
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronDown aria-hidden className={`h-4 w-4 ${open ? 'rotate-180' : ''}`} />
            {open ? t('runs:receipt.hideProducts') : t('runs:receipt.showProducts')}
          </button>
          {open ? <ReceiptItems items={items} language={language} /> : null}
        </div>
      ) : null}
    </section>
  );
}

export function ReceiptItems({ items, language }: { items: RunItem[]; language: string }) {
  const { t } = useTranslation();
  return (
    <div className="mt-2 overflow-x-auto rounded-md border" data-testid="run-receipt-items">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th className="px-3 py-2 font-medium" scope="col">
              {t('runs:receipt.product')}
            </th>
            <th className="px-3 py-2 font-medium" scope="col">
              {t('runs:receipt.state')}
            </th>
            <th className="px-3 py-2 text-right font-medium" scope="col">
              {t('runs:receipt.estimated')}
            </th>
            <th className="px-3 py-2 text-right font-medium" scope="col">
              {t('runs:receipt.actual')}
            </th>
            <th className="px-3 py-2 font-medium" scope="col">
              {t('runs:receipt.duration')}
            </th>
            <th className="px-3 py-2 font-medium" scope="col">
              {t('runs:receipt.attempt')}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((item) => {
            const job = safeUrl(item.jobRunUrl);
            return (
              <tr data-testid={`receipt-item-${item.ean}`} key={item.ean}>
                <td className="px-3 py-2">
                  <Link
                    className="touch-min inline-flex items-center underline-offset-4 hover:underline"
                    to={`/review/${encodeURIComponent(item.ean)}`}
                  >
                    {item.title?.trim() || item.ean}
                  </Link>
                  {item.stalled ? <p className="text-xs text-warning">{t('runs:item.stalled')}</p> : null}
                  {job ? (
                    <a
                      className="inline-flex items-center gap-1 text-xs underline-offset-4 hover:underline"
                      href={job}
                      rel="noreferrer"
                      target="_blank"
                    >
                      {t('runs:item.openJob')}
                      <ExternalLink aria-hidden className="h-3 w-3" />
                    </a>
                  ) : null}
                </td>
                <td className="px-3 py-2">
                  {t(`runs:item.state.${item.state}`)}
                  {item.errorCode ? (
                    <span className="block text-xs text-muted-foreground">{item.errorCode}</span>
                  ) : null}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(item.creditsEstimated)}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {item.creditsActual === null ? '—' : formatNumber(item.creditsActual)}
                </td>
                <td className="px-3 py-2 tabular-nums">{formatDuration(item.durationMs, language) ?? '—'}</td>
                <td className="px-3 py-2 tabular-nums">{item.attempt}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
