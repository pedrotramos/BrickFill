import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { routeSteps, type RegistryContext } from '../routes/registry';
import { recordingAppkit, type RecordedRoute } from '../authz/test-harness';

/**
 * Approval integrity (design 4.8): no endpoint approves a list of products outside the guarded batch path. A grep over
 * the server sources, and a look at every route the registry registers, so a new shortcut cannot appear unnoticed.
 */
const SERVER = join(__dirname, '..');

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}
// the fixture seed (dev/) is not a route: it only loads sample data in local development
const files = sources(SERVER)
  .filter((path) => !relative(SERVER, path).startsWith('dev/'))
  .map((path) => ({
    path: relative(SERVER, path),
    text: readFileSync(path, 'utf8'),
  }));
const inBatch = (path: string) => path.startsWith('batch/') || path === 'routes/batch-routes.ts';

describe('no approval outside the guarded path', () => {
  it('only the single-product review route and the batch module write a decision', () => {
    const writers = files
      .filter((file) => /(INSERT INTO|UPDATE)\s+\$\{[\w.]+\}\.product_review/.test(file.text))
      .map((file) => file.path)
      .sort();
    // review-common reopens an approval (APPROVED -> IN_REVIEW); review-routes decides one product
    expect(writers.filter((path) => !inBatch(path))).toEqual(['routes/review-common.ts', 'routes/review-routes.ts']);
    expect(writers.some(inBatch)).toBe(true);
  });

  it("only the batch module stamps decided_via = 'BATCH'", () => {
    const stamping = files.filter((file) => /['"]BATCH['"]/.test(file.text) && /decided_via/.test(file.text));
    expect(stamping.length).toBeGreaterThan(0);
    expect(stamping.filter((file) => !inBatch(file.path)).map((file) => file.path)).toEqual([]);
  });

  it('the single-product decision route takes no list of products', () => {
    const review = files.find((file) => file.path === 'routes/review-routes.ts')!.text;
    expect(review).not.toMatch(/z\.array\(/);
    expect(review).not.toMatch(/\beans\b/);
  });

  it('every other route that decides a product is per product, never a list', () => {
    for (const file of files.filter((f) => f.path.startsWith('routes/') && !inBatch(f.path))) {
      expect(file.text, file.path).not.toMatch(/app\.(put|post|patch)\(\s*['"`][^'"`]*(approve|bulk)[^'"`]*['"`]/i);
    }
  });

  it('approving needs the batch guards: the batch module reads the same blockers as the single approval', () => {
    const batch = files
      .filter((file) => inBatch(file.path))
      .map((file) => file.text)
      .join('\n');
    expect(batch).toMatch(/computeBlockers/);
    expect(batch).toMatch(/withLock/);
    expect(batch).toMatch(/productKey/);
  });

  it('registers one batch route set, each behind the review.batch capability, and nothing else named batch/bulk', async () => {
    const lakebase = {
      query: async () => ({ rows: [] }),
      pool: {
        query: async () => ({ rows: [] }),
        connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
      },
    };
    const found: RecordedRoute[] = [];
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      for (const step of routeSteps) {
        const { appkit, routes } = recordingAppkit(lakebase);
        await step.run({ appkit, manualEvidenceRoot: undefined } as unknown as RegistryContext);
        found.push(...routes.map((route) => ({ ...route, step: step.name }) as RecordedRoute & { step: string }));
      }
    } finally {
      process.env.NODE_ENV = previous;
    }
    const risky = found.filter((route) => /batch|bulk|approve/i.test(route.path));
    expect(risky.map((route) => `${route.method.toUpperCase()} ${route.path}`).sort()).toEqual([
      'GET /api/review/batch/:id',
      'GET /api/review/batch/eligibility',
      'POST /api/review/batch',
      'POST /api/review/batch/:id/cancel',
      'POST /api/review/batch/:id/release',
      'PUT /api/review/batch/:id/sample/:ean',
    ]);
    for (const route of risky) expect(route.handlers[0]?.capability, route.path).toBe('review.batch');
    expect(risky.every((route) => (route as RecordedRoute & { step: string }).step === 'batch')).toBe(true);
  });
});
