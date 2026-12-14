import type { Queryable } from '../lakebase-lock';

/**
 * `batch.enabled` (design 4.8): the workspace switch of guarded batch approval, the override `batch_enabled` of the
 * global settings row. Off unless it is the boolean `true`; any failure to read it turns it off.
 */
export interface BatchFlag {
  /** The last value read, for the places that cannot wait (the capability of a reviewer). Refreshes in the background. */
  enabled(): boolean;
  /** Reads it now and remembers it. */
  refresh(): Promise<boolean>;
  /** The remembered value while it is fresh, a new read after its time to live. */
  current(): Promise<boolean>;
}

const TTL_MS = 5_000;

export function createBatchFlag(
  db: Queryable,
  schema: string,
  options: { ttlMs?: number; now?: () => number } = {}
): BatchFlag {
  const ttl = options.ttlMs ?? TTL_MS;
  const now = options.now ?? Date.now;
  let value = false;
  let readAt: number | undefined;
  let inFlight: Promise<boolean> | undefined;

  const refresh = (): Promise<boolean> => {
    inFlight ??= (async () => {
      try {
        const found = await db.query(`SELECT overrides FROM ${schema}.app_settings WHERE id = 1`);
        const overrides = found.rows[0]?.overrides;
        value =
          typeof overrides === 'object' &&
          overrides !== null &&
          (overrides as Record<string, unknown>).batch_enabled === true;
      } catch {
        value = false;
      }
      readAt = now();
      return value;
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  return {
    enabled() {
      if (readAt === undefined || now() - readAt >= ttl) void refresh();
      return value;
    },
    refresh,
    async current() {
      return readAt !== undefined && now() - readAt < ttl ? value : refresh();
    },
  };
}
