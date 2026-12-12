import { useTranslation } from '../../i18n/react';
import { consistencyLevel, outlierSummary, type GalleryImage } from '../../lib/images';
import { QualityBadge } from '../QualityBadge';

/**
 * The "visually similar" requirement as one number (set consistency, 0 to 100) with a verdict word, a thin meter and
 * the images that break it, each with its reason. Number first, bar second (the same rule as the catalog's coverage).
 */
export function ConsistencyMeter({ score, selected }: { score: number | null; selected: readonly GalleryImage[] }) {
  const { t } = useTranslation();
  const level = selected.length < 2 ? null : consistencyLevel(score);
  const outliers = outlierSummary(selected);
  if (score === null || level === null) {
    return (
      <div className="text-sm text-muted-foreground" data-testid="consistency-meter">
        <p className="font-medium text-foreground">{t('images:consistency.title')}</p>
        <p>{t('images:consistency.notEnough')}</p>
      </div>
    );
  }
  const rounded = Math.round(score);
  return (
    <div className="min-w-0 space-y-1.5" data-testid="consistency-meter">
      <p className="text-xs font-medium text-muted-foreground">{t('images:consistency.title')}</p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xl leading-none font-semibold tabular-nums" data-testid="consistency-score">
          {rounded}
          <span className="text-xs font-normal text-muted-foreground">/100</span>
        </span>
        <QualityBadge verdict={level}>{t(`images:consistency.${level}`)}</QualityBadge>
        {outliers.length ? (
          <span className="text-xs text-muted-foreground" data-testid="consistency-outliers">
            {t('images:consistency.outliers', { count: outliers.length })}
          </span>
        ) : null}
      </div>
      <div
        aria-label={t('images:consistency.title')}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={rounded}
        aria-valuetext={t('images:consistency.score', { score: rounded })}
        className="h-1.5 w-full max-w-60 overflow-hidden rounded-full bg-muted"
        role="meter"
      >
        <div
          className="h-full rounded-full"
          style={{ width: `${Math.max(2, Math.min(100, rounded))}%`, backgroundColor: `var(--quality-${level}-fg)` }}
        />
      </div>
      {outliers.length ? (
        <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="consistency-outlier-list">
          {outliers.map((outlier) => (
            <li key={outlier.id}>
              {t('images:consistency.outlier', {
                position: outlier.position,
                reason: t(`images:consistency.reason.${outlier.reason}`),
              })}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
