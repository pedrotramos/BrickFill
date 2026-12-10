import { useState } from 'react';
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner,
} from '@databricks/appkit-ui/react';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { errorText } from '../lib/api-errors';
import { requestEnrichment, type EnrichmentRequest } from '../lib/enrichment';

/**
 * Asks for confirmation, then starts one run of the enrichment job for these products. The run spends model tokens and
 * Firecrawl credits, so it is never started by a single click on the list.
 */
export function EnrichDialog({
  eans,
  onClose,
  onStarted,
}: {
  /** Products to enrich; the dialog is open while the list is not empty. */
  eans: string[];
  onClose: () => void;
  onStarted: (request: EnrichmentRequest) => void;
}) {
  const { t } = useTranslation();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      onStarted(await requestEnrichment(eans));
      onClose();
    } catch (caught) {
      setError(errorText(caught, 'errors:ENRICHMENT_START_FAILED'));
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog
      open={eans.length > 0}
      onOpenChange={(open) => {
        if (!open && !starting) {
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('enrichment:dialog.title', { count: eans.length })}</DialogTitle>
          <DialogDescription>{t('enrichment:dialog.description')}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('enrichment:dialog.cost')}</p>
        <p className="text-sm text-muted-foreground">{t('enrichment:dialog.queue')}</p>
        {error ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button disabled={starting} variant="outline" onClick={onClose}>
            {t('enrichment:dialog.cancel')}
          </Button>
          <Button disabled={starting} onClick={() => void start()}>
            {starting ? <Spinner className="mr-2 h-4 w-4" /> : null}
            {starting ? t('enrichment:dialog.starting') : t('enrichment:dialog.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
