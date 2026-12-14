import { describe, expect, it } from 'vitest';
import { seedAppSettings } from './seed';

const defaults = { contentLanguage: 'pt-BR', catalogLanguage: 'pt-BR', contentProfile: 'default', market: 'BR' };

function fakePool(existing: boolean) {
  const calls: { text: string; params: unknown[] }[] = [];
  const client = {
    release: () => undefined,
    async query(text: string, params: unknown[] = []) {
      calls.push({ text, params });
      if (/INSERT INTO .*app_settings/.test(text)) return { rows: existing ? [] : [{ id: 1 }] };
      return { rows: [] };
    },
  };
  return { pool: { connect: async () => client }, calls };
}

describe('seedAppSettings', () => {
  it('inserts the deployment defaults once, with ON CONFLICT DO NOTHING', async () => {
    const { pool, calls } = fakePool(false);
    expect(await seedAppSettings(pool, '"brickfill_app"', defaults)).toBe(true);
    const insert = calls.find((call) => /INSERT INTO .*app_settings/.test(call.text))!;
    expect(insert.text).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
    expect(insert.params.slice(0, 4)).toEqual(['pt-BR', null, 'default', 'BR']); // same catalog language: follows content
    expect(insert.params.join(' ')).toContain('seed');
  });

  it('seeds a different catalog language and no market when the deployment sets them so', async () => {
    const { pool, calls } = fakePool(false);
    await seedAppSettings(pool, '"s"', {
      contentLanguage: 'en',
      catalogLanguage: 'es',
      contentProfile: 'default',
      market: null,
    });
    const insert = calls.find((call) => /INSERT INTO .*app_settings/.test(call.text))!;
    expect(insert.params.slice(0, 4)).toEqual(['en', 'es', 'default', null]);
  });

  it('records one event per field only when it inserted, and does nothing when a row exists', async () => {
    const created = fakePool(false);
    await seedAppSettings(created.pool, '"s"', defaults);
    const events = created.calls
      .filter((call) => /INSERT INTO .*settings_event/.test(call.text))
      .map((call) => ({
        key: call.params[2],
        before: call.params[3],
        after: call.params[4],
        reason: call.params[5],
        actor: call.params[6],
      }));
    // one event per seeded field, null values included, with the seed actor
    expect(events.map(({ key, after }) => [key, after])).toEqual([
      ['content_language', '"pt-BR"'],
      ['catalog_language', null],
      ['content_profile', '"default"'],
      ['market', '"BR"'],
    ]);
    for (const event of events) {
      expect(event).toMatchObject({
        before: null,
        reason: 'Seeded from the deployment defaults',
        actor: 'seed:deployment-defaults',
      });
    }
    const existing = fakePool(true);
    expect(await seedAppSettings(existing.pool, '"s"', defaults)).toBe(false);
    expect(existing.calls.filter((call) => /settings_event/.test(call.text))).toEqual([]);
  });
});
