import type { PostgresSchema } from '../../app-config';
import type { Queryable } from '../../lakebase-lock';
import type { FixtureProfile } from '../fixture-mode';

export interface SeedContext {
  schemas: { app: PostgresSchema; results: PostgresSchema; serving: PostgresSchema };
  profile: FixtureProfile;
  /** Apply every layer again even if it was recorded (the schemas were dropped first by the caller). */
  reset: boolean;
}

/** A table, or a column of a table, a layer writes to. Checked at run time: the seed never creates what it needs. */
export interface Requirement {
  schema: keyof SeedContext['schemas'];
  table: string;
  column?: string;
}

/**
 * One slice of the fixture dataset. The core layer is complete on its own and creates the tables of this release's
 * baseline; the extension layers (workflow, team, runs, images, signals) write to tables that later tasks create with
 * their own migrations, so each one declares what it needs and is skipped, with a log line, until those tables exist.
 */
export interface Layer {
  id: string;
  description: string;
  requires: Requirement[];
  /** Profiles that include the layer; every profile when absent. */
  profiles?: FixtureProfile[];
  apply(db: Queryable, context: SeedContext): Promise<void>;
}

export type LayerReport =
  | { id: string; status: 'applied' | 'already' }
  | { id: string; status: 'skipped'; reason: 'PROFILE' }
  | { id: string; status: 'skipped'; reason: 'MISSING'; missing: string[] };

const label = (requirement: Requirement) =>
  [requirement.schema, requirement.table, requirement.column].filter(Boolean).join('.');

async function missingRequirements(db: Queryable, layer: Layer, context: SeedContext): Promise<string[]> {
  const missing: string[] = [];
  for (const requirement of layer.requires) {
    const schema = context.schemas[requirement.schema];
    const exists = await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [
      `${schema.sql}."${requirement.table}"`,
    ]);
    let found = exists.rows[0]?.exists === true;
    if (found && requirement.column) {
      const column = await db.query(
        `SELECT 1 AS found FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
        [schema.name, requirement.table, requirement.column]
      );
      found = column.rows.length > 0;
    }
    if (!found) missing.push(label(requirement));
  }
  return missing;
}

/**
 * Applies the layers in order, each in its own transaction, and records it in `fixture_seed` so a restart does not
 * seed twice. A layer whose tables do not exist yet is skipped (and tried again on the next start); one that fails
 * stops the seed with its id in the message.
 */
export async function runLayers(db: Queryable, layers: Layer[], context: SeedContext): Promise<LayerReport[]> {
  const tracking = `${context.schemas.app.sql}.fixture_seed`;
  await db.query(`CREATE TABLE IF NOT EXISTS ${tracking} (
    layer_id TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const recorded = new Set(
    (await db.query(`SELECT layer_id FROM ${tracking}`)).rows.map((row) => String(row.layer_id))
  );
  const report: LayerReport[] = [];
  for (const layer of layers) {
    if (layer.profiles && !layer.profiles.includes(context.profile)) {
      report.push({ id: layer.id, status: 'skipped', reason: 'PROFILE' });
      continue;
    }
    if (recorded.has(layer.id) && !context.reset) {
      report.push({ id: layer.id, status: 'already' });
      continue;
    }
    const missing = await missingRequirements(db, layer, context);
    if (missing.length) {
      report.push({ id: layer.id, status: 'skipped', reason: 'MISSING', missing });
      continue;
    }
    await db.query('BEGIN');
    try {
      await layer.apply(db, context);
      await db.query(
        `INSERT INTO ${tracking} (layer_id) VALUES ($1)
         ON CONFLICT (layer_id) DO UPDATE SET applied_at = NOW()`,
        [layer.id]
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw new Error(`Fixture layer "${layer.id}" failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    report.push({ id: layer.id, status: 'applied' });
  }
  return report;
}
