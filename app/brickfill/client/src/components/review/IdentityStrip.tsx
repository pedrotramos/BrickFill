import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { Check, ChevronDown, Copy, ImageOff, ShieldCheck } from 'lucide-react';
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
  actions,
}: {
  ean: string;
  title: string;
  category: string | null;
  subcategory: string | null;
  brand: string | null;
  thumbUrl: string | null;
  workflow: Workflow | null;
  /** What moves through the queue: always in view. */
  aside?: ReactNode;
  /** Compare, Enrich: behind "Details" on a phone. */
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  // on a phone the first screen belongs to the values: category, GTIN, flags and actions sit behind "Details"
  const [open, setOpen] = useState(false);
  const secondary = open ? 'flex' : 'hidden sm:flex';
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
      className="flex flex-wrap items-start gap-x-5 gap-y-2 rounded-lg border bg-card px-3 py-2.5 sm:px-4 sm:py-3"
      data-testid="identity-strip"
    >
      <div className="flex min-w-0 flex-1 basis-72 items-start gap-3 sm:gap-4">
        <div
          aria-hidden
          className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted sm:size-14"
        >
          {thumbUrl && !thumbFailed ? (
            <img alt="" className="size-full object-contain" src={thumbUrl} onError={() => setThumbFailed(true)} />
          ) : (
            <ImageOff className="h-5 w-5 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1 sm:space-y-1.5">
          <h1
            className="line-clamp-2 text-base leading-6 font-semibold break-words sm:line-clamp-none sm:text-[1.25rem] sm:leading-7 [font-family:var(--font-content)]"
            data-testid="product-title"
          >
            {title || t('product:gtin', { gtin: ean })}
          </h1>
          <div
            className={`${secondary} flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground`}
            data-testid="identity-secondary"
          >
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
          {workflow ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <WorkflowBadge state={workflow.state} />
              <span className={`${secondary} items-center`}>
                <WorkflowFlags workflow={workflow} />
              </span>
            </div>
          ) : null}
        </div>
      </div>
      <div className="flex w-full shrink-0 flex-col gap-2 sm:w-auto sm:items-end">
        <div className="flex items-center justify-between gap-3 sm:justify-end">
          {aside}
          <Button
            aria-controls="identity-details"
            aria-expanded={open}
            className="touch-min sm:hidden"
            data-testid="identity-details-toggle"
            size="sm"
            variant="ghost"
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t('review:identity.hideDetails') : t('review:identity.details')}
            <ChevronDown aria-hidden className={`ml-1 h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} />
          </Button>
        </div>
        {actions ? (
          <div className={`${open ? 'flex' : 'hidden sm:flex'} items-center gap-2`} id="identity-details">
            {actions}
          </div>
        ) : null}
      </div>
    </header>
  );
}
