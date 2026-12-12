import type { LockingPool, Queryable } from '../lakebase-lock';

/**
 * Runs `work` only when this session gets the advisory lock `key` at once (`pg_try_advisory_lock`), so one app instance
 * at a time dispatches or reconciles; the others skip the turn. The lock is held on one connection and released on
 * the same one (a session lock belongs to the connection, not to the pool).
 */
export async function tryLocked<T>(
  pool: LockingPool,
  key: string,
  work: (client: Queryable) => Promise<T>
): Promise<{ locked: true; value: T } | { locked: false }> {
  const client = await pool.connect();
  try {
    const got = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    if (got.rows[0]?.locked !== true) return { locked: false };
    try {
      return { locked: true, value: await work(client) };
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}
