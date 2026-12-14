"""The job side of the work queue (design 4.5): claim items, report progress, finish with a failure code.

The app owns ``brickfill_app`` and fills ``work_item`` (one row per product of a request); this job only *updates* the
progress columns of those rows (state, stage, stage_at, credits_actual, tokens_*, error_*, started_at, finished_at,
job_run_id, run_id, attempt), inserts the items of the runs it selects itself (the daily batch and the operator's
``ean`` list) and writes its own run events to ``enrichment.run_event``. The partial unique index
``work_item_one_open_per_ean`` is what keeps one open item per product, so a retried insert is skipped, never doubled.

No Spark and no model/Firecrawl client is imported here: the module is tested with a fake connection and with a
throwaway Postgres, and nothing in it makes a paid call. Every state-changing method commits at once, so a crash
loses at most the step in flight and the app always sees the stage the product is at.
"""

from __future__ import annotations

import json
import math
import threading
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from typing import Any, TypeVar

from brickfill.failures import Failure, FailureCode, RunCancelled, classify_failure
from brickfill.identifiers import pg_identifier
from brickfill.lakebase import table_exists

T = TypeVar("T")

STAGES = ("SEARCH", "CAPTURE", "WRITE", "VERIFY", "IMAGES", "DONE")
FINAL_STATES = ("SUCCEEDED", "FAILED", "CANCELLED", "SKIPPED")
OPEN_STATES = ("CLAIMED", "RUNNING")
DEFAULT_JOB_MAX_PRODUCTS = 500
# credits a product costs when nothing finished yet to measure (docs/finops.md: 5-10)
DEFAULT_RESERVATION = 8
# An attempt adopts an open item of its Jobs run only when the item's heartbeat (stage_at) has not moved for this long:
# a live attempt moves it at the claim, at every stage and at the adoption, so two overlapping attempts never both take
# it. A retry that starts sooner adopts nothing and the app's reconciler closes the items once the Jobs run is over.
ADOPT_LEASE_SECONDS = 30
# job mode -> enrichment_request.source of the items the job inserts itself
REQUEST_SOURCES = {"scheduled": "DAILY_BATCH", "ean": "OPERATOR"}

# Keep the columns in step with 030_runs.sql (a test compares the two tables).
EVENT_TABLE = """CREATE TABLE IF NOT EXISTS {schema}.run_event (
  id BIGSERIAL PRIMARY KEY,
  run_id TEXT NOT NULL,
  job_run_id BIGINT,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  params JSONB NOT NULL DEFAULT '{{}}'::jsonb
)"""


def cap_eans(eans: Sequence[str], limit: int = DEFAULT_JOB_MAX_PRODUCTS) -> list[str]:
    """The ``ean`` job parameter's products, once each, at most ``limit``: above it is a hard error, so the operator
    path cannot bypass the limits and the budget by accident (the queue path never passes a list)."""
    unique = list(dict.fromkeys(eans))
    if len(unique) > limit:
        raise ValueError(
            f"The ean parameter lists {len(unique)} products; job_max_products allows at most {limit}. "
            "Split the list, or enqueue the products from the app."
        )
    return unique


@dataclass(frozen=True)
class Item:
    id: int
    ean: str
    request_id: int


@dataclass(frozen=True)
class Budget:
    """The calendar month's credits against ``app_limit.monthly_credit_budget`` (``limit`` None: no budget)."""

    limit: int | None
    spent: float
    exhausted: bool


def _is_connection_error(error: BaseException, connection: Any) -> bool:
    return type(error).__name__ in {"OperationalError", "InterfaceError"} or bool(getattr(connection, "closed", False))


class RunStore:
    """The statements of the run, on one Lakebase connection (reopened once if it drops) guarded by a lock: the
    products of a run are researched concurrently and report from several threads."""

    def __init__(
        self,
        connect: Callable[[], Any],
        *,
        app_schema: str = "brickfill_app",
        results_schema: str = "enrichment",
        timezone: str = "UTC",
    ) -> None:
        self._connect = connect
        self._connection: Any = None
        self._lock = threading.RLock()
        self.app = pg_identifier(app_schema)
        self.results = pg_identifier(results_schema)
        self.app_schema = app_schema
        self.results_schema = results_schema
        self.timezone = timezone

    # -- connection ---------------------------------------------------------------------------------------------

    def run(self, work: Callable[[Any], T]) -> T:
        """``work(connection)`` in one transaction (committed on success, rolled back on error)."""
        with self._lock:
            for attempt in (1, 2):
                if self._connection is None:
                    self._connection = self._connect()
                connection = self._connection
                try:
                    result = work(connection)
                    connection.commit()
                    return result
                except Exception as error:
                    with suppress(Exception):  # a dead connection cannot roll back; the retry reconnects
                        connection.rollback()
                    if attempt == 1 and _is_connection_error(error, connection):
                        self.close()
                        continue
                    raise
        raise AssertionError("unreachable")  # pragma: no cover

    def close(self) -> None:
        with self._lock:
            connection, self._connection = self._connection, None
        if connection is not None and hasattr(connection, "close"):
            with suppress(Exception):
                connection.close()

    # -- reads --------------------------------------------------------------------------------------------------

    def available(self) -> bool:
        """Whether the app has migrated the queue (``030_runs``): on a first deploy it has not."""
        return self.run(
            lambda c: (
                table_exists(c, self.app_schema, "work_item") and table_exists(c, self.app_schema, "enrichment_request")
            )
        )

    def budget(self) -> Budget:
        """The credits spent this calendar month against the monthly budget the admin set. No ``app_limit`` table, no
        row or no limit means no budget (the job then behaves as before the limits existed)."""

        def work(c: Any) -> Budget:
            if not table_exists(c, self.app_schema, "app_limit") or not table_exists(c, self.app_schema, "work_item"):
                return Budget(None, 0.0, False)
            row = c.execute(f"SELECT monthly_credit_budget FROM {self.app}.app_limit WHERE id = 1").fetchone()
            limit = row[0] if row else None
            if limit is None:
                return Budget(None, 0.0, False)
            spent = c.execute(
                f"SELECT COALESCE(SUM(credits_actual), 0) FROM {self.app}.work_item "
                "WHERE finished_at >= timezone(%s, date_trunc('month', timezone(%s, now())))",
                (self.timezone, self.timezone),
            ).fetchone()[0]
            return Budget(int(limit), float(spent or 0), float(spent or 0) >= int(limit))

        return self.run(work)

    def reservation(self) -> int:
        """Credits to reserve per product the job inserts itself: the median of the last 200 finished items, rounded
        up (design 4.2), or the documented default while there is no history."""

        def work(c: Any) -> int:
            row = c.execute(
                "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY credits_actual) FROM ("
                f"SELECT credits_actual FROM {self.app}.work_item WHERE state = 'SUCCEEDED' AND credits_actual IS NOT NULL "
                "ORDER BY finished_at DESC LIMIT 200) recent"
            ).fetchone()
            return math.ceil(row[0]) if row and row[0] is not None else DEFAULT_RESERVATION

        return self.run(work)

    # -- queue --------------------------------------------------------------------------------------------------

    def claim(self, *, job_run_id: int, run_id: str, max_products: int = 0) -> list[Item]:
        """Take the ``QUEUED`` items by ``(priority DESC, created_at)``, at most ``max_products`` (0: all). Rows another
        transaction holds are skipped (``FOR UPDATE SKIP LOCKED``) and an item the app asked to cancel is left alone."""
        statement = f"""
            WITH picked AS (
              SELECT id FROM {self.app}.work_item
              WHERE state = 'QUEUED' AND NOT cancel_requested
              ORDER BY priority DESC, created_at, id
              LIMIT %s
              FOR UPDATE SKIP LOCKED
            ), claimed AS (
              UPDATE {self.app}.work_item w
              SET state = 'CLAIMED', job_run_id = %s, run_id = %s, attempt = w.attempt + 1,
                  started_at = now(), stage_at = now()
              FROM picked WHERE w.id = picked.id
              RETURNING w.id, w.ean, w.request_id, w.priority, w.created_at
            )
            SELECT id, ean, request_id FROM claimed ORDER BY priority DESC, created_at, id"""
        rows = self.run(lambda c: c.execute(statement, (max_products or None, job_run_id, run_id)).fetchall())
        return [Item(int(row[0]), str(row[1]), int(row[2])) for row in rows]

    def adopt(self, *, job_run_id: int, run_id: str) -> list[Item]:
        """Take over the items an earlier attempt of the same Jobs run claimed and never finished (``CLAIMED`` or
        ``RUNNING`` under another ``run_id``): a retried task works on them instead of finding an empty queue and
        leaving them open for ever. An item whose cancellation was asked for is left to the app, which closes it.

        Exclusive: a row another attempt is adopting is skipped (``FOR UPDATE SKIP LOCKED``), and an item whose
        heartbeat moved within ``ADOPT_LEASE_SECONDS`` belongs to a live attempt and is left to it. The new ``run_id``
        makes the attempt the owner: every later write of the item checks it, so a superseded attempt cannot write."""
        statement = f"""
            WITH picked AS (
              SELECT id FROM {self.app}.work_item
              WHERE job_run_id = %s AND state IN ('CLAIMED', 'RUNNING') AND NOT cancel_requested
                AND run_id IS DISTINCT FROM %s
                AND (stage_at IS NULL OR stage_at < now() - make_interval(secs => %s))
              ORDER BY id
              FOR UPDATE SKIP LOCKED
            )
            UPDATE {self.app}.work_item w
            SET state = 'CLAIMED', run_id = %s, attempt = w.attempt + 1, stage_at = now()
            FROM picked WHERE w.id = picked.id
            RETURNING w.id, w.ean, w.request_id"""
        params = (job_run_id, run_id, ADOPT_LEASE_SECONDS, run_id)
        rows = self.run(lambda c: c.execute(statement, params).fetchall())
        return [Item(int(row[0]), str(row[1]), int(row[2])) for row in rows]

    def insert_claimed(
        self, eans: Sequence[str], *, source: str, job_run_id: int, run_id: str, collect_images: bool = True
    ) -> list[Item]:
        """The items of a run the job selects itself (daily batch, operator list), inserted already ``CLAIMED``. A
        product that already has an open item is skipped: the unique index decides, the open item is being handled."""
        if source not in REQUEST_SOURCES.values():
            raise ValueError(f"unknown request source {source!r}")
        if not eans:
            return []
        reserve = self.reservation()

        def work(c: Any) -> list[Item]:
            free = [
                row[0]
                for row in c.execute(
                    "SELECT e FROM unnest(%s::text[]) WITH ORDINALITY AS t(e, n) WHERE NOT EXISTS ("
                    f"SELECT 1 FROM {self.app}.work_item w WHERE w.ean = t.e AND w.state IN ('QUEUED', 'CLAIMED', 'RUNNING')"
                    ") ORDER BY n",
                    (list(eans),),
                ).fetchall()
            ]
            if not free:
                return []
            request_id = c.execute(
                f"INSERT INTO {self.app}.enrichment_request "
                "(run_id, product_eans, requested_by, requested_by_id, state, source, collect_images) "
                "VALUES (%s, %s, 'system', 'system', 'RUNNING', %s, %s) RETURNING id",
                (job_run_id, free, source, collect_images),
            ).fetchone()[0]
            rows = c.execute(
                f"INSERT INTO {self.app}.work_item "
                "(request_id, ean, state, reserved_credits, job_run_id, run_id, attempt, started_at, stage_at) "
                "SELECT %s, e, 'CLAIMED', %s, %s, %s, 1, now(), now() FROM unnest(%s::text[]) WITH ORDINALITY AS t(e, n) "
                "ORDER BY n ON CONFLICT DO NOTHING RETURNING id, ean, request_id",
                (request_id, reserve, job_run_id, run_id, free),
            ).fetchall()
            return [Item(int(row[0]), str(row[1]), int(row[2])) for row in rows]

        return self.run(work)

    def fail_queued(self, failure: Failure, limit: int | None = None) -> int:
        """End the ``QUEUED`` items that would have run (the first ``limit`` by claim order) with ``failure``: nothing
        else can start them this month, and leaving them queued would start a run every tick for nothing."""
        statement = f"""
            UPDATE {self.app}.work_item SET state = 'FAILED', error_code = %s, error_params = %s::jsonb,
                   stage_at = now(), finished_at = now()
            WHERE id IN (
              SELECT id FROM {self.app}.work_item WHERE state = 'QUEUED' AND NOT cancel_requested
              ORDER BY priority DESC, created_at, id LIMIT %s)"""
        params = (failure.code.code, json.dumps(failure.params), limit or None)
        return self.run(lambda c: c.execute(statement, params).rowcount)

    # -- progress -----------------------------------------------------------------------------------------------

    def checkpoint(self, item_id: int, stage: str, *, run_id: str) -> bool:
        """Move the item to ``stage`` (and refresh ``stage_at``, the heartbeat). True when the app asked to cancel it,
        when it is no longer open, or when another attempt (``run_id``) adopted it: in every case the caller must stop
        spending on this product."""
        if stage not in STAGES:
            raise ValueError(f"unknown stage {stage!r}; stages are {', '.join(STAGES)}")
        statement = (
            f"UPDATE {self.app}.work_item SET stage = %s, stage_at = now(), "
            "state = CASE WHEN state = 'CLAIMED' THEN 'RUNNING' ELSE state END "
            "WHERE id = %s AND run_id = %s AND state IN ('CLAIMED', 'RUNNING') RETURNING cancel_requested"
        )
        row = self.run(lambda c: c.execute(statement, (stage, item_id, run_id)).fetchone())
        return True if row is None else bool(row[0])

    def record_usage(self, item_id: int, *, run_id: str, credits: float, tokens_in: int, tokens_out: int) -> None:
        """The spend of the owning attempt (``run_id``); a superseded attempt's write matches no row."""
        statement = (
            f"UPDATE {self.app}.work_item SET credits_actual = %s, tokens_in = %s, tokens_out = %s "
            "WHERE id = %s AND run_id = %s"
        )
        self.run(lambda c: c.execute(statement, (credits, tokens_in, tokens_out, item_id, run_id)))

    def finish(
        self,
        item_id: int,
        state: str,
        *,
        run_id: str,
        failure: Failure | None = None,
        credits_actual: float | None = None,
        tokens_in: int | None = None,
        tokens_out: int | None = None,
    ) -> None:
        """End one open item of the owning attempt (``run_id``). Credits already spent stay in ``credits_actual`` (a
        cancelled product keeps them). A finished item, or one another attempt adopted, is never rewritten."""
        if state not in FINAL_STATES:
            raise ValueError(f"unknown final state {state!r}; states are {', '.join(FINAL_STATES)}")
        statement = (
            f"UPDATE {self.app}.work_item SET state = %s, stage = CASE WHEN %s = 'SUCCEEDED' THEN 'DONE' ELSE stage END, "
            "stage_at = now(), finished_at = now(), credits_actual = COALESCE(%s, credits_actual), "
            "tokens_in = COALESCE(%s, tokens_in), tokens_out = COALESCE(%s, tokens_out), "
            "error_code = %s, error_params = %s::jsonb WHERE id = %s AND run_id = %s AND state IN ('CLAIMED', 'RUNNING')"
        )
        params = (
            state,
            state,
            credits_actual,
            tokens_in,
            tokens_out,
            failure.code.code if failure else None,
            json.dumps(failure.params) if failure and failure.params else None,
            item_id,
            run_id,
        )
        self.run(lambda c: c.execute(statement, params))

    def complete_run(self, run_id: str) -> int:
        """The products of ``run_id`` still open succeed: their results are written and loaded."""
        statement = (
            f"UPDATE {self.app}.work_item SET state = 'SUCCEEDED', stage = 'DONE', stage_at = now(), finished_at = now() "
            "WHERE run_id = %s AND state IN ('CLAIMED', 'RUNNING')"
        )
        return self.run(lambda c: c.execute(statement, (run_id,)).rowcount)

    def fail_open(self, run_id: str, failure: Failure) -> int:
        """The products of ``run_id`` still open fail with ``failure`` (a step of the run failed as a whole)."""
        statement = (
            f"UPDATE {self.app}.work_item SET state = 'FAILED', error_code = %s, error_params = %s::jsonb, "
            "stage_at = now(), finished_at = now() WHERE run_id = %s AND state IN ('CLAIMED', 'RUNNING')"
        )
        params = (failure.code.code, json.dumps(failure.params), run_id)
        return self.run(lambda c: c.execute(statement, params).rowcount)

    # -- run events ---------------------------------------------------------------------------------------------

    def ensure_event_table(self) -> None:
        """Create ``enrichment.run_event`` when the app could not (its role cannot create in the job's schema)."""
        self.run(
            lambda c: (
                c.execute(f"CREATE SCHEMA IF NOT EXISTS {self.results}"),
                c.execute(EVENT_TABLE.format(schema=self.results)),
                c.execute(f"CREATE INDEX IF NOT EXISTS run_event_run_idx ON {self.results}.run_event (run_id, at)"),
            )
        )

    def event(
        self, kind: str, *, run_id: str, job_run_id: int | None = None, params: dict[str, Any] | None = None
    ) -> None:
        """One run-level fact for the unified log. Best effort: a missing log line never fails a run."""
        statement = (
            f"INSERT INTO {self.results}.run_event (run_id, job_run_id, kind, params) VALUES (%s, %s, %s, %s::jsonb)"
        )
        try:
            self.run(lambda c: c.execute(statement, (run_id, job_run_id, kind, json.dumps(params or {}))))
        except Exception as error:  # noqa: BLE001
            print(f"WARNING: run event {kind} not recorded: {type(error).__name__}")


@dataclass
class RunTracker:
    """What one run knows about its items; the research steps report to it. Products that are not tracked (an ean the
    run did not claim) are ignored, so the same code runs with or without a queue."""

    store: RunStore
    items: dict[str, Item]
    run_id: str
    job_run_id: int | None = None
    exhausted: Budget | None = None
    secrets: list[str] = field(default_factory=list)
    _usage: dict[str, dict[str, float]] = field(default_factory=dict)

    def add_secret(self, secret: str) -> None:
        """A value that must never reach ``error_params`` (the Firecrawl key)."""
        if secret:
            self.secrets.append(secret)

    def stage(self, ean: str, stage: str) -> None:
        item = self.items.get(ean)
        if item is not None and self.store.checkpoint(item.id, stage, run_id=self.run_id):
            raise RunCancelled(f"cancel requested for {ean} before {stage}")

    def usage(self, ean: str, *, credits: float = 0, input_tokens: int = 0, output_tokens: int = 0) -> None:
        item = self.items.get(ean)
        if item is None:
            return
        self._usage[ean] = {"credits": credits, "input_tokens": input_tokens, "output_tokens": output_tokens}
        self.store.record_usage(
            item.id, run_id=self.run_id, credits=credits, tokens_in=input_tokens, tokens_out=output_tokens
        )

    def _finish(self, ean: str, state: str, failure: Failure | None) -> None:
        item = self.items.get(ean)
        if item is None:
            return
        spent = self._usage.get(ean, {})
        self.store.finish(
            item.id,
            state,
            run_id=self.run_id,
            failure=failure,
            credits_actual=spent.get("credits"),
            tokens_in=spent.get("input_tokens"),
            tokens_out=spent.get("output_tokens"),
        )

    def _redacted(self, failure: Failure) -> Failure:
        message = failure.params.get("message")
        if not message or not self.secrets:
            return failure
        for secret in self.secrets:
            message = message.replace(secret, "***")
        return Failure(failure.code, {**failure.params, "message": message})

    def failed(self, ean: str, error: BaseException, *, model_check: bool = False) -> None:
        self._finish(ean, "FAILED", self._redacted(classify_failure(error, model_check=model_check)))

    def failed_with(self, ean: str, failure: Failure) -> None:
        self._finish(ean, "FAILED", failure)

    def cancelled(self, ean: str) -> None:
        self._finish(ean, "CANCELLED", Failure(FailureCode.RUN_CANCELLED))

    def fail_all(self, error: BaseException, model_check: bool = False) -> int:
        """A step of the whole run failed (the model check, a notebook cell): every open product fails with it."""
        return self.store.fail_open(self.run_id, self._redacted(classify_failure(error, model_check=model_check)))

    def complete(self) -> int:
        """The results of the run are written and loaded: the products still open succeed."""
        done = self.store.complete_run(self.run_id)
        self.store.event("FINISHED", run_id=self.run_id, job_run_id=self.job_run_id, params={"succeeded": done})
        return done

    @contextmanager
    def guard(self) -> Iterator[None]:
        """Whatever raises inside fails the products still open (with the error's code) and then propagates, so a crashed
        notebook never leaves items ``RUNNING`` for the app to wait on."""
        try:
            yield
        except BaseException as error:
            try:
                self.fail_all(error)
            except Exception as write_error:  # noqa: BLE001 - never hide the original failure behind a write failure
                print(f"WARNING: could not mark the open products failed: {type(write_error).__name__}")
            raise


def start_run(
    store: RunStore,
    *,
    source: str,
    job_run_id: int,
    run_id: str,
    max_products: int = 0,
    eans: Sequence[str] | Callable[[], Sequence[str]] = (),
    collect_images: bool = True,
) -> RunTracker:
    """Begin a run: check the monthly budget first, then claim (``queue``; a retry first adopts what its earlier attempt
    claimed) or insert (``scheduled``, ``ean``) its items.

    With the budget spent nothing is claimed or inserted (``tracker.exhausted`` is set) and the run ends before any paid
    call: in queue mode the items that would have run end ``FAILED(BUDGET_EXHAUSTED)`` (a retry is a new plan, never a
    hidden spend). ``eans`` may be a callable, evaluated only once the budget allows the run, so the selection reads
    nothing for a run that cannot start.
    """
    if source != "queue" and source not in REQUEST_SOURCES:
        raise ValueError(f"unknown run source {source!r}; use queue, scheduled or ean")
    try:
        store.ensure_event_table()
    except Exception as error:  # noqa: BLE001 - the log is secondary; a role without CREATE leaves it to the migration
        print(f"WARNING: run_event table not ensured: {type(error).__name__}")
    budget = store.budget()
    if budget.exhausted:
        failure = Failure(FailureCode.BUDGET_EXHAUSTED, {"limit": budget.limit, "spent": budget.spent})
        failed = store.fail_queued(failure, max_products or None) if source == "queue" else 0
        store.event(
            "BUDGET_EXHAUSTED",
            run_id=run_id,
            job_run_id=job_run_id,
            params={
                "code": "BUDGET_EXHAUSTED",
                "source": source,
                "limit": budget.limit,
                "spent": budget.spent,
                "failed": failed,
            },
        )
        return RunTracker(store, {}, run_id, job_run_id, exhausted=budget)
    if source == "queue":
        # a retried task first takes back what its earlier attempt claimed; those items count against the cap
        items = store.adopt(job_run_id=job_run_id, run_id=run_id)
        if not max_products or len(items) < max_products:
            items += store.claim(
                job_run_id=job_run_id, run_id=run_id, max_products=max_products - len(items) if max_products else 0
            )
    else:
        selected = list(eans() if callable(eans) else eans)
        items = store.insert_claimed(
            selected,
            source=REQUEST_SOURCES[source],
            job_run_id=job_run_id,
            run_id=run_id,
            collect_images=collect_images,
        )
    store.event("STARTED", run_id=run_id, job_run_id=job_run_id, params={"source": source, "products": len(items)})
    return RunTracker(store, {item.ean: item for item in items}, run_id, job_run_id)
