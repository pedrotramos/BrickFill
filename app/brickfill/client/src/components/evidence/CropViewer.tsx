import { useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { Image as ImageIcon } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { type CropMode, type LadderSource, cropViewOptions, evidenceFileUrl, highlightFor } from '../../lib/evidence';
import { ToneBadge } from '../StatusBadge';

/** One capture image (crop, full page or the reviewer's own), with its loading and failure states. */
export function EvidenceImage({
  path,
  attributeName,
  kind = 'crop',
  url = evidenceFileUrl,
  outline = false,
  tag,
}: {
  path: string;
  attributeName: string;
  kind?: 'crop' | 'page' | 'manual';
  url?: (path: string) => string;
  /** Draw the evidence outline ("Matched value") over the image. */
  outline?: boolean;
  tag?: string | null;
}) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <p className="flex items-center gap-2 bg-muted/40 px-4 py-3 text-sm text-muted-foreground" role="alert">
        <ImageIcon aria-hidden className="h-4 w-4 shrink-0" />
        {t(`product:audit.image.${kind}.failed`)}
      </p>
    );
  }
  return (
    <div className="relative">
      <a className="relative block bg-muted/40" href={url(path)} rel="noreferrer" target="_blank">
        {!loaded ? (
          <span className="block px-4 py-3 text-sm text-muted-foreground" role="status">
            {t(`product:audit.image.${kind}.loading`)}
          </span>
        ) : null}
        <img
          alt={t(`product:audit.image.${kind}.alt`, { attribute: attributeName })}
          className={`max-h-80 w-full object-contain ${loaded ? '' : 'h-0'}`}
          loading="lazy"
          src={url(path)}
          onError={() => setFailed(true)}
          onLoad={() => setLoaded(true)}
        />
        {outline && loaded ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 border-2 border-warning bg-warning/35 mix-blend-multiply motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200"
            data-testid="matched-outline"
          />
        ) : null}
      </a>
      {tag ? (
        <span className="absolute top-2 left-2">
          <ToneBadge tone="warning">{tag}</ToneBadge>
        </span>
      ) : null}
    </div>
  );
}

/**
 * The reference capture of a value: the crop with the matched value outlined, or the full page, with a toggle.
 * The panel keys it by the capture, so another attribute starts on the crop again.
 */
export function CropViewer({ reference, attributeName }: { reference: LadderSource; attributeName: string }) {
  const { t } = useTranslation();
  const { modes, initial } = cropViewOptions(reference);
  const [picked, setMode] = useState<CropMode | null>(null);
  const mode = picked && modes.includes(picked) ? picked : initial;
  if (!mode || !modes.length) return null;
  const path = mode === 'crop' ? reference.crop_path : reference.screenshot_path;
  if (!path) return null;
  const highlight = highlightFor(mode);
  return (
    <div className="space-y-2">
      {modes.length > 1 ? (
        <div
          aria-label={t('attributes:evidencePanel.view.label')}
          className="inline-flex rounded-md border p-0.5"
          role="group"
        >
          {modes.map((item) => (
            <Button
              aria-pressed={mode === item}
              className="h-7 px-3 text-xs"
              key={item}
              size="sm"
              type="button"
              variant={mode === item ? 'secondary' : 'ghost'}
              onClick={() => setMode(item)}
            >
              {t(`attributes:evidencePanel.view.${item}`)}
            </Button>
          ))}
        </div>
      ) : null}
      <EvidenceImage
        attributeName={attributeName}
        key={`${mode}:${path}`}
        kind={mode}
        outline={highlight.outline}
        path={path}
        tag={highlight.labelKey ? t(highlight.labelKey) : null}
      />
    </div>
  );
}
