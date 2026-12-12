import { Alert, AlertDescription, AlertTitle, Spinner } from '@databricks/appkit-ui/react';
import { Link } from 'react-router';
import { AlertCircle, CheckCircle2, ExternalLink } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { isOpen, type EnrichmentRequest } from '../lib/enrichment';
import { safeUrl } from '../lib/safe-url';

/** Above the catalog: what the open requests are doing, and the outcome of the last one that just finished. */
export function EnrichmentBanner({
  requests,
  justFinished,
}: {
  requests: EnrichmentRequest[];
  justFinished: EnrichmentRequest | null;
}) {
  const { t } = useTranslation();
  const open = requests.filter(isOpen);
  const products = new Set(open.flatMap((request) => request.eans)).size;
  const runUrl = safeUrl(open.find((request) => safeUrl(request.runUrl))?.runUrl);

  if (open.length) {
    return (
      <Alert aria-live="polite" role="status">
        <Spinner className="h-4 w-4" />
        <AlertTitle>{t('enrichment:banner.title', { count: products })}</AlertTitle>
        <AlertDescription>
          {t('enrichment:banner.description')}
          <Link
            className="touch-min ml-2 inline-flex items-center underline underline-offset-4"
            data-testid="enrich-banner-runs"
            to="/runs"
          >
            {t('enrichment:banner.followRuns')}
          </Link>
          {runUrl ? (
            <a
              className="ml-2 inline-flex items-center gap-1 underline underline-offset-4"
              href={runUrl}
              rel="noreferrer"
              target="_blank"
            >
              {t('enrichment:status.openRun')}
              <ExternalLink aria-hidden className="h-3 w-3" />
            </a>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (!justFinished) return null;
  const failed = justFinished.state === 'FAILED';
  const cancelled = justFinished.state === 'CANCELLED';
  return (
    <Alert aria-live="polite" role="status" variant={failed ? 'destructive' : 'default'}>
      {failed ? <AlertCircle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
      <AlertDescription>
        {failed
          ? t('enrichment:banner.failed')
          : cancelled
            ? t('enrichment:status.CANCELLED')
            : t('enrichment:banner.finished')}
        {failed && safeUrl(justFinished.runUrl) ? (
          <a
            className="ml-2 inline-flex items-center gap-1 underline underline-offset-4"
            href={safeUrl(justFinished.runUrl) ?? undefined}
            rel="noreferrer"
            target="_blank"
          >
            {t('enrichment:status.openRun')}
            <ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
