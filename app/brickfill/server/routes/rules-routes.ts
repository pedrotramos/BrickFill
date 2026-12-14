import type { Application } from 'express';
import { z } from 'zod';
import { readAppSchema, readSettingsDefaults } from '../app-config';
import { requireCapability } from '../authz';
import { codesOf, loadContentManifest } from '../content-manifest';
import { type LockingPool, type Queryable } from '../lakebase-lock';
import { sendRulesError } from '../rules/errors';
import { explainRules, type ExplainResponse, type Place, type RuleTemplate } from '../rules/explain';
import { seedAppSettings } from '../rules/seed';
import { activeScopes, activeTemplates, catalogTreeLoader } from '../rules/store';
import { text } from '../settings-events';

interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

const TargetId = z.string().trim().min(1).max(200);

/**
 * `GET /api/rules/:categoryId` (design 4.3): why a subcategory (or category, or department) gets each rule it gets.
 * Also seeds `app_settings` from the deployment defaults on the first start.
 */
export async function setupRulesRoutes(appkit: AppKitWithLakebase) {
  const { sql: S } = readAppSchema();
  const manifest = loadContentManifest();
  const defaults = readSettingsDefaults();
  const loadTree = catalogTreeLoader(appkit.lakebase, S);

  const codes = codesOf(manifest);
  const known =
    codes.languages.includes(defaults.contentLanguage) &&
    codes.languages.includes(defaults.catalogLanguage) &&
    codes.profiles.includes(defaults.contentProfile) &&
    (defaults.market === null || codes.markets.includes(defaults.market));
  if (known) await seedAppSettings(appkit.lakebase.pool, S, defaults);
  else console.warn('The deployment defaults are not in the content manifest; app_settings was not seeded');

  appkit.server.extend((app) => {
    app.get('/api/rules/:categoryId', requireCapability('catalog.read'), async (req, res) => {
      const id = TargetId.safeParse(req.params.categoryId);
      if (!id.success) return sendRulesError(res, 400, 'INVALID_RULE_TARGET');
      try {
        const tree = await loadTree();
        // a subcategory id wins over a category or department id that happens to be equal
        const levels = [
          { scope: 'subcategory', id: 'subcategory_id', name: 'subcategory' },
          { scope: 'category', id: 'category_id', name: 'category' },
          { scope: 'department', id: 'department_id', name: 'department' },
        ] as const;
        let target: ExplainResponse['target'] | undefined;
        let place: Place = {};
        for (const level of levels) {
          const row = tree.find((item) => item[level.id] === id.data);
          if (!row) continue;
          target = { scope: level.scope, id: id.data, name: String(row[level.name] ?? id.data) };
          place = {
            department_id: row.department_id,
            department: row.department,
            ...(level.scope !== 'department' ? { category_id: row.category_id, category: row.category } : {}),
            ...(level.scope === 'subcategory'
              ? { subcategory_id: row.subcategory_id, subcategory: row.subcategory }
              : {}),
          };
          break;
        }
        if (!target) return sendRulesError(res, 404, 'RULE_TARGET_NOT_FOUND');

        const [app, scopes, templates, instructions] = await Promise.all([
          appkit.lakebase.query(`SELECT * FROM ${S}.app_settings WHERE id = 1`),
          activeScopes(appkit.lakebase, S),
          activeTemplates(appkit.lakebase, S),
          appkit.lakebase.query(
            `SELECT version FROM ${S}.agent_instruction_version WHERE active ORDER BY version DESC LIMIT 1`
          ),
        ]);
        const row = app.rows[0];
        const body = explainRules({
          manifest,
          deploymentProfile: defaults.contentProfile,
          snapshot: {
            app: row
              ? {
                  contentProfile: text(row.content_profile),
                  overrides: (row.overrides ?? {}) as Record<string, unknown>,
                  version: Number(row.version),
                }
              : null,
            scopes,
            templates: templates as RuleTemplate[],
            instructionsVersion: instructions.rows[0] ? Number(instructions.rows[0].version) : null,
          },
          place,
          target,
        });
        res.json(body);
      } catch (error) {
        console.error('Failed to explain the rules', error);
        sendRulesError(res, 500, 'RULES_LOAD_FAILED');
      }
    });
  });
}
