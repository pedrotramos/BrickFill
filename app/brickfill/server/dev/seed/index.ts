import type { Queryable } from '../../lakebase-lock';
import { applyBaseline } from './baseline';
import { buildCoreDataset, type CoreDataset } from './dataset';
import { batchLayer } from './extensions/batch';
import { imagesLayer } from './extensions/images';
import { reviewLayer } from './extensions/review';
import { runsLayer } from './extensions/runs';
import { signalsLayer } from './extensions/signals';
import { teamLayer } from './extensions/team';
import { workflowLayer } from './extensions/workflow';
import { runLayers, type Layer, type LayerReport, type SeedContext } from './layers';
import { insertRows } from './sql';

interface PoolLike {
  connect(): Promise<Queryable & { release(): void }>;
}

/** The core layer: the baseline tables and every fact that exists in this release's schema. */
export const coreLayer = (core: CoreDataset): Layer => ({
  id: 'core',
  description: 'schemas, products, enrichment results, reviews, edits and audit',
  requires: [],
  async apply(db, context) {
    await applyBaseline(db, context);
    const { serving, results, app } = context.schemas;
    await insertRows(db, `${serving.sql}.products`, core.products);
    await insertRows(db, `${results.sql}.product_enrichment`, core.enrichments);
    await insertRows(db, `${results.sql}.product_attribute`, core.attributes);
    await insertRows(db, `${results.sql}.product_fact`, core.facts);
    await insertRows(db, `${results.sql}.validation_issue`, core.issues);
    await insertRows(db, `${app.sql}.product_review`, core.reviews);
    await insertRows(db, `${app.sql}.attribute_override`, core.overrides);
    await insertRows(db, `${app.sql}.audit_event`, core.audit);
  },
});

/** Core first, then the extension layers in the order their tables arrive (workflow, team, review, runs, images, signals, batch). */
export function fixtureLayers(core: CoreDataset = buildCoreDataset()): Layer[] {
  return [
    coreLayer(core),
    workflowLayer(core),
    teamLayer,
    reviewLayer(core),
    runsLayer(core),
    imagesLayer(core),
    signalsLayer(core),
    batchLayer(core),
  ];
}

export interface SeedOptions {
  schemas: SeedContext['schemas'];
  profile: SeedContext['profile'];
  reset: boolean;
}

/**
 * Seeds the fixture database: idempotent (a layer already recorded is not applied twice), layered (a layer whose
 * tables do not exist yet is skipped and tried again on the next start) and, with `reset`, from scratch.
 */
export async function seedFixture(pool: PoolLike, options: SeedOptions): Promise<LayerReport[]> {
  const client = await pool.connect();
  try {
    if (options.reset) {
      for (const schema of Object.values(options.schemas))
        await client.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    }
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${options.schemas.app.sql}`);
    return await runLayers(client, fixtureLayers(), options);
  } finally {
    client.release();
  }
}
