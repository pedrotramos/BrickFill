import { CircleCheck, CircleHelp, CircleX, Flag, ShieldCheck, TriangleAlert } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { checkDisplay, type GalleryImage, type Level, type RightsState } from '../../lib/images';
import { ImageSourceEvidence } from './ImageSourceEvidence';
import { treatmentText } from './treatment-text';
import { TOUCH_BUTTON } from './touch';

const LEVEL_ICON = { pass: CircleCheck, warn: TriangleAlert, fail: CircleX } as const;
const LEVEL_COLOR: Record<Level, string> = { pass: 'text-success', warn: 'text-warning', fail: 'text-destructive' };

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</h4>
      {children}
    </section>
  );
}

function RightsTag({ state }: { state: RightsState }) {
  const { t } = useTranslation();
  const Icon = state === 'CLEARED' ? ShieldCheck : state === 'FLAGGED' ? Flag : CircleHelp;
  const tone = state === 'CLEARED' ? 'text-success' : state === 'FLAGGED' ? 'text-warning' : 'text-muted-foreground';
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-sm font-medium ${tone}`}
      data-state={state}
      data-testid="rights-tag"
    >
      <Icon aria-hidden className="size-4" />
      {t(`images:rights.${state}`)}
    </span>
  );
}

/**
 * The checks of one image, its provenance, its rights and the treatment applied: everything the reviewer needs to trust
 * (or refuse) the picture, in the order Quality, Source, Rights, Treatment.
 */
export function ImageDetails({
  image,
  canAct,
  busy,
  onRights,
}: {
  image: GalleryImage | null;
  canAct: boolean;
  busy: boolean;
  onRights: (state: RightsState) => void;
}) {
  const { t, i18n } = useTranslation();
  if (!image) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="image-details-empty">
        {t('images:details.none')}
      </p>
    );
  }
  const language = i18n.resolvedLanguage ?? 'en';
  const when = image.rights.at ? new Date(image.rights.at) : null;
  const whenText =
    when && !Number.isNaN(when.getTime())
      ? new Intl.DateTimeFormat(language, { dateStyle: 'medium' }).format(when)
      : null;
  const next: { state: RightsState; label: string; Icon: typeof Flag }[] = (
    [
      { state: 'CLEARED', label: t('images:rights.clear'), Icon: ShieldCheck },
      { state: 'FLAGGED', label: t('images:rights.flag'), Icon: Flag },
      { state: 'NOT_CHECKED', label: t('images:rights.reset'), Icon: CircleHelp },
    ] as const
  ).filter((option) => option.state !== image.rights.state);
  return (
    <div className="space-y-4" data-testid="image-details">
      <Section title={t('images:quality.title')}>
        <ul className="grid gap-x-4 gap-y-1 sm:grid-cols-2" data-testid="image-checks">
          {checkDisplay(image).map((row) => {
            const Icon = LEVEL_ICON[row.level];
            const value =
              row.value ??
              (row.valueKey
                ? i18n.exists(`images:checkValue.${row.valueKey}`)
                  ? t(`images:checkValue.${row.valueKey}`)
                  : row.valueKey
                : null);
            const shown =
              row.key === 'watermark' && row.value
                ? t('images:checkValue.watermarkLikely', { value: row.value })
                : row.key === 'framing' && row.value
                  ? t('images:checkValue.fill', { value: row.value })
                  : value;
            return (
              <li
                className="flex items-center gap-2 text-sm"
                data-level={row.level}
                data-testid={`check-${row.key}`}
                key={row.key}
              >
                <Icon aria-hidden className={`size-4 shrink-0 ${LEVEL_COLOR[row.level]}`} />
                <span className="text-muted-foreground">{t(`images:quality.${row.key}`)}</span>
                <span className="ml-auto font-medium tabular-nums">{shown ?? t('images:quality.notMeasured')}</span>
                <span className="sr-only">{t(`images:quality.${row.level}`)}</span>
              </li>
            );
          })}
        </ul>
      </Section>
      <ImageSourceEvidence image={image} />
      <Section title={t('images:rights.title')}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <RightsTag state={image.rights.state} />
          {image.rights.by ? (
            <span className="text-xs text-muted-foreground">
              {t('images:rights.by', { by: image.rights.by, date: whenText ?? '—' })}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {next.map(({ state, label, Icon }) => (
            <Button
              className={TOUCH_BUTTON}
              data-testid={`rights-${state.toLowerCase()}`}
              disabled={!canAct || busy}
              key={state}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => onRights(state)}
            >
              <Icon aria-hidden />
              {label}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t('images:rights.note')}</p>
      </Section>
      {image.normalized ? (
        <Section title={t('images:treatment.title')}>
          <p className="text-sm" data-testid="image-treatment">
            {treatmentText(image, t)}
            <span className="text-muted-foreground">
              {' '}
              · {image.normalized.width}×{image.normalized.height}
            </span>
          </p>
        </Section>
      ) : null}
    </div>
  );
}
