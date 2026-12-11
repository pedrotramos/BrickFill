import { describe, expect, it } from 'vitest';
import { postgresSchema } from '../../app-config';
import { runLayers, type Layer, type SeedContext } from './layers';

const ctx: SeedContext = {
  schemas: {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', 'app_s'),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', 'res_s'),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', 'srv_s'),
  },
  profile: 'full',
  reset: false,
};

/** A Postgres that only knows which tables and columns exist and which layers were recorded. */
function fakeDb(tables: string[], columns: string[] = [], recorded: string[] = []) {
  const statements: string[] = [];
  return {
    statements,
    recorded,
    async query(text: string, params: unknown[] = []) {
      statements.push(text.trim().split('\n')[0]!);
      if (text.includes('to_regclass')) return { rows: [{ exists: tables.includes(String(params[0])) }] };
      if (text.includes('information_schema.columns')) {
        return { rows: columns.includes(params.join('.')) ? [{ found: 1 }] : [] };
      }
      if (/SELECT[^;]*fixture_seed/i.test(text)) return { rows: recorded.map((layer_id) => ({ layer_id })) };
      if (/INSERT INTO[^;]*fixture_seed/i.test(text)) recorded.push(String(params[0]));
      return { rows: [] };
    },
  };
}

const layer = (id: string, requires: Layer['requires'], applied: string[]): Layer => ({
  id,
  description: id,
  requires,
  apply: async () => void applied.push(id),
});

describe('runLayers', () => {
  it('applies a layer whose tables exist, in order, and records it', async () => {
    const applied: string[] = [];
    const db = fakeDb(['"app_s"."team_member"']);
    const report = await runLayers(
      db,
      [layer('core', [], applied), layer('team', [{ schema: 'app', table: 'team_member' }], applied)],
      ctx
    );
    expect(applied).toEqual(['core', 'team']);
    expect(report).toEqual([
      { id: 'core', status: 'applied' },
      { id: 'team', status: 'applied' },
    ]);
    expect(db.recorded).toEqual(['core', 'team']);
  });

  it('skips, without touching the database, a layer whose table does not exist yet, and says which', async () => {
    const applied: string[] = [];
    const db = fakeDb([]);
    const report = await runLayers(db, [layer('runs', [{ schema: 'app', table: 'work_item' }], applied)], ctx);
    expect(applied).toEqual([]);
    expect(report).toEqual([{ id: 'runs', status: 'skipped', reason: 'MISSING', missing: ['app.work_item'] }]);
    expect(db.recorded).toEqual([]);
    expect(
      db.statements.filter((s) => /^(INSERT|UPDATE|DELETE|CREATE|DROP)/i.test(s) && !/fixture_seed/.test(s))
    ).toEqual([]);
  });

  it('skips when a required column is missing even if the table exists', async () => {
    const applied: string[] = [];
    const db = fakeDb(['"app_s"."product_review"']);
    const report = await runLayers(
      db,
      [layer('workflow', [{ schema: 'app', table: 'product_review', column: 'ever_approved_at' }], applied)],
      ctx
    );
    expect(report[0]).toMatchObject({ status: 'skipped', missing: ['app.product_review.ever_approved_at'] });
    const withColumn = fakeDb(['"app_s"."product_review"'], ['app_s.product_review.ever_approved_at']);
    expect(
      (
        await runLayers(
          withColumn,
          [layer('workflow', [{ schema: 'app', table: 'product_review', column: 'ever_approved_at' }], applied)],
          ctx
        )
      )[0]
    ).toMatchObject({ status: 'applied' });
  });

  it('resolves each requirement in its own schema (results, serving)', async () => {
    const applied: string[] = [];
    const db = fakeDb(['"res_s"."publication"', '"srv_s"."extra"']);
    const report = await runLayers(
      db,
      [
        layer(
          'x',
          [
            { schema: 'results', table: 'publication' },
            { schema: 'serving', table: 'extra' },
          ],
          applied
        ),
      ],
      ctx
    );
    expect(report[0]).toMatchObject({ status: 'applied' });
  });

  it('is idempotent: a layer already recorded is not applied again, unless reset is on', async () => {
    const applied: string[] = [];
    const again = await runLayers(fakeDb([], [], ['core']), [layer('core', [], applied)], ctx);
    expect(again).toEqual([{ id: 'core', status: 'already' }]);
    expect(applied).toEqual([]);
    await runLayers(fakeDb([], [], ['core']), [layer('core', [], applied)], { ...ctx, reset: true });
    expect(applied).toEqual(['core']);
  });

  it('a layer that skipped last time is applied once its tables appear', async () => {
    const applied: string[] = [];
    const recorded: string[] = ['core'];
    const layers = [layer('core', [], applied), layer('team', [{ schema: 'app', table: 'team_member' }], applied)];
    await runLayers(fakeDb([], [], recorded), layers, ctx);
    expect(applied).toEqual([]);
    await runLayers(fakeDb(['"app_s"."team_member"'], [], recorded), layers, ctx);
    expect(applied).toEqual(['team']);
  });

  it('rolls back and reports a layer whose apply throws, without recording it, and stops there', async () => {
    const db = fakeDb([]);
    const boom: Layer = {
      id: 'boom',
      description: '',
      requires: [],
      apply: async () => Promise.reject(new Error('bad row')),
    };
    const never: string[] = [];
    await expect(runLayers(db, [boom, layer('after', [], never)], ctx)).rejects.toThrow(/boom.*bad row/s);
    expect(db.statements).toContain('ROLLBACK');
    expect(db.recorded).toEqual([]);
    expect(never).toEqual([]);
  });

  it('skips a layer by profile without checking the database', async () => {
    const applied: string[] = [];
    const signals: Layer = { ...layer('signals', [], applied), profiles: ['full'] };
    const report = await runLayers(fakeDb([]), [signals], { ...ctx, profile: 'no-signals' });
    expect(report).toEqual([{ id: 'signals', status: 'skipped', reason: 'PROFILE' }]);
    expect(applied).toEqual([]);
  });
});
