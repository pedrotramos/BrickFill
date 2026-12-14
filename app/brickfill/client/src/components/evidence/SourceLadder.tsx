import { ExternalLink } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { type LadderStep, hostname } from '../../lib/evidence';
import { ToneBadge } from '../StatusBadge';
import { TierBadge } from './EvidenceTags';
import type { EvidenceReference } from './types';

/**
 * The sources of a value as a ladder, in plain words: which one shows the value, which better ones were tried first
 * and why they could not, which only back it. Links go through `safeUrl` (steps carry `href` or null).
 */
export function SourceLadder({ steps }: { steps: LadderStep<EvidenceReference>[] }) {
  const { t } = useTranslation();
  if (!steps.length) return null;
  return (
    <ol aria-label={t('attributes:evidencePanel.ladder.title')} className="divide-y rounded-lg border">
      {steps.map((step) => {
        const { source } = step;
        const host = hostname(source.url) ?? t('product:audit.externalReference');
        return (
          <li
            className={`space-y-1.5 p-4 ${step.state === 'used' ? 'border-l-2 border-l-primary bg-accent/40' : ''}`}
            key={source.evidence_id ?? `${source.url}-${step.rank}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="w-4 text-xs text-muted-foreground tabular-nums">{step.rank}</span>
                <TierBadge tier={source.source_tier} />
                {step.href ? (
                  <a
                    className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
                    href={step.href}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <span className="truncate">{host}</span>
                    <ExternalLink aria-hidden className="h-3 w-3 shrink-0" />
                  </a>
                ) : (
                  <span className="truncate text-xs text-muted-foreground">{host}</span>
                )}
              </div>
              {step.state !== 'spare' ? (
                <ToneBadge tone={step.state === 'used' ? 'success' : 'warning'}>
                  {t(`attributes:evidencePanel.ladder.${step.state}`)}
                </ToneBadge>
              ) : null}
            </div>
            {source.source_title ? (
              <p className="pl-5.5 text-sm leading-6 font-medium break-words">{source.source_title}</p>
            ) : null}
            <div className="space-y-1.5 pl-5.5">
              {source.fact_value ? (
                <p className="text-sm text-muted-foreground">
                  {t('product:audit.sourceValue', { value: source.fact_value })}
                </p>
              ) : null}
              {source.excerpt ? (
                <blockquote className="line-clamp-2 text-sm leading-6 text-foreground/80" title={source.excerpt}>
                  “{source.excerpt}”
                </blockquote>
              ) : null}
              {step.state === 'skipped' && step.reasonKey ? (
                <p className="text-xs text-muted-foreground">
                  {t('attributes:evidencePanel.ladder.skippedWhy', {
                    reason: t(`product:audit.reason.${step.reasonKey}`),
                  })}
                </p>
              ) : null}
              {step.state === 'skipped' && source.capture_error ? (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer select-none hover:text-foreground">
                    {t('product:audit.sources.technical')}
                  </summary>
                  <p className="mt-1 font-mono break-words">{source.capture_error}</p>
                </details>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
