import { Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { Check, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatRuleValue, titlePreview } from '../../lib/rules';

export interface PreviewChange {
  key: string;
  label: string;
  before: unknown;
  after: unknown;
}

/**
 * What the draft does, as it is typed: a sample title built from the draft's order and counted against its maximum, and
 * the list of changes. Sample values are examples, never a real product (the note says so).
 */
export function LivePreview({
  order,
  max,
  changes,
  showTitle,
}: {
  order: readonly string[];
  max: number | null;
  /** The sample title belongs to the Title section; elsewhere only the list of changes shows. */
  showTitle: boolean;
  changes: readonly PreviewChange[];
}) {
  const { t, i18n } = useTranslation();
  const samples = Object.fromEntries(
    order.map((token) => [
      token,
      i18n.exists(`rules:preview.samples.${token}`) ? t(`rules:preview.samples.${token}`) : token,
    ])
  );
  const preview = titlePreview(order, samples, max);
  const share = preview.max ? Math.min(100, Math.round((preview.length / preview.max) * 100)) : 0;
  return (
    <Card data-testid="rules-preview">
      <CardHeader>
        <CardTitle aria-level={2} className="text-base" role="heading">
          {t('rules:preview.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {showTitle ? (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">{t('rules:preview.titleLabel')}</p>
            {preview.text ? (
              <p className="text-base leading-snug font-medium break-words" data-testid="rules-preview-title">
                {preview.text}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">{t('rules:preview.noOrder')}</p>
            )}
            {preview.max ? (
              <div className="space-y-1">
                <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${preview.over ? 'bg-destructive' : 'bg-primary'}`}
                    style={{ width: `${share}%` }}
                  />
                </div>
                <p
                  className="flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground"
                  data-testid="rules-preview-count"
                >
                  {preview.over ? (
                    <TriangleAlert aria-hidden className="h-3.5 w-3.5 text-destructive" />
                  ) : (
                    <Check aria-hidden className="h-3.5 w-3.5 text-success" />
                  )}
                  {t('rules:preview.counter', { length: preview.length, max: preview.max })} ·{' '}
                  {preview.over ? t('rules:preview.over', { count: -(preview.remaining ?? 0) }) : t('rules:preview.ok')}
                </p>
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground">{t('rules:preview.note')}</p>
          </div>
        ) : null}
        <div className={`space-y-2 ${showTitle ? 'border-t pt-3' : ''}`}>
          <p className="text-xs font-medium text-muted-foreground">{t('rules:preview.changes')}</p>
          {changes.length ? (
            <ul className="space-y-2 text-sm" data-testid="rules-preview-changes">
              {changes.map((change) => (
                <li key={change.key}>
                  <span className="block font-medium">{change.label}</span>
                  <span className="block text-xs break-words text-muted-foreground">
                    {t('rules:preview.was')} <span className="line-through">{formatRuleValue(change.before)}</span>
                  </span>
                  <span className="block break-words">
                    {change.after === null ? t('rules:rule.resetDone') : formatRuleValue(change.after)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t('rules:preview.noChanges')}</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
