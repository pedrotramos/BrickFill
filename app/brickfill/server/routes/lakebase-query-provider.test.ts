import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadLakebaseQueries } from '../lakebase-queries';
import type { WorkflowTables } from '../workflow';
import { createQueryProvider } from './lakebase-query-routes';

const directory = join(__dirname, '..', '..', 'config', 'lakebase-queries');
const schemas = { serving: '"brickfill_serving"', results: '"enrichment"', app: '"brickfill_app"' };
const load = (tables: WorkflowTables) => loadLakebaseQueries(directory, schemas, tables);
const BOTH: WorkflowTables = { workItem: true, publication: true };
const STAND_IN = 'WHERE FALSE';

/** A probe the test settles by hand, so requests can arrive while it is pending. */
function pendingProbe() {
  let settle!: (value: WorkflowTables) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<WorkflowTables>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}
const detail = (queries: Map<string, { text: string }>) => queries.get('product_detail')!.text;

describe('the compiled catalog queries follow the workflow tables', () => {
  it('runs no stand-in SQL for any request that arrives while the first probe is pending', async () => {
    const probe = pendingProbe();
    const probeFn = vi.fn(() => probe.promise);
    const provider = createQueryProvider({ load, probe: probeFn });
    const first = provider();
    const second = provider(); // the race: arrives before the probe answered
    probe.settle(BOTH);
    const [a, b] = await Promise.all([first, second]);
    expect(probeFn).toHaveBeenCalledTimes(1);
    for (const queries of [a, b]) {
      expect(detail(queries)).not.toContain(STAND_IN);
      expect(detail(queries)).toContain('"brickfill_app".work_item');
    }
  });

  it('stops probing once both tables exist', async () => {
    const probeFn = vi.fn(() => Promise.resolve(BOTH));
    const provider = createQueryProvider({ load, probe: probeFn });
    await provider();
    await provider();
    await provider();
    expect(probeFn).toHaveBeenCalledTimes(1);
  });

  it('keeps the stand-ins while a table is missing and asks again only after the throttle', async () => {
    let now = 1_000;
    const probeFn = vi.fn(() => Promise.resolve({ workItem: false, publication: false }));
    const provider = createQueryProvider({ load, probe: probeFn, now: () => now, retryMs: 30_000 });
    expect(detail(await provider())).toContain(STAND_IN);
    now += 29_000;
    await provider();
    expect(probeFn).toHaveBeenCalledTimes(1);
    now += 2_000;
    await provider();
    expect(probeFn).toHaveBeenCalledTimes(2);
  });

  it('serves the stand-ins when the probe fails, without caching the failure: the next request probes again', async () => {
    const attempts = [Promise.reject(new Error('connection reset')), Promise.resolve(BOTH)];
    const probeFn = vi.fn(() => attempts.shift()!);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = createQueryProvider({ load, probe: probeFn, now: () => 5 });
    expect(detail(await provider())).toContain(STAND_IN);
    expect(detail(await provider())).not.toContain(STAND_IN);
    expect(probeFn).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it('lets the requests that were waiting on a failed probe fall back together', async () => {
    const probe = pendingProbe();
    const probeFn = vi.fn(() => probe.promise);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = createQueryProvider({ load, probe: probeFn });
    const requests = [provider(), provider()];
    probe.fail(new Error('boom'));
    for (const queries of await Promise.all(requests)) expect(detail(queries)).toContain(STAND_IN);
    expect(probeFn).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });
});
