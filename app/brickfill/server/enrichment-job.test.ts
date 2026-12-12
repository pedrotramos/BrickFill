import { describe, expect, it } from 'vitest';
import type { WorkspaceClient } from '@databricks/sdk-experimental';
import {
  DEFAULT_MAX_PRODUCTS,
  isActive,
  isDispatchEnabled,
  jobParameters,
  parseEnrichmentEans,
  queueJobParameters,
  readEnrichmentConfig,
  runState,
  sdkJobRunner,
} from './enrichment-job';
import { readPublicConfig } from './app-config';

describe('readEnrichmentConfig', () => {
  it('is off without a job id, and "none" counts as unset', () => {
    expect(readEnrichmentConfig({}).jobId).toBeNull();
    expect(readEnrichmentConfig({ ENRICHMENT_JOB_ID: 'none' }).jobId).toBeNull();
    expect(readEnrichmentConfig({ ENRICHMENT_JOB_ID: 'abc' }).jobId).toBeNull();
  });

  it('reads the job id and the limit, falling back on a bad limit', () => {
    expect(readEnrichmentConfig({ ENRICHMENT_JOB_ID: '123' })).toEqual({
      jobId: 123,
      maxProducts: DEFAULT_MAX_PRODUCTS,
    });
    expect(readEnrichmentConfig({ ENRICHMENT_JOB_ID: '1', ENRICHMENT_MAX_PRODUCTS: '10' }).maxProducts).toBe(10);
    expect(readEnrichmentConfig({ ENRICHMENT_MAX_PRODUCTS: '0' }).maxProducts).toBe(DEFAULT_MAX_PRODUCTS);
    expect(readEnrichmentConfig({ ENRICHMENT_MAX_PRODUCTS: '999999' }).maxProducts).toBe(500);
  });

  it('is exposed to the client through the public config', () => {
    expect(readPublicConfig({}).enrichment).toEqual({ enabled: false, maxProducts: DEFAULT_MAX_PRODUCTS });
    expect(readPublicConfig({ ENRICHMENT_JOB_ID: '7', ENRICHMENT_MAX_PRODUCTS: '5' }).enrichment).toEqual({
      enabled: true,
      maxProducts: 5,
    });
  });
});

describe('parseEnrichmentEans', () => {
  it('keeps the GTINs in order, without repeats', () => {
    expect(parseEnrichmentEans(['7891129194137', '7891129194137', '7898357410015'], 5)).toEqual({
      ok: true,
      eans: ['7891129194137', '7898357410015'],
    });
  });

  it('refuses an empty list, a non-list and anything that is not a GTIN', () => {
    for (const input of [[], 'x', null, ['789112919413x'], [123], ['7891129194137', '']]) {
      expect(parseEnrichmentEans(input, 5)).toEqual({ ok: false, code: 'INVALID_EAN' });
    }
  });

  it('refuses more products than the limit', () => {
    expect(parseEnrichmentEans(['11111111', '22222222', '33333333'], 2)).toEqual({
      ok: false,
      code: 'ENRICHMENT_TOO_MANY',
    });
  });
});

describe('job run', () => {
  it('passes the GTINs the way the job reads them (the ean parameter, separated by ;)', () => {
    expect(jobParameters(['11111111', '22222222'])).toEqual({ ean: '11111111;22222222' });
  });

  it('reduces the Jobs API states to four', () => {
    expect(runState('QUEUED', undefined)).toBe('QUEUED');
    expect(runState('PENDING', undefined)).toBe('QUEUED');
    expect(runState('RUNNING', undefined)).toBe('RUNNING');
    expect(runState('TERMINATED', 'SUCCESS')).toBe('SUCCEEDED');
    expect(runState('TERMINATED', 'FAILED')).toBe('FAILED');
    expect(runState('INTERNAL_ERROR', undefined)).toBe('FAILED');
    expect(isActive('RUNNING') && isActive('QUEUED') && !isActive('SUCCEEDED') && !isActive('FAILED')).toBe(true);
  });
});

describe('queue runs (BE-7)', () => {
  it('starts a queue run with source=queue and the cap, and never an ean list', () => {
    expect(queueJobParameters({ jobId: 1, maxProducts: 25 })).toEqual({ source: 'queue', max_products: '25' });
  });

  it('ENRICHMENT_DISPATCH=off (any case, with spaces) turns the dispatcher off; anything else leaves it on', () => {
    expect(isDispatchEnabled({ ENRICHMENT_DISPATCH: 'off' })).toBe(false);
    expect(isDispatchEnabled({ ENRICHMENT_DISPATCH: ' OFF ' })).toBe(false);
    expect(isDispatchEnabled({ ENRICHMENT_DISPATCH: 'on' })).toBe(true);
    expect(isDispatchEnabled({ ENRICHMENT_DISPATCH: 'none' })).toBe(true);
    expect(isDispatchEnabled({})).toBe(true);
  });

  it('the SDK runner lists the active runs of the job and cancels a run, without any real call', async () => {
    const seen: Record<string, unknown>[] = [];
    const client = {
      jobs: {
        listRuns: (request: Record<string, unknown>) => {
          seen.push(request);
          return (async function* () {
            yield { run_id: 11 };
            yield { run_id: 12 };
            yield {};
          })();
        },
        cancelRun: async (request: Record<string, unknown>) => {
          seen.push(request);
          return {};
        },
      },
    } as unknown as WorkspaceClient;
    const runner = sdkJobRunner(client);
    expect(await runner.active(55)).toEqual([11, 12]);
    await runner.cancel(11);
    expect(seen).toEqual([{ job_id: 55, active_only: true }, { run_id: 11 }]);
  });
});
