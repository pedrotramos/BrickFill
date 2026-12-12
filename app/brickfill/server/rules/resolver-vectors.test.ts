import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explainRules, type RulesSnapshot } from './explain';
import { manifest } from './test-harness';

/**
 * The golden vectors (config/resolver-vectors.json, written by scripts/export_resolver_vectors.py from the Python
 * resolver): the TypeScript explain must give every product the same value and the same origin for every override key
 * as `brickfill.settings.resolve`. tests/test_resolver_vectors.py runs the same file against Python and fails when it
 * is stale.
 */
const path = join(__dirname, '..', '..', 'config', 'resolver-vectors.json');

interface Vector {
  name: string;
  snapshot: {
    app: { content_profile: string | null; overrides: Record<string, unknown>; version: number } | null;
    scopes: {
      scope: 'department' | 'category' | 'subcategory';
      scope_id: string;
      content_profile: string | null;
      overrides: Record<string, unknown>;
      version: number;
    }[];
    templates: {
      id: string;
      name: string;
      revision: number;
      match: Record<string, string[]>;
      overrides: Record<string, unknown>;
    }[];
    instructions_version: number | null;
  };
  defaults: { content_profile: string };
  seed: Record<string, string>;
  expected: {
    content_profile: string;
    template: string;
    effective: Record<string, { value: unknown; layer: string; record_id: string }>;
  };
}

const vectors: Vector[] = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')).vectors as Vector[]) : [];

describe('resolver golden vectors', () => {
  it('exist and cover at least ten categories with every layer', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(30);
    const categories = new Set(vectors.map((vector) => vector.seed.subcategory_id));
    expect(categories.size).toBeGreaterThanOrEqual(10);
    const layers = new Set(vectors.flatMap((v) => Object.values(v.expected.effective).map((e) => e.layer)));
    expect([...layers].sort()).toEqual(['BASE', 'CATEGORY', 'DEPARTMENT', 'GLOBAL', 'SUBCATEGORY', 'TEMPLATE']);
  });

  it.each(vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const snapshot: RulesSnapshot = {
      app: vector.snapshot.app
        ? {
            contentProfile: vector.snapshot.app.content_profile,
            overrides: vector.snapshot.app.overrides,
            version: vector.snapshot.app.version,
          }
        : null,
      scopes: vector.snapshot.scopes.map((scope) => ({
        scope: scope.scope,
        scopeId: scope.scope_id,
        scopeName: null,
        contentProfile: scope.content_profile,
        overrides: scope.overrides,
        version: scope.version,
      })),
      templates: vector.snapshot.templates,
      instructionsVersion: vector.snapshot.instructions_version,
    };
    const seed = vector.seed;
    const response = explainRules({
      manifest: manifest(),
      deploymentProfile: vector.defaults.content_profile,
      snapshot,
      place: seed,
      target: { scope: 'subcategory', id: seed.subcategory_id!, name: seed.subcategory! },
    });
    const actual = Object.fromEntries(
      response.effective.map((item) => [
        item.key,
        { value: item.value, layer: item.origin.layer, record_id: item.origin.recordId },
      ])
    );
    expect(actual).toEqual(vector.expected.effective);
    expect(response.template ? `${response.template.id}@r${response.template.revision}` : '').toBe(
      vector.expected.template
    );
  });
});
