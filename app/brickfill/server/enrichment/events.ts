import type { Queryable } from '../lakebase-lock';

/**
 * Brings the unified event log up to date at app start (design 4.6). The log has its run branch only when
 * `enrichment.run_event` exists when the view is built; the job creates that table when its first run starts, which can
 * be after the migration ran, so the app rebuilds the view at every start. Never fails the start: without the function
 * (an older schema) or the privilege the log simply keeps the branches it has.
 */
export async function refreshEventLog(db: Queryable, appSchema: string): Promise<void> {
  try {
    const found = await db.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [
      `${appSchema}.refresh_event_log()`,
    ]);
    if (found.rows[0]?.present === true) await db.query(`SELECT ${appSchema}.refresh_event_log()`);
  } catch (error) {
    console.error('[enrichment] could not refresh the event log', (error as Error).message);
  }
}
