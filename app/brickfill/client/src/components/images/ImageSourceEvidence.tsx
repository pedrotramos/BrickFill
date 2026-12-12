import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { GalleryImage } from '../../lib/images';
import { safeUrl } from '../../lib/safe-url';
import { TOUCH } from './touch';

const TIERS = [1, 2, 3, 4];

function LinkOut({ href, children, testId }: { href: string; children: string; testId: string }) {
  return (
    <a
      className={`${TOUCH} inline-flex min-h-9 items-center gap-1 rounded-md border px-3 text-sm hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
      data-testid={testId}
      href={href}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
    </a>
  );
}

/**
 * The stored full-page capture of the source page. No file route serves a capture to the browser, so it is a link when the
 * reference is a web address, and otherwise its identifier, which can be copied to look it up where captures are kept.
 */
function CaptureEvidence({ reference }: { reference: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const link = safeUrl(reference);
  if (link) {
    return (
      <LinkOut href={link} testId="source-capture">
        {t('images:source.capture.link')}
      </LinkOut>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-sm" data-testid="source-capture">
      <code className="max-w-full rounded bg-muted px-1.5 py-0.5 text-xs break-all">{reference}</code>
      <button
        className={`${TOUCH} inline-flex min-h-9 items-center gap-1 rounded-md border px-3 text-sm hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
        data-testid="source-capture-copy"
        type="button"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(reference)
            .then(() => setCopied(true))
            .catch(() => undefined);
        }}
      >
        {copied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
        {t('images:source.capture.copy')}
      </button>
      <span aria-live="polite" className="sr-only" role="status">
        {copied ? t('images:source.capture.copied') : ''}
      </span>
    </span>
  );
}

/**
 * Where this picture comes from, as inspectable as an attribute's evidence: host and the same source ladder, the page
 * it was found on, when it was captured, and links to the page and to the original file. A person's upload says so.
 */
export function ImageSourceEvidence({ image }: { image: GalleryImage }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  if (image.origin === 'UPLOADED') {
    return (
      <div className="space-y-1" data-testid="image-source">
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('images:source.title')}
        </h4>
        <p className="text-sm font-medium">{t('images:source.uploaded')}</p>
        <p className="text-xs text-muted-foreground">
          {image.addedBy ? t('images:source.uploadedBy', { by: image.addedBy }) : t('images:tile.uploaded')}
        </p>
      </div>
    );
  }
  const { source } = image;
  const page = safeUrl(source.pageUrl);
  const file = safeUrl(source.url);
  const captured = source.capturedAt ? new Date(source.capturedAt) : null;
  const when =
    captured && !Number.isNaN(captured.getTime())
      ? new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(captured)
      : null;
  const original =
    image.original.width && image.original.height ? `${image.original.width}×${image.original.height}` : null;
  return (
    <div className="space-y-1.5" data-testid="image-source">
      <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {t('images:source.title')}
      </h4>
      {source.host || page || file || source.captureRef ? (
        <>
          <p className="text-sm">
            <span className="font-medium break-all">{source.host ?? '—'}</span>
            {source.tier !== null && TIERS.includes(source.tier) ? (
              <span className="text-muted-foreground"> · {t(`images:source.tier.${source.tier}`)}</span>
            ) : null}
          </p>
          {source.title ? <p className="text-sm break-words text-muted-foreground">“{source.title}”</p> : null}
          <p className="text-xs text-muted-foreground">
            {[
              when ? t('images:source.captured', { date: when }) : null,
              original ? t('images:source.original', { size: original, format: image.original.format ?? '—' }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div className="flex flex-wrap gap-2 pt-0.5">
            {page ? (
              <LinkOut href={page} testId="source-page">
                {t('images:source.page')}
              </LinkOut>
            ) : null}
            {file ? (
              <LinkOut href={file} testId="source-image">
                {t('images:source.image')}
              </LinkOut>
            ) : null}
            {source.captureRef ? <CaptureEvidence reference={source.captureRef} /> : null}
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{t('images:source.none')}</p>
      )}
    </div>
  );
}
