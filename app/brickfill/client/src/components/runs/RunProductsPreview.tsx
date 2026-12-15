import { useTranslation } from '../../i18n/react';
import { previewOf, type RunItem } from '../../lib/runs';

/** A one-line peek at a run's products on its overview card: a few names, then "+N". Keeps its line while items load. */
export function RunProductsPreview({ items, runId }: { items: RunItem[] | null; runId: string }) {
  const { t } = useTranslation();
  const preview = items && items.length > 0 ? previewOf(items) : null;
  return (
    <p
      className="min-h-5 truncate text-sm text-muted-foreground"
      data-testid={`run-preview-${runId}`}
      title={preview?.names.join(', ')}
    >
      {preview ? <span className="sr-only">{t('runs:preview.label')}: </span> : null}
      {preview ? preview.names.join(' · ') : null}
      {preview && preview.more > 0 ? (
        <span className="ml-1 font-medium tabular-nums">{t('runs:preview.more', { count: preview.more })}</span>
      ) : null}
    </p>
  );
}
