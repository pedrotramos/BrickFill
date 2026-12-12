import { useEffect, useState } from 'react';
import { useTranslation } from '../../i18n/react';
import { errorText } from '../../lib/api-errors';
import { loadCategorySamples, outlierSummary, variantUrl, type GalleryImage } from '../../lib/images';
import { ChoiceRows } from './ChoiceRows';
import { altText } from './alt-text';
import { ImagePicture } from './ImagePicture';

type Mode = 'card' | 'gallery' | 'compare';
type Samples = { ean: string; title: string; thumbUrl: string }[];

/** Same frame, same crop, same background: the set as a shopper meets it, so the consistency score is something you can see. */
function Frame({ children, label, testId }: { children: React.ReactNode; label?: string; testId?: string }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <div className="aspect-square w-full overflow-hidden rounded-lg border bg-white">{children}</div>
      {label ? <p className="truncate text-center text-xs text-muted-foreground">{label}</p> : null}
    </div>
  );
}

export function StorefrontPreview({
  ean,
  title,
  brand,
  category,
  selected,
}: {
  ean: string;
  title: string;
  brand: string;
  category: string | null;
  selected: readonly GalleryImage[];
}) {
  const { t, i18n } = useTranslation();
  const alt = (image: GalleryImage, position: number) =>
    altText(t, (key) => i18n.exists(key), {
      title,
      role: typeof image.checks.angle.value === 'string' ? image.checks.angle.value : null,
      position,
    });
  const [mode, setMode] = useState<Mode>('card');
  const cover = selected[0] ?? null;
  const outliers = outlierSummary(selected);
  const [samples, setSamples] = useState<{ category: string | null; rows: Samples | null; error: string | null }>({
    category: null,
    rows: null,
    error: null,
  });
  useEffect(() => {
    if (mode !== 'compare' || !category) return;
    const controller = new AbortController();
    loadCategorySamples(category, ean, controller.signal)
      .then((rows) => setSamples({ category, rows, error: null }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setSamples({ category, rows: null, error: errorText(error, 'images:preview.compareError') });
      });
    return () => controller.abort();
  }, [category, ean, mode]);

  const list = outliers.length
    ? outliers
        .map((item) =>
          t('images:preview.differsItem', {
            position: item.position,
            reason: t(`images:consistency.reason.${item.reason}`),
          })
        )
        .join(', ')
    : null;
  const samplesNow = samples.category === category ? samples : { category, rows: null, error: null };

  return (
    <section
      aria-labelledby="storefront-title"
      className="space-y-3 rounded-xl border bg-card p-4"
      data-testid="storefront-preview"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold" id="storefront-title">
            {t('images:preview.title')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('images:preview.description')}</p>
        </div>
        <ChoiceRows<Mode>
          choices={[
            { value: 'card', label: t('images:preview.card'), testId: 'preview-mode-card' },
            { value: 'gallery', label: t('images:preview.gallery'), testId: 'preview-mode-gallery' },
            { value: 'compare', label: t('images:preview.compare'), testId: 'preview-mode-compare' },
          ]}
          label={t('images:preview.mode')}
          layout="segments"
          value={mode}
          onChange={setMode}
        />
      </div>

      {!cover ? (
        <p className="py-6 text-center text-sm text-muted-foreground" data-testid="preview-empty">
          {t('images:preview.noCover')}
        </p>
      ) : mode === 'card' ? (
        <div
          className="mx-auto w-full max-w-56 overflow-hidden rounded-xl border bg-background shadow-sm"
          data-testid="preview-card"
        >
          <div className="aspect-square bg-white">
            <ImagePicture size={512} src={variantUrl(ean, cover.id, 'preview')} />
          </div>
          <div className="space-y-0.5 p-3">
            <p className="line-clamp-2 text-sm font-medium">{title}</p>
            {brand ? <p className="truncate text-xs text-muted-foreground">{brand}</p> : null}
          </div>
        </div>
      ) : mode === 'gallery' ? (
        <div
          className="mx-auto grid w-full max-w-xl gap-3 sm:grid-cols-[4rem_minmax(0,1fr)]"
          data-testid="preview-gallery"
        >
          <ul className="order-2 flex gap-2 sm:order-1 sm:flex-col">
            {selected.map((image, index) => (
              <li className="w-14 shrink-0 sm:w-16" key={image.id}>
                <Frame testId={`preview-thumb-${index + 1}`}>
                  <ImagePicture alt={alt(image, index + 1)} size={128} src={variantUrl(ean, image.id, 'thumb')} />
                </Frame>
              </li>
            ))}
          </ul>
          <div className="order-1 sm:order-2">
            <Frame>
              <ImagePicture alt={alt(cover, 1)} size={768} src={variantUrl(ean, cover.id, 'preview')} />
            </Frame>
          </div>
        </div>
      ) : (
        <div data-testid="preview-compare">
          {!category ? (
            <p className="text-sm text-muted-foreground">{t('images:preview.compareUnknown')}</p>
          ) : samplesNow.error ? (
            <p className="text-sm text-destructive" role="alert">
              {samplesNow.error}
            </p>
          ) : samplesNow.rows === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t('images:preview.compareLoading')}
            </p>
          ) : (
            <div className="space-y-2">
              <ul className="grid grid-cols-3 gap-3 sm:grid-cols-6">
                <li>
                  <Frame label={t('images:preview.thisProduct')} testId="preview-compare-this">
                    <ImagePicture size={256} src={variantUrl(ean, cover.id, 'thumb')} />
                  </Frame>
                </li>
                {samplesNow.rows.map((row) => (
                  <li key={row.ean}>
                    <Frame label={row.title} testId={`preview-compare-${row.ean}`}>
                      <ImagePicture size={256} src={row.thumbUrl} />
                    </Frame>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">
                {samplesNow.rows.length
                  ? t('images:preview.compareCount', { count: samplesNow.rows.length })
                  : t('images:preview.compareNone')}
              </p>
            </div>
          )}
        </div>
      )}
      {cover ? (
        <p className="text-sm text-muted-foreground" data-testid="preview-caption">
          {list ? t('images:preview.differs', { list }) : t('images:preview.same')}
        </p>
      ) : null}
    </section>
  );
}
