import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { Check, Copy, ImageOff, ShieldCheck } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { Workflow } from '../../lib/workflow';
import { WorkflowFlags } from '../FlagTag';
import { WorkflowBadge } from '../WorkflowBadge';
import { gtinCheckDigitValid } from './gtin';

/**
 * The product, always in view (Working Memory): thumbnail, the generated title in the content font, category and GTIN
 * (copyable, with its check digit), the workflow state and flags, and what moves through the queue. It never scrolls
 * away; the panes below it do.
 */
export function IdentityStrip({
  ean,
  title,
  category,
  subcategory,
  brand,
  thumbUrl,
  workflow,
  aside,
}: {
  ean: string;
  title: string;
  category: string | null;
  subcategory: string | null;
  brand: string | null;
  thumbUrl: string | null;
  workflow: Workflow | null;
  aside?: ReactNode;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const checkDigit = gtinCheckDigitValid(ean);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    void navigator.clipboard?.writeText(ean).then(
      () => setCopied(true),
      () => undefined
    );
  };
  const trail = [brand, category, subcategory].filter((part): part is string => Boolean(part?.trim()));

  return (
    <header
      className="flex flex-wrap items-start gap-x-5 gap-y-3 rounded-lg border bg-card px-4 py-3"
      data-testid="identity-strip"
    >
      <div className="flex min-w-0 flex-1 basis-80 items-start gap-4">
        <div
          aria-hidden
          className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted"
        >
          {thumbUrl && !thumbFailed ? (
            <img alt="" className="size-full object-contain" src={thumbUrl} onError={() => setThumbFailed(true)} />
          ) : (
            <ImageOff className="h-5 w-5 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 space-y-1.5">
          <h1
            className="text-[1.25rem] leading-7 font-semibold break-words [font-family:var(--font-content)]"
            data-testid="product-title"
          >
            {title || t('product:gtin', { gtin: ean })}
          </h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {trail.length ? <span className="min-w-0 break-words">{trail.join(' › ')}</span> : null}
            <span aria-hidden className={trail.length ? '' : 'hidden'}>
              ·
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              {t('product:gtin', { gtin: ean })}
              {checkDigit ? (
                <span className="inline-flex items-center text-success" title={t('review:identity.checkDigitValid')}>
                  <ShieldCheck aria-hidden className="h-3.5 w-3.5" />
                  <span className="sr-only">{t('review:identity.checkDigitValid')}</span>
                </span>
              ) : null}
              <Button
                aria-label={t('review:identity.copyGtin')}
                className="touch-min size-6 text-muted-foreground"
                data-testid="copy-gtin"
                size="icon"
                title={t('review:identity.copyGtin')}
                variant="ghost"
                onClick={copy}
              >
                {copied ? (
                  <Check aria-hidden className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Copy aria-hidden className="h-3.5 w-3.5" />
                )}
              </Button>
              <span aria-live="polite" className="sr-only">
                {copied ? t('review:identity.copied') : ''}
              </span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {workflow ? (
              <>
                <WorkflowBadge state={workflow.state} />
                <WorkflowFlags workflow={workflow} />
              </>
            ) : null}
          </div>
        </div>
      </div>
      {aside ? <div className="flex w-full shrink-0 flex-col gap-2 sm:w-auto sm:items-end">{aside}</div> : null}
    </header>
  );
}
