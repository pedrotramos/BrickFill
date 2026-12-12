import { tileVerdict, type GalleryImage } from '../../lib/images';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The word of the one badge of a tile: the reason when there is one we can say, otherwise Good, Check or Poor. */
export function verdictText(image: GalleryImage, t: Translate, exists: (key: string) => boolean) {
  const { tone, reason } = tileVerdict(image);
  const key = reason ? `images:reason.${reason}` : null;
  return { tone, label: key && exists(key) ? t(key) : t(`images:verdict.${tone}`) };
}
