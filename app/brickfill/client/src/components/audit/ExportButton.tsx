import { useState } from 'react';
import { Alert, AlertDescription, Button, Spinner } from '@databricks/appkit-ui/react';
import { AlertCircle, Download, Info } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { ensureOk, errorText } from '../../lib/api-errors';
import { auditExportPath, type AuditView } from '../../lib/audit';
import { formatNumber } from '../../lib/formatters';
import { exportFilename } from './format';

/**
 * Downloads the CSV of the current filters (ADMIN only on the server, which refuses anyone else). The file is read in
 * the page rather than navigated to so a refusal or a failure can be said in words, and so a capped export (the
 * `X-Export-Truncated` header) is told to the person instead of being mistaken for the whole log.
 */
export function ExportButton({ view }: { view: AuditView }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ truncated: boolean; limit: number } | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const response = await ensureOk(
        await fetch(auditExportPath(view, 'csv'), { credentials: 'same-origin' }),
        'errors:AUDIT_EXPORT_FAILED'
      );
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = exportFilename(response.headers.get('Content-Disposition'), 'csv');
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setOutcome({
        truncated: response.headers.get('X-Export-Truncated') === 'true',
        limit: Number(response.headers.get('X-Export-Limit')) || 100_000,
      });
    } catch (caught) {
      setError(errorText(caught, 'errors:AUDIT_EXPORT_FAILED'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <Button
        className="gap-2"
        data-testid="audit-export"
        disabled={busy}
        type="button"
        variant="outline"
        onClick={() => void run()}
      >
        {busy ? <Spinner className="h-4 w-4" /> : <Download aria-hidden className="h-4 w-4" />}
        {busy ? t('audit:export.busy') : t('audit:export.csv')}
      </Button>
      <div aria-live="polite">
        {error ? (
          <Alert data-testid="audit-export-error" variant="destructive">
            <AlertCircle aria-hidden className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {outcome?.truncated ? (
          <Alert data-testid="audit-export-truncated">
            <Info aria-hidden className="h-4 w-4" />
            <AlertDescription>{t('audit:export.truncated', { limit: formatNumber(outcome.limit) })}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </div>
  );
}
