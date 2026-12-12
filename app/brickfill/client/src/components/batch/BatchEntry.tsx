import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { ShieldCheck } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { useCanBatch } from './use-batch-access';

/**
 * The way into guarded batch approval from the review queue. Shown only to a person the server lets in
 * (`review.batch`: a Reviewer while the workspace has the setting on, or an Admin): when the feature is off or the
 * role is missing there is nothing to see, not a button that refuses.
 */
export function BatchEntry() {
  const { t } = useTranslation();
  const can = useCanBatch();
  if (!can) return null;
  return (
    <section
      aria-label={t('batch:entry.title')}
      className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card px-5 py-4"
      data-testid="batch-entry"
    >
      <div className="flex min-w-0 items-start gap-3">
        <ShieldCheck aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-semibold">{t('batch:entry.title')}</p>
          <p className="text-sm text-muted-foreground">{t('batch:entry.description')}</p>
        </div>
      </div>
      <Button asChild className="touch-min" variant="outline">
        <Link data-testid="batch-entry-link" to="/review/batch">
          {t('batch:entry.action')}
        </Link>
      </Button>
    </section>
  );
}
