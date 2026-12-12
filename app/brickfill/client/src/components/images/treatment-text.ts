import { treatmentKeys, type GalleryImage } from '../../lib/images';

/** The treatment as one line: what changed, nothing generated. */
export function treatmentText(image: GalleryImage, t: (key: string) => string): string {
  const keys = treatmentKeys(image.normalized?.treatments ?? []);
  return keys.length ? keys.map((key) => t(`images:treatment.${key}`)).join(' · ') : t('images:treatment.none');
}
