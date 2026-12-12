import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { AuditFilters } from '../components/audit/AuditFilters';
import { AuditStream } from '../components/audit/AuditStream';
import { ExportButton } from '../components/audit/ExportButton';
import { useAuditStream } from '../components/audit/use-audit-stream';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { useMe } from '../components/team/use-team';
import { useTranslation } from '../i18n/react';
import i18n from '../i18n';
import { activeAuditFilters, parseAuditSearch, serializeAuditView, type AuditView } from '../lib/audit';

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

  // A change is a patch on the newest view, not on the one this render saw: typing a search and tapping a chip in the
  // same breath (the box commits on blur) is two changes before the URL has re-rendered, and router updates are not queued.
  const pending = useRef(view);
  useEffect(() => {
    pending.current = view;
  }, [view]);
  const go = (patch: Partial<AuditView>) => {
    pending.current = { ...pending.current, ...patch };
    setSearchParams(new URLSearchParams(serializeAuditView(pending.current)));
  };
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
        onClear={() => go({ q: '', from: '', to: '', action: '' })}
        onRetry={() => setRefreshToken(Date.now())}
      />
      <footer className="space-y-1 border-t pt-4 text-xs text-muted-foreground" data-testid="audit-footer">
        <p>{t('audit:footer')}</p>
        {me.status === 'ready' && !canExport ? <p>{t('audit:export.adminOnly')}</p> : null}
      </footer>
    </div>
  );
}
