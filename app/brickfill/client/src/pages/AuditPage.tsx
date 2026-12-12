import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { AuditFilters } from '../components/audit/AuditFilters';
import { AuditStream } from '../components/audit/AuditStream';
import { ExportButton } from '../components/audit/ExportButton';
import { useAuditStream } from '../components/audit/use-audit-stream';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { useMe } from '../components/team/use-team';
import { useTranslation } from '../i18n/react';
import i18n from '../i18n';
import {
  DEFAULT_AUDIT_VIEW,
  activeAuditFilters,
  parseAuditSearch,
  serializeAuditView,
  type AuditView,
} from '../lib/audit';

/**
 * The audit log (ui-spec §4.11): every change in the app as a sentence, newest first, filtered by who did it, a search,
 * dates and event type; each row opens to what changed. Read-only for everyone, exportable by administrators. The view
 * lives in the URL.
 */
export function AuditPage() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = useMemo(() => parseAuditSearch(searchParams), [searchParams]);
  const [refreshToken, setRefreshToken] = useState(() => Date.now());
  const stream = useAuditStream(view, refreshToken);
  const { me } = useMe();
  const canExport = me.status === 'ready' && me.data.capabilities.includes('audit.export');
  const language = i18n.resolvedLanguage ?? i18n.language ?? 'en';

  const go = (next: AuditView) => setSearchParams(new URLSearchParams(serializeAuditView(next)), { replace: false });
  const filtered = activeAuditFilters(view) > 0;

  return (
    <div className="space-y-6" data-testid="page-audit">
      <PageHeader
        actions={
          <RefreshButton
            busy={stream.status === 'loading'}
            label={t('audit:refresh')}
            onClick={() => setRefreshToken(Date.now())}
          />
        }
        description={t('audit:subtitle')}
        title={t('audit:title')}
      />
      <AuditFilters view={view} onChange={go} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p aria-live="polite" className="pt-2 text-sm text-muted-foreground" data-testid="audit-count">
          {stream.status === 'ready' ? t('audit:count', { count: stream.events.length }) : ''}
        </p>
        {canExport ? <ExportButton view={view} /> : null}
      </div>
      <AuditStream
        filtered={filtered}
        language={language}
        stream={stream}
        onClear={() => go({ ...DEFAULT_AUDIT_VIEW, actor: view.actor })}
        onRetry={() => setRefreshToken(Date.now())}
      />
      <footer className="space-y-1 border-t pt-4 text-xs text-muted-foreground" data-testid="audit-footer">
        <p>{t('audit:footer')}</p>
        {me.status === 'ready' && !canExport ? <p>{t('audit:export.adminOnly')}</p> : null}
      </footer>
    </div>
  );
}
