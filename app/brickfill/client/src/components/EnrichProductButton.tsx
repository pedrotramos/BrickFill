import { useState } from 'react';
import { Button, Spinner } from '@databricks/appkit-ui/react';
import { CheckCircle2, ExternalLink, Sparkles } from 'lucide-react';
import { Link } from 'react-router';
import { useTranslation } from '../i18n/react';
import { useAppConfig } from '../lib/app-config';
import { canEnrich, useMe } from '../lib/capabilities';
import { isOpen, useEnrichmentRequests, type EnrichmentRequest } from '../lib/enrichment';
import { runPath } from '../lib/runs';
import { safeUrl } from '../lib/safe-url';
import { EnrichConfirmDialog } from './EnrichConfirmDialog';

/**
 * The product page's "Enrich" action: opens the confirmation (plan, cost, limits) for this product and follows the run. When it
 * finishes, `onFinished` reloads the page so the new content, evidence and issues show up.
 */
export function EnrichProductButton({
  ean,
  neverEnriched,
  onFinished,
}: {
  ean: string;
  neverEnriched: boolean;
  onFinished: () => void;
}) {
  const { t } = useTranslation();
  const { enrichment } = useAppConfig();
  const me = useMe();
  const allowed = canEnrich(me);
  const [confirming, setConfirming] = useState(false);
  const { requests, started } = useEnrichmentRequests(enrichment.enabled, { ean, onFinished: () => onFinished() });
  // not offered to who can never use it, and not while it is unknown: no disabled ghost
  if (!enrichment.enabled || !allowed) return null;
  const latest = requests[0];
  const running = latest !== undefined && isOpen(latest);

  return (
    <>
      {running ? (
        <EnrichRunning request={latest} />
      ) : (
        <>
          {latest?.state === 'SUCCEEDED' ? (
            <span className="inline-flex items-center gap-1 text-sm text-muted-foreground" role="status">
              <CheckCircle2 aria-hidden className="h-4 w-4" />
              {t('enrichment:status.SUCCEEDED')}
            </span>
          ) : null}
          <Button data-testid="enrich-product-button" size="sm" variant="outline" onClick={() => setConfirming(true)}>
            <Sparkles aria-hidden className="mr-2 h-4 w-4" />
            {neverEnriched ? t('enrichment:action.enrich') : t('enrichment:action.enrichAgain')}
          </Button>
        </>
      )}
      <EnrichConfirmDialog eans={confirming ? [ean] : []} onClose={() => setConfirming(false)} onStarted={started} />
    </>
  );
}

/** The product page while a run is open: its state, an in-app link to the run, and the job link when there is one. */
export function EnrichRunning({ request }: { request: EnrichmentRequest }) {
  const { t } = useTranslation();
  const runHref = safeUrl(request.runUrl);
  const linkClass = 'inline-flex items-center gap-1 text-foreground underline-offset-4 hover:underline';
  return (
    <span aria-live="polite" className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Spinner className="h-4 w-4" />
      {t(`enrichment:status.${request.state}`)}
      <Link className={linkClass} data-testid="enrich-view-run" to={runPath(request.id)}>
        {t('enrichment:status.viewRun')}
      </Link>
      {runHref ? (
        <a className={linkClass} href={runHref} rel="noreferrer" target="_blank">
          {t('enrichment:status.openRun')}
          <ExternalLink aria-hidden className="h-3 w-3" />
        </a>
      ) : null}
    </span>
  );
}
