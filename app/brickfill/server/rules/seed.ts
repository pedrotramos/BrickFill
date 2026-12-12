import type { SettingsDefaults } from '../app-config';
import { type LockingPool, withLock } from '../lakebase-lock';
import { recordChanges } from '../settings-events';

/**
 * Seeds `app_settings` from the deployment defaults (bundle variables) on the first start (design 4.3). From then on
 * the table is the editorial source of truth and the job reads it before its own parameters; a restart never
 * overwrites what the team saved (`ON CONFLICT DO NOTHING`). Returns whether this call created the row.
 */
const SEEDER = { email: 'seed:deployment-defaults', id: 'seed' };

export async function seedAppSettings(pool: LockingPool, S: string, defaults: SettingsDefaults): Promise<boolean> {
  // Same advisory lock the settings routes take, so a seed never interleaves with the first save.
  const lockKey = `${S.replace(/"/g, '')}.settings`;
  return withLock(pool, lockKey, async (client) => {
    // an empty catalog language follows the content language: keep it unset rather than copying today's value
    const catalogLanguage = defaults.catalogLanguage === defaults.contentLanguage ? null : defaults.catalogLanguage;
    const saved = await client.query(
      `INSERT INTO ${S}.app_settings
         (id, content_language, catalog_language, content_profile, market, overrides, version,
          updated_by, updated_by_id, updated_at)
       VALUES (1, $1, $2, $3, $4, '{}'::jsonb, 1, $5, $6, NOW())
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [defaults.contentLanguage, catalogLanguage, defaults.contentProfile, defaults.market, SEEDER.email, SEEDER.id]
    );
    if (!saved.rows.length) return false;
    // One event per seeded field, null included: the generic comparator treats null as "no value" and would skip them.
    const initial = {
      content_language: defaults.contentLanguage,
      catalog_language: catalogLanguage,
      content_profile: defaults.contentProfile,
      market: defaults.market,
    };
    await recordChanges(
      client,
      S,
      'global',
      '1',
      Object.entries(initial).map(([key, after]) => ({ key, before: null, after })),
      'Seeded from the deployment defaults',
      SEEDER
    );
    return true;
  });
}
