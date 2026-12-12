import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { CoreDataset } from '../dataset';
import { REVIEWER_EMAIL, RUN_CURRENT } from '../dataset';
import type { Layer } from '../layers';
import { insertRows } from '../sql';

interface Candidate {
  file: string;
  kind: 'clean' | 'back' | 'watermark' | 'small' | 'outlier';
  width: number;
  height: number;
}

/** The candidates the generator (scripts/dev-fixtures/generate_images.py) draws: the single source of both sides. */
export function readCandidates(
  file = path.resolve(process.cwd(), '../../scripts/dev-fixtures/images.json')
): Candidate[] {
  return (JSON.parse(readFileSync(file, 'utf8')) as { products: { candidates: Candidate[] }[] }).products.flatMap(
    (product) => product.candidates
  );
}

const VERDICT: Record<
  Candidate['kind'],
  { verdict: string; reasons: string[]; status: string; position: number | null }
> = {
  clean: { verdict: 'GOOD', reasons: [], status: 'NORMALIZED', position: 1 },
  back: { verdict: 'GOOD', reasons: [], status: 'NORMALIZED', position: 2 },
  outlier: { verdict: 'CHECK', reasons: ['BACKGROUND_OUTLIER'], status: 'SCORED', position: null },
  watermark: { verdict: 'POOR', reasons: ['WATERMARK'], status: 'AUTO_REJECTED', position: null },
  small: { verdict: 'POOR', reasons: ['LOW_RESOLUTION'], status: 'AUTO_REJECTED', position: null },
};

/** Five candidates for one product (and none for another), shaped like `enrichment.product_image` (design 4.10). */
export function imageRows(core: CoreDataset, candidates: Candidate[] = readCandidates()) {
  const ean = core.showcase.images.withCandidates;
  const images = candidates.map((candidate) => {
    const v = VERDICT[candidate.kind];
    const imageId = createHash('sha256').update(`${ean}/${candidate.file}`).digest('hex').slice(0, 32);
    const base = `images/${ean}/${imageId}`;
    return {
      ean,
      image_id: imageId,
      origin: 'SCRAPED',
      last_seen_run_id: RUN_CURRENT,
      source_url: `https://cdn.example.com/img/${candidate.file}`,
      source_host: 'cdn.example.com',
      page_url: `https://shop.example.com/p/${ean}`,
      page_title: 'Synthetic product page',
      source_tier: 1,
      discovery: 'JSON_LD',
      status: v.status,
      auto_reject_reason: v.status === 'AUTO_REJECTED' ? v.reasons[0] : null,
      width: candidate.width,
      height: candidate.height,
      bytes: candidate.width * candidate.height,
      format: 'JPEG',
      sha256: createHash('sha256').update(candidate.file).digest('hex'),
      metrics: JSON.stringify({ sharpness: candidate.kind === 'small' ? 0.4 : 0.9, fill_ratio: 0.8 }),
      verdict: v.verdict,
      verdict_reasons: v.reasons,
      outlier_reason: candidate.kind === 'outlier' ? 'BACKGROUND' : null,
      proposed_selected: v.position !== null,
      proposed_position: v.position,
      treatments: v.position !== null ? ['CROP', 'BACKGROUND_WHITE', 'SQUARE'] : [],
      original_path: `${base}/original.jpg`,
      normalized_path: `${base}/normalized.jpg`,
      preview_path: `${base}/preview.jpg`,
      thumb_path: `${base}/thumb.jpg`,
      pipeline_version: 'fixture',
      fixture_kind: candidate.kind,
      fixture_file: candidate.file,
    };
  });
  const sets = [
    {
      ean,
      run_id: RUN_CURRENT,
      consistency_score: 62,
      selected_count: images.filter((image) => image.proposed_selected).length,
      outliers: JSON.stringify([{ file: 'outlier.jpg', reason: 'BACKGROUND' }]),
      rules: JSON.stringify({ min_side: 800, min_consistency: 70 }),
      pipeline_version: 'fixture',
      created_at: '2026-12-01T09:00:00Z',
    },
  ];
  return { images, sets };
}

const NOT_COLUMNS = new Set(['fixture_kind', 'fixture_file']);

/** Needs `enrichment.product_image` and `product_image_set` (IMG tasks). The files are made by generate_images.py. */
export const imagesLayer = (core: CoreDataset): Layer => ({
  id: 'images',
  description: 'five image candidates for one product (clean, back, watermark, small, outlier), none for another',
  requires: [
    { schema: 'results', table: 'product_image' },
    { schema: 'results', table: 'product_image_set' },
    { schema: 'app', table: 'app_settings' },
  ],
  async apply(db, { schemas }) {
    const rows = imageRows(core);
    const columns = Object.keys(rows.images[0]!).filter((column) => !NOT_COLUMNS.has(column));
    await insertRows(db, `${schemas.results.sql}.product_image`, rows.images, columns);
    await insertRows(db, `${schemas.results.sql}.product_image_set`, rows.sets);
    // The default rules ask for an image before approval, and this catalog has pictures for one product only: the catalog
    // does not require them. (The spec that shows the rule at work sets it for a subcategory, and takes it away again.)
    await db.query(
      `INSERT INTO ${schemas.app.sql}.app_settings (id, content_language, overrides, updated_by, updated_by_id)
       VALUES (1, 'en', $1::jsonb, $2, 'fixture-user-1')
       ON CONFLICT (id) DO UPDATE SET overrides = ${schemas.app.sql}.app_settings.overrides || EXCLUDED.overrides`,
      [JSON.stringify({ images_required: false }), REVIEWER_EMAIL]
    );
  },
});
