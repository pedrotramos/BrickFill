import { useTranslation } from '../../i18n/react';
import type { RunItem } from '../../lib/runs';
import { ReceiptItems } from './RunReceipt';

/** The products of a run, always in view (while it runs and after it ends): name or GTIN, state, credits and time. */
export function RunProducts({ items }: { items: RunItem[] }) {
  const { t, i18n } = useTranslation();
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="run-products" className="space-y-3" data-testid="run-products">
      <h2 className="text-base font-semibold" id="run-products">
        {t('runs:detail.products')} <span className="font-normal text-muted-foreground">({items.length})</span>
      </h2>
      <ReceiptItems items={items} language={i18n.resolvedLanguage ?? 'en'} />
    </section>
  );
}
