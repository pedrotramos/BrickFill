import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationSteps, routeSteps, runRegistry, type RegistryContext, type RegistryStep } from './registry';

const source = readFileSync(join(__dirname, 'registry.ts'), 'utf8');

describe('route registry', () => {
  it('has an append-only block for migrations and one for routes, each with begin and end markers', () => {
    for (const block of ['migrations', 'routes']) {
      const begin = source.indexOf(`// <registry:${block}:begin>`);
      const end = source.indexOf(`// <registry:${block}:end>`);
      expect(begin, `${block} begin marker`).toBeGreaterThan(-1);
      expect(end, `${block} end marker`).toBeGreaterThan(begin);
    }
    expect(source.indexOf('// <registry:migrations:end>')).toBeLessThan(source.indexOf('// <registry:routes:begin>'));
  });

  it('keeps the route order the app had in server.ts (settings before the screens that share its history)', () => {
    expect(routeSteps.map((step) => step.name)).toEqual([
      'security',
      'authz',
      'config',
      'catalog',
      'settings',
      'category-templates',
      'attribute-requirements',
      'agent-instructions',
      'enrichment',
      'lakebase-query',
      'audit',
      'me',
      'team',
      'roster',
      'rules',
      'criticality',
      'catalog-list',
      'images',
      'batch',
    ]);
  });

  it('has the schema migration runner (BE-2) as its only migration step', () => {
    expect(migrationSteps.map((step) => step.name)).toEqual(['migrations']);
  });

  it('runs every migration step before the first route step, in order, awaiting each', async () => {
    const calls: string[] = [];
    const step = (name: string, delay: number): RegistryStep => ({
      name,
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        calls.push(name);
      },
    });
    await runRegistry({} as RegistryContext, {
      migrations: [step('m1', 15), step('m2', 1)],
      routes: [step('r1', 10), step('r2', 0)],
    });
    expect(calls).toEqual(['m1', 'm2', 'r1', 'r2']);
  });

  it('stops at the first failing step and does not register later routes', async () => {
    const calls: string[] = [];
    const ok = (name: string): RegistryStep => ({ name, run: () => void calls.push(name) });
    const bad: RegistryStep = {
      name: 'bad',
      run: () => {
        throw new Error('boom');
      },
    };
    await expect(
      runRegistry({} as RegistryContext, { migrations: [ok('m1'), bad], routes: [ok('r1')] })
    ).rejects.toThrow('boom');
    expect(calls).toEqual(['m1']);
  });

  it('is the only place that imports the route setups: neither server.ts nor app.ts does', () => {
    for (const file of ['server.ts', 'app.ts']) {
      const source = readFileSync(join(__dirname, '..', file), 'utf8');
      expect(source, file).not.toMatch(/from '\.\/routes\/(?!registry)/);
    }
    expect(readFileSync(join(__dirname, '..', 'app.ts'), 'utf8')).toContain("from './routes/registry'");
  });
});
