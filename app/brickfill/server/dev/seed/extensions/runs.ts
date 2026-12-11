import type { CoreDataset } from '../dataset';
import type { Layer } from '../layers';
import { insertRows } from '../sql';

const REVIEWER = 'rui.requester@fixture.example';
const REQUESTER_ID = 'fixture-user-2';

type ItemState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export function runRows(core: CoreDataset) {
  const { failedRun, states } = core.showcase;
  const lastPhones = core.showcase.batch.eligible.slice(-3);
  const requests = [
    // finished earlier: two products failed, with two different codes
    {
      key: 'finished',
      run_id: 9000,
      product_eans: [failedRun.blankScreenshot, failedRun.noSources, ...failedRun.succeeded],
      requested_by: REVIEWER,
      requested_by_id: REQUESTER_ID,
      requested_at: '2026-12-02T09:00:00Z',
      state: 'SUCCEEDED',
      finished_at: '2026-12-02T10:10:00Z',
    },
    // running now: its most advanced product is at stage 3 of 4 (SEARCH, CAPTURE, WRITE, VERIFY)
    {
      key: 'open',
      run_id: 9001,
      product_eans: [...states.ENRICHING, ...lastPhones],
      requested_by: REVIEWER,
      requested_by_id: REQUESTER_ID,
      requested_at: '2026-12-09T09:00:00Z',
      state: 'RUNNING',
      finished_at: null,
    },
  ];
  const item = (
    request_key: string,
    ean: string,
    state: ItemState,
    stage: string,
    extra: Record<string, unknown> = {}
  ) => ({
    request_key,
    ean,
    priority: 0,
    state,
    stage,
    reserved_credits: 8,
    attempt: 1,
    error_code: null,
    ...extra,
  });
  const items = [
    item('finished', failedRun.blankScreenshot, 'FAILED', 'CAPTURE', {
      error_code: 'BLANK_SCREENSHOT',
      credits_actual: 4,
      created_at: '2026-12-02T09:00:00Z',
      finished_at: '2026-12-02T09:20:00Z',
    }),
    item('finished', failedRun.noSources, 'FAILED', 'SEARCH', {
      error_code: 'NO_SOURCES_FOUND',
      credits_actual: 2,
      created_at: '2026-12-02T09:00:00Z',
      finished_at: '2026-12-02T09:30:00Z',
    }),
    ...failedRun.succeeded.map((ean) =>
      item('finished', ean, 'SUCCEEDED', 'DONE', {
        credits_actual: 8,
        created_at: '2026-12-02T09:00:00Z',
        finished_at: '2026-12-02T10:10:00Z',
      })
    ),
    ...states.ENRICHING.map((ean) =>
      item('open', ean, 'RUNNING', 'WRITE', {
        created_at: '2026-12-09T09:00:00Z',
        started_at: '2026-12-09T09:05:00Z',
        stage_at: '2026-12-09T09:41:00Z',
      })
    ),
    ...lastPhones.map((ean) =>
      item('open', ean, 'SUCCEEDED', 'DONE', {
        credits_actual: 8,
        created_at: '2026-12-09T09:00:00Z',
        finished_at: '2026-12-09T09:30:00Z',
      })
    ),
  ];
  return { requests, items };
}

/** A run in progress and a finished one with failures. Needs `enrichment_request` and `work_item` (BE-6). */
export const runsLayer = (core: CoreDataset): Layer => ({
  id: 'runs',
  description: 'a run at stage 3 of 4 and a finished run with failures of two codes',
  requires: [
    { schema: 'app', table: 'enrichment_request' },
    { schema: 'app', table: 'work_item' },
  ],
  async apply(db, { schemas }) {
    const rows = runRows(core);
    const ids = new Map<string, number>();
    for (const { key, ...request } of rows.requests) {
      const columns = Object.keys(request);
      const result = await db.query(
        `INSERT INTO ${schemas.app.sql}.enrichment_request (${columns.join(', ')})
         VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING id`,
        columns.map((column) => request[column as keyof typeof request])
      );
      ids.set(key, Number(result.rows[0]!.id));
    }
    await insertRows(
      db,
      `${schemas.app.sql}.work_item`,
      rows.items.map(({ request_key, ...item }) => ({ ...item, request_id: ids.get(request_key) })),
      // one column list for every row: insertRows uses the first row's keys, so fill the optional ones
      [
        'request_id',
        'ean',
        'priority',
        'state',
        'stage',
        'reserved_credits',
        'credits_actual',
        'attempt',
        'error_code',
        'created_at',
        'started_at',
        'stage_at',
        'finished_at',
      ]
    );
  },
});
