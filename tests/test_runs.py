"""Job-side runs, progress and failure registry (design 4.5, task BE-6).

Two kinds of test. The ones with a fake connection pin the SQL the job sends and the order of its steps (no database).
The ones marked ``pg`` run against the throwaway Postgres of ``pg_support`` (BRICKFILL_TEST_PG=1 plus the discrete
BRICKFILL_TEST_PG_* variables, design Errata E1) and check the behavior itself: the claim order, SKIP LOCKED, the
partial unique index, the budget, the event log. Nothing here calls Firecrawl or a model, and nothing reaches Databricks.
"""

from __future__ import annotations

import sys
import threading
import types
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pg_support
import pytest
from network_denial import NetworkDenied, deny_network  # noqa: F401 - the autouse guard applies to this module

from brickfill import runs
from brickfill.failures import Failure, FailureCode, RunCancelled
from brickfill.runs import Item, RunStore, RunTracker, cap_eans, start_run

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "app" / "brickfill" / "server" / "migrations" / "030_runs.sql"
NOW = datetime.now(UTC)


# --- fake connection -------------------------------------------------------------------------------------------


class FakeResult:
    def __init__(self, rows: list[tuple]) -> None:
        self.rows = rows
        self.rowcount = len(rows)

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return list(self.rows)


class FakeConnection:
    """Records every statement; ``answers`` maps a substring of the SQL to the rows it returns (first match wins)."""

    def __init__(self, answers: dict[str, list[tuple]] | None = None) -> None:
        self.answers = answers or {}
        self.calls: list[tuple[str, Any]] = []
        self.commits = 0
        self.rollbacks = 0

    def execute(self, sql: str, params: Any = None) -> FakeResult:
        self.calls.append((" ".join(sql.split()), params))
        for needle, rows in self.answers.items():
            if needle in sql:
                return FakeResult(rows)
        return FakeResult([])

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1

    def sql(self) -> list[str]:
        return [sql for sql, _ in self.calls]

    def mentions(self, text: str) -> bool:
        return any(text in sql for sql in self.sql())


def store_with(connection: FakeConnection, **kwargs: Any) -> RunStore:
    return RunStore(lambda: connection, **kwargs)


# --- constants and the cap -------------------------------------------------------------------------------------


def test_stage_names_are_exactly_the_design_ones():
    assert runs.STAGES == ("SEARCH", "CAPTURE", "WRITE", "VERIFY", "IMAGES", "DONE")


def test_the_default_cap_is_500():
    assert runs.DEFAULT_JOB_MAX_PRODUCTS == 500


def test_cap_eans_keeps_a_list_at_the_limit_and_drops_repetitions():
    eans = [f"789{n:010d}" for n in range(500)]
    assert cap_eans(eans + eans[:10]) == eans


def test_cap_eans_is_a_hard_error_above_the_limit_and_names_the_parameter():
    eans = [f"789{n:010d}" for n in range(501)]
    with pytest.raises(ValueError, match="job_max_products"):
        cap_eans(eans)
    with pytest.raises(ValueError, match="job_max_products"):
        cap_eans(eans[:3], limit=2)


def test_cap_eans_of_nothing_is_nothing():
    assert cap_eans([]) == []


# --- SQL shape (fake connection) -------------------------------------------------------------------------------


def test_claim_picks_queued_items_by_priority_then_age_and_skips_locked_rows():
    connection = FakeConnection({"SKIP LOCKED": [(7, "7891", 3), (8, "7892", 3)]})
    items = store_with(connection, app_schema="bf_app").claim(job_run_id=55, run_id="run-1", max_products=2)
    assert items == [Item(7, "7891", 3), Item(8, "7892", 3)]
    statement = next(sql for sql in connection.sql() if "SKIP LOCKED" in sql)
    assert "FOR UPDATE SKIP LOCKED" in statement
    assert "ORDER BY priority DESC, created_at" in statement
    assert "state = 'QUEUED'" in statement and "NOT cancel_requested" in statement
    assert '"bf_app".work_item' in statement
    assert "state = 'CLAIMED'" in statement
    params = next(p for sql, p in connection.calls if "SKIP LOCKED" in sql)
    assert 2 in params and 55 in params and "run-1" in params
    assert connection.commits >= 1


def test_claim_without_a_cap_has_no_limit():
    connection = FakeConnection()
    store_with(connection).claim(job_run_id=1, run_id="r", max_products=0)
    params = next(p for sql, p in connection.calls if "SKIP LOCKED" in sql)
    assert None in params  # LIMIT NULL is no limit


def test_a_checkpoint_writes_the_stage_and_heartbeat_and_reads_the_cancel_flag():
    connection = FakeConnection({"cancel_requested": [(False,)]})
    cancelled = store_with(connection).checkpoint(7, "CAPTURE", run_id="r")
    assert cancelled is False
    statement = next(sql for sql in connection.sql() if "stage_at" in sql)
    assert (
        "SET stage = %s" in statement and "stage_at = now()" in statement and "RETURNING cancel_requested" in statement
    )
    assert connection.commits == 1


def test_a_checkpoint_with_an_unknown_stage_is_refused_before_any_statement():
    connection = FakeConnection()
    with pytest.raises(ValueError, match="stage"):
        store_with(connection).checkpoint(7, "SCRAPE", run_id="r")
    assert connection.calls == []


def test_a_reserved_word_or_quote_in_a_schema_name_is_refused():
    with pytest.raises(ValueError):
        RunStore(lambda: FakeConnection(), app_schema='x"; DROP SCHEMA y; --')


def test_finish_writes_the_outcome_columns_of_the_item_only():
    connection = FakeConnection()
    store_with(connection).finish(
        7,
        "FAILED",
        run_id="r",
        failure=Failure(FailureCode.BLANK_SCREENSHOT, {"status": 200}),
        credits_actual=3,
        tokens_in=100,
        tokens_out=20,
    )
    statement = next(sql for sql in connection.sql() if "UPDATE" in sql)
    for column in (
        "state",
        "stage_at",
        "finished_at",
        "credits_actual",
        "tokens_in",
        "tokens_out",
        "error_code",
        "error_params",
    ):
        assert column in statement
    for forbidden in ("priority", "reserved_credits", "cancel_requested =", "request_id =", "ean ="):
        assert forbidden not in statement.split("WHERE")[0]
    params = next(p for sql, p in connection.calls if "UPDATE" in sql)
    assert "BLANK_SCREENSHOT" in params
    assert connection.commits == 1


def test_finish_refuses_a_state_outside_the_machine():
    with pytest.raises(ValueError, match="state"):
        store_with(FakeConnection()).finish(7, "DONE", run_id="r")


# --- the budget (fake connection) ------------------------------------------------------------------------------


def _budget_answers(limit: int | None, spent: float) -> dict[str, list[tuple]]:
    return {
        "information_schema.tables": [(1,)],
        "monthly_credit_budget": [(limit,)] if limit is not None else [(None,)],
        "SUM(credits_actual)": [(spent,)],
    }


def test_the_budget_is_exhausted_when_the_month_spent_reaches_the_limit():
    budget = store_with(FakeConnection(_budget_answers(100, 100))).budget()
    assert budget.exhausted and budget.limit == 100 and budget.spent == 100


def test_the_budget_has_room_below_the_limit_and_without_a_limit():
    assert not store_with(FakeConnection(_budget_answers(100, 99.5))).budget().exhausted
    assert not store_with(FakeConnection(_budget_answers(None, 10**6))).budget().exhausted


def test_a_missing_app_limit_table_means_no_budget():
    connection = FakeConnection()  # information_schema answers no row: the table does not exist yet
    budget = store_with(connection).budget()
    assert not budget.exhausted and budget.limit is None
    assert not connection.mentions("SUM(credits_actual)")


def test_an_exhausted_budget_ends_a_queue_run_before_claiming_anything():
    connection = FakeConnection(_budget_answers(100, 120))
    tracker = start_run(store_with(connection), source="queue", job_run_id=9, run_id="r1", max_products=5)
    assert tracker.exhausted is not None and tracker.items == {}
    assert not connection.mentions("SKIP LOCKED")
    assert not connection.mentions("state = 'CLAIMED'")
    # the queued items that would have run end FAILED(BUDGET_EXHAUSTED), and the run records why
    failed = [p for sql, p in connection.calls if "UPDATE" in sql and "QUEUED" in sql]
    assert failed and any("BUDGET_EXHAUSTED" in p for p in failed)
    assert connection.mentions("run_event")


def test_an_exhausted_budget_inserts_no_scheduled_batch_items():
    connection = FakeConnection(_budget_answers(100, 100))
    tracker = start_run(store_with(connection), source="scheduled", job_run_id=9, run_id="r1", eans=["7891234567895"])
    assert tracker.exhausted is not None and tracker.items == {}
    assert not connection.mentions("INSERT INTO") or not any(
        "work_item" in sql and sql.startswith("INSERT") for sql in connection.sql()
    )


# --- the tracker (fake connection) -----------------------------------------------------------------------------


def _tracker(connection: FakeConnection) -> RunTracker:
    store = store_with(connection)
    return RunTracker(store, {"7891": Item(7, "7891", 3)}, run_id="r1", job_run_id=9)


def test_a_stage_checkpoint_raises_run_cancelled_when_the_app_asked_to_cancel():
    connection = FakeConnection({"RETURNING cancel_requested": [(True,)]})
    tracker = _tracker(connection)
    with pytest.raises(RunCancelled):
        tracker.stage("7891", "CAPTURE")


def test_a_cancelled_product_ends_cancelled_with_run_cancelled_and_keeps_its_credits():
    connection = FakeConnection()
    tracker = _tracker(connection)
    tracker.usage("7891", credits=4, input_tokens=10, output_tokens=2)
    tracker.cancelled("7891")
    params = next(p for sql, p in connection.calls if "UPDATE" in sql and "finished_at" in sql)
    assert "CANCELLED" in params and "RUN_CANCELLED" in params and 4 in params


def test_a_failed_product_stores_the_classified_code():
    connection = FakeConnection()
    _tracker(connection).failed("7891", RuntimeError("the page answered HTTP 403 (https://x.example)"))
    params = next(p for sql, p in connection.calls if "UPDATE" in sql and "finished_at" in sql)
    assert "FAILED" in params and "SOURCE_BLOCKED" in params


def test_the_guard_fails_what_is_still_open_and_reraises():
    connection = FakeConnection()
    tracker = _tracker(connection)
    with pytest.raises(RuntimeError), tracker.guard():
        raise RuntimeError("boom")
    assert connection.mentions("run_id = %s")
    assert any("JOB_FAILED" in p for sql, p in connection.calls if "UPDATE" in sql and p)


def test_an_unknown_ean_is_ignored_by_the_tracker():
    connection = FakeConnection()
    _tracker(connection).stage("0000000000000", "SEARCH")
    assert connection.calls == []


# --- throwaway Postgres ----------------------------------------------------------------------------------------


@pytest.fixture
def db():
    with pg_support.database() as (connection, schemas):
        connection.execute(pg_support._migration("030_runs.sql", schemas))
        connection.execute(
            f"""CREATE TABLE "{schemas.app}".app_limit (
                id SMALLINT PRIMARY KEY CHECK (id = 1), default_daily_product_limit INT, monthly_credit_budget INT,
                alert_percent SMALLINT NOT NULL DEFAULT 80, default_roles TEXT[] NOT NULL DEFAULT '{{REVIEWER,REQUESTER}}',
                version INT NOT NULL DEFAULT 1, updated_by TEXT NOT NULL DEFAULT 't', updated_at TIMESTAMPTZ NOT NULL DEFAULT now())"""
        )
        yield connection, schemas


def make_store(connection, schemas) -> RunStore:
    return RunStore(lambda: connection, app_schema=schemas.app, results_schema=schemas.results)


_ean = iter(range(10**6))


def request(connection, schemas, *, source="USER", state="QUEUED") -> int:
    return connection.execute(
        f"""INSERT INTO "{schemas.app}".enrichment_request (run_id, product_eans, requested_by, requested_by_id, source, state)
            VALUES (NULL, '{{}}', 'ana@example.com', 'u1', %s, %s) RETURNING id""",
        (source, state),
    ).fetchone()[0]


def item(
    connection, schemas, request_id, *, priority=0, age_hours=0, state="QUEUED", ean=None, cancel=False
) -> tuple[int, str]:
    ean = ean or f"789{next(_ean):010d}"
    created = NOW - timedelta(hours=age_hours)
    row = connection.execute(
        f"""INSERT INTO "{schemas.app}".work_item (request_id, ean, priority, state, created_at, cancel_requested)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
        (request_id, ean, priority, state, created, cancel),
    ).fetchone()
    return row[0], ean


def work(connection, schemas, item_id) -> dict[str, Any]:
    cursor = connection.execute(f'SELECT * FROM "{schemas.app}".work_item WHERE id = %s', (item_id,))
    names = [column.name for column in cursor.description]
    return dict(zip(names, cursor.fetchone(), strict=True))


def test_the_migration_applies_twice_and_creates_the_design_tables(db):
    connection, schemas = db
    connection.execute(pg_support._migration("030_runs.sql", schemas))  # idempotent: a second start changes nothing
    columns = {
        row[0]
        for row in connection.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = 'work_item'",
            (schemas.app,),
        ).fetchall()
    }
    assert {
        "id", "request_id", "ean", "priority", "state", "stage", "reserved_credits", "credits_actual", "tokens_in",
        "tokens_out", "attempt", "cancel_requested", "job_run_id", "run_id", "error_code", "error_params",
        "created_at", "started_at", "stage_at", "finished_at",
    } <= columns  # fmt: skip
    request_columns = {
        row[0]
        for row in connection.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = 'enrichment_request'",
            (schemas.app,),
        ).fetchall()
    }
    assert {"idempotency_key", "plan_id", "source", "collect_images", "priority"} <= request_columns


def test_the_database_refuses_a_second_open_item_for_a_product_and_a_stage_outside_the_list(db):
    connection, schemas = db
    rid = request(connection, schemas)
    _, ean = item(connection, schemas, rid)
    with pytest.raises(Exception, match="work_item_one_open_per_ean"):
        item(connection, schemas, rid, ean=ean, state="RUNNING")
    item(connection, schemas, rid, ean=ean, state="FAILED")  # a finished one is history, not an open item
    item_id, _ = item(connection, schemas, rid)
    with pytest.raises(Exception, match="stage"):
        connection.execute(f'UPDATE "{schemas.app}".work_item SET stage = %s WHERE id = %s', ("SCRAPE", item_id))


def test_a_request_may_exist_before_any_jobs_run_does(db):
    connection, schemas = db
    assert request(connection, schemas) > 0  # run_id is NULL until a run claims the items


def test_claim_takes_the_highest_priority_first_then_the_oldest_up_to_the_cap(db):
    connection, schemas = db
    rid = request(connection, schemas)
    low_old, _ = item(connection, schemas, rid, priority=0, age_hours=10)
    high_new, _ = item(connection, schemas, rid, priority=5, age_hours=1)
    high_old, _ = item(connection, schemas, rid, priority=5, age_hours=3)
    claimed = make_store(connection, schemas).claim(job_run_id=77, run_id="run-a", max_products=2)
    assert {entry.id for entry in claimed} == {high_old, high_new}
    assert [entry.id for entry in claimed] == [high_old, high_new]  # ordered by (priority DESC, created_at)
    row = work(connection, schemas, high_old)
    assert (row["state"], row["job_run_id"], row["run_id"], row["attempt"]) == ("CLAIMED", 77, "run-a", 1)
    assert row["started_at"] is not None and row["stage_at"] is not None
    assert work(connection, schemas, low_old)["state"] == "QUEUED"


def test_claim_skips_claimed_cancelled_and_cancel_requested_items_and_is_idempotent(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item(connection, schemas, rid, state="RUNNING")
    item(connection, schemas, rid, state="CANCELLED")
    item(connection, schemas, rid, cancel=True)
    ready, _ = item(connection, schemas, rid)
    store = make_store(connection, schemas)
    assert [entry.id for entry in store.claim(job_run_id=1, run_id="r", max_products=0)] == [ready]
    assert store.claim(job_run_id=1, run_id="r", max_products=0) == []  # a repeat claims nothing more


def test_claim_skips_rows_another_transaction_holds(db):
    connection, schemas = db
    rid = request(connection, schemas)
    held, _ = item(connection, schemas, rid, priority=9)
    free, _ = item(connection, schemas, rid, priority=1)
    other = pg_support.connect()
    try:
        other.autocommit = False
        other.execute(f'SELECT id FROM "{schemas.app}".work_item WHERE id = %s FOR UPDATE', (held,))
        claimed = make_store(connection, schemas).claim(job_run_id=1, run_id="r", max_products=5)
        assert [entry.id for entry in claimed] == [free]
    finally:
        other.rollback()
        other.close()


def test_checkpoint_moves_the_stage_and_reports_a_cancel_request(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item_id, _ = item(connection, schemas, rid)
    store = make_store(connection, schemas)
    store.claim(job_run_id=1, run_id="r", max_products=0)
    assert store.checkpoint(item_id, "SEARCH", run_id="r") is False
    before = work(connection, schemas, item_id)
    assert (before["state"], before["stage"]) == ("RUNNING", "SEARCH")
    connection.execute(f'UPDATE "{schemas.app}".work_item SET cancel_requested = TRUE WHERE id = %s', (item_id,))
    assert store.checkpoint(item_id, "CAPTURE", run_id="r") is True
    after = work(connection, schemas, item_id)
    assert after["stage"] == "CAPTURE" and after["stage_at"] >= before["stage_at"]


def test_the_job_ends_a_cancelled_product_with_its_credits_and_the_tracker_closes_the_rest(db):
    connection, schemas = db
    rid = request(connection, schemas)
    first, ean_one = item(connection, schemas, rid, priority=2)
    second, ean_two = item(connection, schemas, rid, priority=1)
    third, ean_three = item(connection, schemas, rid, priority=0)
    store = make_store(connection, schemas)
    tracker = start_run(store, source="queue", job_run_id=5, run_id="r5", max_products=0)
    assert set(tracker.items) == {ean_one, ean_two, ean_three}
    tracker.stage(ean_one, "SEARCH")
    connection.execute(f'UPDATE "{schemas.app}".work_item SET cancel_requested = TRUE WHERE id = %s', (second,))
    with pytest.raises(RunCancelled):
        tracker.stage(ean_two, "WRITE")
    tracker.usage(ean_two, credits=3, input_tokens=100, output_tokens=40)
    tracker.cancelled(ean_two)
    tracker.usage(ean_one, credits=8, input_tokens=900, output_tokens=300)
    tracker.failed(ean_three, ValueError("Firecrawl returned a blank screenshot; the page was not rendered"))
    assert tracker.complete() == 1  # only the product that is still open succeeds
    one, two, three = (work(connection, schemas, i) for i in (first, second, third))
    assert (one["state"], one["stage"], float(one["credits_actual"]), one["tokens_in"], one["tokens_out"]) == (
        "SUCCEEDED", "DONE", 8.0, 900, 300,
    )  # fmt: skip
    assert (two["state"], two["error_code"], float(two["credits_actual"])) == ("CANCELLED", "RUN_CANCELLED", 3.0)
    assert (three["state"], three["error_code"]) == ("FAILED", "BLANK_SCREENSHOT")
    assert all(row["finished_at"] is not None for row in (one, two, three))


def test_complete_is_idempotent_and_never_overwrites_a_finished_item(db):
    connection, schemas = db
    rid = request(connection, schemas)
    done, ean = item(connection, schemas, rid)
    tracker = start_run(make_store(connection, schemas), source="queue", job_run_id=1, run_id="r", max_products=0)
    tracker.failed(ean, RuntimeError("HTTP 500"))
    assert tracker.complete() == 0
    assert tracker.complete() == 0
    assert work(connection, schemas, done)["state"] == "FAILED"


def _claimed_by_an_earlier_attempt(
    connection, schemas, rid, *, job_run_id=900, run_id="attempt-0", task_attempt=1, cancel=False, **kwargs
):
    """What a task that died right after begin_run leaves: an item claimed through the production claim path (so its
    heartbeat is fresh, as in production), optionally with a cancellation asked for afterwards."""
    item_id, ean = item(connection, schemas, rid, **kwargs)
    claimed = make_store(connection, schemas).claim(job_run_id=job_run_id, run_id=run_id, task_attempt=task_attempt)
    assert [entry.id for entry in claimed] == [item_id]
    if cancel:
        connection.execute(f'UPDATE "{schemas.app}".work_item SET cancel_requested = TRUE WHERE id = %s', (item_id,))
    return item_id, ean


def test_a_sequential_retry_adopts_the_item_its_earlier_attempt_just_claimed(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item_id, ean = _claimed_by_an_earlier_attempt(connection, schemas, rid)
    # the retry starts at once (no wait window) and becomes the owner
    tracker = start_run(
        make_store(connection, schemas), source="queue", job_run_id=900, run_id="attempt-1", task_attempt=2
    )
    assert set(tracker.items) == {ean}
    row = work(connection, schemas, item_id)
    assert (row["state"], row["run_id"], row["job_run_id"], row["attempt"]) == ("CLAIMED", "attempt-1", 900, 2)
    tracker.stage(ean, "SEARCH")  # and it writes as the owner
    assert work(connection, schemas, item_id)["stage"] == "SEARCH"


def test_a_retry_attempt_adopts_only_its_own_job_runs_items_that_nobody_asked_to_cancel(db):
    connection, schemas = db
    rid = request(connection, schemas)
    mine, ean = _claimed_by_an_earlier_attempt(connection, schemas, rid)
    other_run, _ = _claimed_by_an_earlier_attempt(connection, schemas, rid, job_run_id=901, run_id="other")
    wanted, _ = _claimed_by_an_earlier_attempt(connection, schemas, rid, cancel=True)
    tracker = start_run(
        make_store(connection, schemas), source="queue", job_run_id=900, run_id="attempt-1", task_attempt=2
    )
    assert set(tracker.items) == {ean}
    assert work(connection, schemas, mine)["run_id"] == "attempt-1"
    assert work(connection, schemas, other_run)["run_id"] == "other"  # another job run's items are not touched
    assert work(connection, schemas, wanted)["run_id"] == "attempt-0"  # a cancel is closed by the app, never resumed


def test_the_cap_of_a_retry_counts_the_adopted_items(db):
    connection, schemas = db
    rid = request(connection, schemas)
    _claimed_by_an_earlier_attempt(connection, schemas, rid)
    queued, _ = item(connection, schemas, rid)
    tracker = start_run(
        make_store(connection, schemas),
        source="queue",
        job_run_id=900,
        run_id="attempt-1",
        max_products=1,
        task_attempt=2,
    )
    assert len(tracker.items) == 1
    assert work(connection, schemas, queued)["state"] == "QUEUED"  # the cap was already used by the adopted item


def test_two_overlapping_attempts_never_both_adopt_the_same_item(db):
    connection, schemas = db
    rid = request(connection, schemas)
    _claimed_by_an_earlier_attempt(connection, schemas, rid)
    barrier = threading.Barrier(2)
    connections = [pg_support.connect(), pg_support.connect()]
    try:

        def attempt(index: int) -> list[Item]:
            store = make_store(connections[index], schemas)
            barrier.wait()
            return store.adopt(job_run_id=900, run_id=f"attempt-{index + 1}", task_attempt=2)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, range(2)))
    finally:
        for other in connections:
            other.close()
    assert sorted(len(items) for items in results) == [0, 1]


def test_an_attempt_adopts_only_from_a_lower_attempt_number(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item_id, _ = _claimed_by_an_earlier_attempt(connection, schemas, rid, task_attempt=3)
    store = make_store(connection, schemas)
    assert store.adopt(job_run_id=900, run_id="same", task_attempt=3) == []  # the same attempt number: nothing
    assert store.adopt(job_run_id=900, run_id="older", task_attempt=2) == []  # an older one: nothing
    assert work(connection, schemas, item_id)["run_id"] == "attempt-0"
    assert [entry.id for entry in store.adopt(job_run_id=900, run_id="newer", task_attempt=4)] == [item_id]
    assert store.adopt(job_run_id=900, run_id="attempt-0", task_attempt=3) == []  # nor can the first take it back


def test_a_superseded_attempt_can_no_longer_write_the_item(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item_id, ean = _claimed_by_an_earlier_attempt(connection, schemas, rid)
    store = make_store(connection, schemas)
    old = RunTracker(store, {ean: Item(item_id, ean, rid)}, "attempt-0", 900)
    assert [entry.id for entry in store.adopt(job_run_id=900, run_id="attempt-1", task_attempt=2)] == [item_id]
    with pytest.raises(RunCancelled):  # the old attempt is told to stop spending on the product
        old.stage(ean, "WRITE")
    old.usage(ean, credits=5, input_tokens=10, output_tokens=2)
    old.failed(ean, RuntimeError("late failure of the old attempt"))
    row = work(connection, schemas, item_id)
    assert (row["state"], row["stage"], row["credits_actual"], row["error_code"], row["run_id"]) == (
        "CLAIMED",
        "QUEUED",  # the column default: the old attempt's WRITE was rejected
        None,
        None,
        "attempt-1",
    )
    new = RunTracker(store, {ean: Item(item_id, ean, rid)}, "attempt-1", 900)
    new.stage(ean, "SEARCH")  # the owner still writes
    assert work(connection, schemas, item_id)["stage"] == "SEARCH"


def test_a_first_attempt_still_claims_the_queue_and_adopts_nothing(db):
    connection, schemas = db
    rid = request(connection, schemas)
    queued, ean = item(connection, schemas, rid)
    tracker = start_run(
        make_store(connection, schemas), source="queue", job_run_id=900, run_id="attempt-0", task_attempt=1
    )
    assert set(tracker.items) == {ean}
    assert work(connection, schemas, queued)["attempt"] == 1


def test_the_guard_marks_open_items_failed_with_job_failed(db):
    connection, schemas = db
    rid = request(connection, schemas)
    item_id, _ = item(connection, schemas, rid)
    tracker = start_run(make_store(connection, schemas), source="queue", job_run_id=1, run_id="r", max_products=0)
    with pytest.raises(RuntimeError), tracker.guard():
        raise RuntimeError("the notebook failed")
    row = work(connection, schemas, item_id)
    assert (row["state"], row["error_code"]) == ("FAILED", "JOB_FAILED")


def test_an_exhausted_budget_fails_the_queue_before_any_claim_and_logs_the_run_event(db):
    connection, schemas = db
    connection.execute(f'INSERT INTO "{schemas.app}".app_limit (id, monthly_credit_budget) VALUES (1, 50)')
    rid = request(connection, schemas)
    spent, _ = item(connection, schemas, rid, state="SUCCEEDED")
    connection.execute(
        f'UPDATE "{schemas.app}".work_item SET credits_actual = 50, finished_at = now() WHERE id = %s', (spent,)
    )
    waiting, _ = item(connection, schemas, rid)
    store = make_store(connection, schemas)
    tracker = start_run(store, source="queue", job_run_id=3, run_id="r3", max_products=10)
    assert tracker.exhausted is not None and tracker.items == {}
    row = work(connection, schemas, waiting)
    assert (row["state"], row["error_code"], row["job_run_id"], row["attempt"]) == (
        "FAILED",
        "BUDGET_EXHAUSTED",
        None,
        0,
    )
    kinds = [
        r[0] for r in connection.execute(f'SELECT kind FROM "{schemas.results}".run_event WHERE run_id = %s', ("r3",))
    ]
    assert "BUDGET_EXHAUSTED" in kinds


def test_credits_of_a_previous_month_do_not_count(db):
    connection, schemas = db
    connection.execute(f'INSERT INTO "{schemas.app}".app_limit (id, monthly_credit_budget) VALUES (1, 50)')
    rid = request(connection, schemas)
    old, _ = item(connection, schemas, rid, state="SUCCEEDED")
    connection.execute(
        f"UPDATE \"{schemas.app}\".work_item SET credits_actual = 500, finished_at = now() - interval '70 days' WHERE id = %s",
        (old,),
    )
    assert not make_store(connection, schemas).budget().exhausted


def test_a_scheduled_batch_inserts_its_own_items_as_daily_batch_and_claims_them(db):
    connection, schemas = db
    eans = [f"789{next(_ean):010d}" for _ in range(3)]
    tracker = start_run(make_store(connection, schemas), source="scheduled", job_run_id=11, run_id="rb", eans=eans)
    assert set(tracker.items) == set(eans)
    source = connection.execute(
        f'SELECT DISTINCT r.source FROM "{schemas.app}".enrichment_request r JOIN "{schemas.app}".work_item w ON w.request_id = r.id'
    ).fetchall()
    assert source == [("DAILY_BATCH",)]
    rows = [work(connection, schemas, entry.id) for entry in tracker.items.values()]
    assert {(row["state"], row["job_run_id"], row["run_id"]) for row in rows} == {("CLAIMED", 11, "rb")}


def test_an_operator_ean_run_is_recorded_as_operator_and_skips_a_product_already_open(db):
    connection, schemas = db
    rid = request(connection, schemas)
    _, busy = item(connection, schemas, rid)
    free = f"789{next(_ean):010d}"
    tracker = start_run(make_store(connection, schemas), source="ean", job_run_id=2, run_id="ro", eans=[busy, free])
    assert set(tracker.items) == {free}  # the open one is already in the queue; the unique index decides
    assert connection.execute(
        f'SELECT source FROM "{schemas.app}".enrichment_request WHERE source = %s', ("OPERATOR",)
    ).fetchall() == [("OPERATOR",)]


def test_the_event_table_is_created_by_the_migration_and_by_the_job_with_the_same_columns(db):
    connection, schemas = db
    store = make_store(connection, schemas)
    mine = f"{schemas.results}_job"
    connection.execute(f'CREATE SCHEMA "{mine}"')
    try:
        RunStore(lambda: connection, app_schema=schemas.app, results_schema=mine).ensure_event_table()

        def shape(schema: str) -> list[tuple]:
            return connection.execute(
                "SELECT column_name, data_type, is_nullable FROM information_schema.columns "
                "WHERE table_schema = %s AND table_name = 'run_event' ORDER BY ordinal_position",
                (schema,),
            ).fetchall()

        assert shape(schemas.results) == shape(mine) != []
        store.event("STARTED", run_id="rx", job_run_id=4, params={"products": 3})
        row = connection.execute(
            f'SELECT run_id, job_run_id, kind, params FROM "{schemas.results}".run_event'
        ).fetchone()
        assert row == ("rx", 4, "STARTED", {"products": 3})
    finally:
        connection.execute(f'DROP SCHEMA "{mine}" CASCADE')


@pytest.mark.parametrize("order", ["events_first", "runs_first"])
def test_the_run_branch_joins_the_event_log_whichever_migration_ran_first(order):
    with pg_support.database() as (connection, schemas):
        if order == "events_first":  # an upgraded database: 040 is applied, then 030 refreshes the view
            connection.execute(pg_support._migration("040_events.sql", schemas))
            connection.execute(pg_support._migration("030_runs.sql", schemas))
        else:  # a fresh one: the files run in numeric order and 040 finds run_event already there
            connection.execute(pg_support._migration("030_runs.sql", schemas))
            connection.execute(pg_support._migration("040_events.sql", schemas))
        connection.execute(
            f'INSERT INTO "{schemas.results}".run_event (run_id, job_run_id, kind, params) VALUES (%s, %s, %s, %s)',
            ("rz", 8, "FINISHED", '{"reason": "done"}'),
        )
        rows = connection.execute(
            f'SELECT event_id, actor_type, action, source FROM "{schemas.app}".event_log WHERE source = %s',
            ("run_event",),
        ).fetchall()
        assert len(rows) == 1 and rows[0][0].startswith("j:") and rows[0][2] == "FINISHED"


def test_the_migration_applies_when_the_app_role_cannot_create_in_the_job_owned_results_schema():
    """The app does not own the job's schema: without CREATE there, the migration still applies and leaves the table to
    the job (``RunStore.ensure_event_table``) instead of failing the app start."""
    with pg_support.database() as (connection, schemas):
        role = f"{schemas.app}_role"
        try:
            connection.execute(f'CREATE ROLE "{role}" NOLOGIN')
        except Exception as error:  # noqa: BLE001 - a database user that may not create roles cannot run this test
            pytest.skip(f"cannot create a role here: {error}")
        try:
            connection.execute(f'ALTER SCHEMA "{schemas.app}" OWNER TO "{role}"')
            connection.execute(f'ALTER TABLE "{schemas.app}".enrichment_request OWNER TO "{role}"')
            connection.execute(f'GRANT USAGE ON SCHEMA "{schemas.results}" TO "{role}"')
            connection.execute(f'SET ROLE "{role}"')
            try:
                connection.execute(pg_support._migration("030_runs.sql", schemas))
            finally:
                connection.execute("RESET ROLE")
            exists = lambda schema, table: connection.execute(
                "SELECT to_regclass(%s) IS NOT NULL", (f'"{schema}"."{table}"',)
            ).fetchone()[0]
            assert exists(schemas.app, "work_item")
            assert not exists(schemas.results, "run_event")
            RunStore(lambda: connection, app_schema=schemas.app, results_schema=schemas.results).ensure_event_table()
            assert exists(schemas.results, "run_event")
        finally:
            connection.execute("RESET ROLE")
            connection.execute(f'DROP OWNED BY "{role}" CASCADE')
            connection.execute(f'DROP ROLE "{role}"')


# --- hooks in enrich.py (the module needs pyspark, so the tests stub it) -------------------------------------


@pytest.fixture
def enrich(monkeypatch):
    for name in ("pyspark", "pyspark.sql", "pyspark.sql.types"):
        monkeypatch.setitem(sys.modules, name, MagicMock())
    monkeypatch.setitem(
        sys.modules,
        "databricks.sdk.runtime",
        types.SimpleNamespace(dbutils=MagicMock(), spark=MagicMock()),
    )
    monkeypatch.delitem(sys.modules, "brickfill.enrich", raising=False)
    import brickfill.enrich as module

    yield module
    sys.modules.pop("brickfill.enrich", None)


class RecordingTracker:
    def __init__(self, cancel_at: str | None = None) -> None:
        self.events: list[tuple] = []
        self.cancel_at = cancel_at

    def stage(self, ean: str, stage: str) -> None:
        self.events.append(("stage", stage))
        if stage == self.cancel_at:
            raise RunCancelled("cancel requested")

    def usage(self, ean: str, **kwargs: Any) -> None:
        self.events.append(("usage", kwargs))

    def failed(self, ean: str, error: BaseException) -> None:
        self.events.append(("failed", type(error).__name__))

    def cancelled(self, ean: str) -> None:
        self.events.append(("cancelled",))


def _agent(result: Any, *, error: Exception | None = None) -> Any:
    agent = types.SimpleNamespace(api_key="secret-key", capture_collector=None)

    async def enrich(seed, definitions, rules):
        if error:
            raise error
        return result

    agent.enrich = enrich
    return agent


def _run_one(enrich, agent, tracker):
    import asyncio

    seed = types.SimpleNamespace(ean="7891")
    enrich._definitions = lambda *args, **kwargs: []
    enrich.validate_enrichment = lambda *args, **kwargs: []
    enrich.visual_issues = lambda *args, **kwargs: []

    async def go():
        return await enrich._run_one(asyncio.Semaphore(1), agent, "ns", seed, object(), None, tracker)

    return asyncio.run(go())


def test_the_product_steps_report_their_stages_in_order(enrich):
    trace = types.SimpleNamespace(scraped_urls=[], firecrawl_credits=0, input_tokens=120, output_tokens=30)
    result = types.SimpleNamespace(research_trace=trace)
    tracker = RecordingTracker()
    _, outcome, _, error = _run_one(enrich, _agent(result), tracker)
    assert outcome is result and error is None
    assert [event[1] for event in tracker.events if event[0] == "stage"] == ["SEARCH", "WRITE", "VERIFY"]
    usage = next(event[1] for event in tracker.events if event[0] == "usage")
    assert usage["input_tokens"] == 120 and usage["output_tokens"] == 30


def test_the_product_steps_follow_the_design_order_when_capture_is_enabled(enrich):
    trace = types.SimpleNamespace(scraped_urls=[], firecrawl_credits=0, input_tokens=120, output_tokens=30)
    result = types.SimpleNamespace(research_trace=trace)

    class Capture:
        def attach(self, outcome):
            assert outcome is result

        async def focus(self, outcome):
            assert outcome is result

        def credits_for(self, urls):
            assert urls == []
            return 0

    agent = _agent(result)
    agent.capture_collector = Capture()
    tracker = RecordingTracker()

    _, outcome, _, error = _run_one(enrich, agent, tracker)

    assert outcome is result and error is None
    assert [event[1] for event in tracker.events if event[0] == "stage"] == [
        "SEARCH",
        "CAPTURE",
        "WRITE",
        "VERIFY",
    ]


def test_a_cancel_between_stages_stops_the_product_without_calling_the_agent_again(enrich):
    tracker = RecordingTracker(cancel_at="SEARCH")
    called = []
    agent = _agent(None)

    async def never(*args, **kwargs):
        called.append(True)

    agent.enrich = never
    _, result, _issues, error = _run_one(enrich, agent, tracker)
    assert result is None and called == []
    assert ("cancelled",) in tracker.events and ("failed", "RunCancelled") not in tracker.events
    assert error is not None  # the outcome keeps the product out of the written rows


def test_a_failing_product_is_classified_through_the_tracker_and_the_run_goes_on(enrich):
    tracker = RecordingTracker()
    _, result, _issues, error = _run_one(enrich, _agent(None, error=RuntimeError("HTTP 403")), tracker)
    assert result is None and "RuntimeError" in error
    assert ("failed", "RuntimeError") in tracker.events


def test_without_a_tracker_a_product_behaves_as_before(enrich):
    trace = types.SimpleNamespace(scraped_urls=[], firecrawl_credits=0, input_tokens=0, output_tokens=0)
    result = types.SimpleNamespace(research_trace=trace)
    _, outcome, issues, error = _run_one(enrich, _agent(result), None)
    assert outcome is result and error is None and issues == []


def test_select_products_refuses_an_ean_list_above_the_cap_before_any_read(enrich):
    eans = ",".join(f"789{n:010d}" for n in range(501))
    with pytest.raises(ValueError, match="job_max_products"):
        enrich.select_products("ns", ean=eans)


def test_select_products_keeps_a_list_at_the_cap(enrich, monkeypatch):
    eans = ",".join(f"789{n:010d}" for n in range(500))
    monkeypatch.setattr(enrich, "load_seeds", lambda namespace, ean: [object()] * len(ean.split(",")))
    batch = enrich.select_products("ns", ean=eans, job_max_products=500)
    assert batch.listed and len(batch.seeds) == 500


def test_select_products_with_a_custom_cap(enrich):
    with pytest.raises(ValueError, match="job_max_products"):
        enrich.select_products("ns", ean="7891,7892,7893", job_max_products=2)


# --- LOADERS ---------------------------------------------------------------------------------------------------


def test_lakebase_load_exposes_the_loaders_registration_point():
    import brickfill.lakebase_load as load

    assert isinstance(load.LOADERS, tuple)
    source = Path(load.__file__).read_text(encoding="utf-8")
    assert "# --- LOADERS (registration point" in source and "# --- end LOADERS" in source


def test_the_loaders_run_after_the_results_and_report_their_counts(monkeypatch):
    import brickfill.lakebase_load as load

    calls: list[tuple] = []

    def loader(connection, context):
        calls.append((connection, context.run_id))
        return {"extra_table": 3}

    monkeypatch.setattr(load, "LOADERS", (loader,))
    counts = load.run_loaders("conn", load.LoadContext(namespace="ns", schema='"enrichment"', run_id="r1", scope="run"))
    assert counts == {"extra_table": 3} and calls == [("conn", "r1")]


# --- begin_run and the load-side completion ---------------------------------------------------------------------


class _Shared:
    """The test connection handed out by a ``connect`` patch: the store may close it, the next step still needs it."""

    def __init__(self, connection) -> None:
        self._connection = connection

    def __getattr__(self, name):
        return getattr(self._connection, name)

    def close(self) -> None:
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> None:
        return None


def _seeds(*eans):
    return [types.SimpleNamespace(ean=ean) for ean in eans]


def _begin(enrich, monkeypatch, db, **kwargs):
    connection, schemas = db
    monkeypatch.setattr(enrich, "connect", lambda endpoint, database: _Shared(connection))
    defaults = {
        "lakebase_endpoint": "endpoint",
        "lakebase_schema": schemas.app,
        "lakebase_results_schema": schemas.results,
        "lakebase_serving_schema": schemas.serving,
        "job_run_id": 21,
        "run_id": "run-21",
    }
    return enrich.begin_run("ns", **{**defaults, **kwargs})


def test_a_queue_run_claims_the_queue_and_ends_unknown_products_before_any_paid_call(enrich, monkeypatch, db):
    connection, schemas = db
    rid = request(connection, schemas)
    known, ean_known = item(connection, schemas, rid, priority=1)
    gone, _ = item(connection, schemas, rid, priority=0)
    monkeypatch.setattr(
        enrich, "load_seeds", lambda namespace, ean: _seeds(*[e for e in ean.split(",") if e == ean_known])
    )
    batch, tracker = _begin(enrich, monkeypatch, db, source="queue")
    assert batch.queued and [seed.ean for seed in batch.seeds] == [ean_known]
    assert "claimed from the app's queue" in batch.summary()
    assert work(connection, schemas, known)["state"] == "CLAIMED"
    row = work(connection, schemas, gone)
    assert (row["state"], row["error_code"], row["error_params"]) == (
        "FAILED",
        "JOB_FAILED",
        {"reason": "PRODUCT_NOT_FOUND"},
    )
    assert tracker.exhausted is None


def test_a_queue_run_with_an_empty_queue_has_nothing_to_do(enrich, monkeypatch, db):
    monkeypatch.setattr(enrich, "load_seeds", lambda namespace, ean: pytest.fail("no product was claimed"))
    batch, tracker = _begin(enrich, monkeypatch, db, source="queue")
    assert batch.seeds == [] and tracker.items == {}


def test_a_queue_run_refuses_the_ean_parameter_and_an_unknown_source(enrich, monkeypatch, db):
    with pytest.raises(ValueError, match="ean parameter empty"):
        _begin(enrich, monkeypatch, db, source="queue", ean="7891234567895")
    with pytest.raises(ValueError, match="source"):
        _begin(enrich, monkeypatch, db, source="everything")


def test_a_queue_run_needs_the_queue_tables(enrich, monkeypatch):
    with pytest.raises(RuntimeError, match="work_item"):
        enrich.begin_run("ns", source="queue")  # no Lakebase endpoint: nothing to claim from


def test_the_budget_is_checked_before_a_queue_product_is_read_or_claimed(enrich, monkeypatch, db):
    connection, schemas = db
    connection.execute(f'INSERT INTO "{schemas.app}".app_limit (id, monthly_credit_budget) VALUES (1, 10)')
    rid = request(connection, schemas)
    spent, _ = item(connection, schemas, rid, state="FAILED")
    connection.execute(
        f'UPDATE "{schemas.app}".work_item SET credits_actual = 10, finished_at = now() WHERE id = %s', (spent,)
    )
    waiting, _ = item(connection, schemas, rid)
    monkeypatch.setattr(
        enrich, "load_seeds", lambda namespace, ean: pytest.fail("no paid or source read after the budget")
    )
    batch, tracker = _begin(enrich, monkeypatch, db, source="queue")
    assert batch.seeds == [] and tracker.exhausted is not None and tracker.exhausted.limit == 10
    assert work(connection, schemas, waiting)["error_code"] == "BUDGET_EXHAUSTED"


def test_a_scheduled_batch_records_its_items_and_skips_a_product_already_open(enrich, monkeypatch, db):
    connection, schemas = db
    rid = request(connection, schemas)
    _, busy = item(connection, schemas, rid)
    fresh = f"789{next(_ean):010d}"
    monkeypatch.setattr(enrich, "select_products", lambda namespace, **kwargs: enrich.Batch(_seeds(busy, fresh)))
    batch, tracker = _begin(enrich, monkeypatch, db, source="scheduled")
    assert [seed.ean for seed in batch.seeds] == [fresh]
    assert set(tracker.items) == {fresh}
    assert connection.execute(
        f'SELECT source FROM "{schemas.app}".enrichment_request WHERE source = %s', ("DAILY_BATCH",)
    ).fetchall() == [("DAILY_BATCH",)]


def test_an_ean_run_is_recorded_as_operator_and_keeps_working_up_to_the_cap(enrich, monkeypatch, db):
    connection, schemas = db
    eans = [f"789{next(_ean):010d}" for _ in range(3)]
    monkeypatch.setattr(enrich, "load_seeds", lambda namespace, ean: _seeds(*ean.replace(";", ",").split(",")))
    batch, _tracker_unused = _begin(enrich, monkeypatch, db, source="scheduled", ean=";".join(eans), job_max_products=3)
    assert batch.listed and [seed.ean for seed in batch.seeds] == eans
    assert connection.execute(f'SELECT source FROM "{schemas.app}".enrichment_request').fetchall() == [("OPERATOR",)]
    with pytest.raises(ValueError, match="job_max_products"):
        _begin(enrich, monkeypatch, db, source="scheduled", ean=";".join(eans), job_max_products=2)


def test_a_scheduled_run_selects_nothing_when_the_budget_is_spent(enrich, monkeypatch, db):
    connection, schemas = db
    connection.execute(f'INSERT INTO "{schemas.app}".app_limit (id, monthly_credit_budget) VALUES (1, 0)')
    monkeypatch.setattr(enrich, "select_products", lambda *args, **kwargs: pytest.fail("selected before the budget"))
    batch, tracker = _begin(enrich, monkeypatch, db, source="scheduled")
    assert batch.seeds == [] and tracker.exhausted is not None


def test_without_the_queue_tables_a_scheduled_run_is_not_tracked_as_before(enrich, monkeypatch):
    monkeypatch.setattr(enrich, "select_products", lambda namespace, **kwargs: enrich.Batch(_seeds("7891")))
    batch, tracker = enrich.begin_run("ns", source="scheduled")
    assert [seed.ean for seed in batch.seeds] == ["7891"] and tracker is None


def test_guarded_without_a_tracker_does_nothing(enrich):
    with pytest.raises(KeyError), enrich.guarded(None):
        raise KeyError("x")


def test_a_model_check_failure_ends_every_open_product_with_the_model_code():
    connection = FakeConnection()
    tracker = _tracker(connection)
    error = type("BadRequestError", (Exception,), {"__module__": "openai", "status_code": 400})("unsupported tool")
    tracker.fail_all(error, True)
    params = next(p for sql, p in connection.calls if "UPDATE" in sql and "run_id = %s" in sql)
    assert "MODEL_INCOMPATIBLE" in params


def test_the_firecrawl_key_never_reaches_error_params():
    connection = FakeConnection()
    tracker = _tracker(connection)
    tracker.add_secret("fc-secret-key")
    tracker.failed("7891", RuntimeError("the call failed with key fc-secret-key"))
    params = next(p for sql, p in connection.calls if "UPDATE" in sql and "finished_at" in sql)
    assert "fc-secret-key" not in repr(params) and "***" in repr(params)


def test_the_load_closes_the_runs_items_as_succeeded_once_the_results_are_loaded(monkeypatch, db):
    import brickfill.lakebase_load as load

    connection, schemas = db
    rid = request(connection, schemas)
    item_id, ean = item(connection, schemas, rid)
    tracker = start_run(make_store(connection, schemas), source="queue", job_run_id=4, run_id="r4", max_products=0)
    tracker.stage(ean, "VERIFY")
    monkeypatch.setattr(load, "connect", lambda endpoint, database: _Shared(connection))

    def complete(**overrides):
        arguments = {
            "endpoint": "e",
            "database": "d",
            "app_schema": schemas.app,
            "results_schema": schemas.results,
            "run_id": "r4",
        }
        return load.complete_run_items(**{**arguments, **overrides})

    assert complete(scope="all") == 0 and complete(run_id="") == 0  # a repair load and an empty run touch nothing
    assert work(connection, schemas, item_id)["state"] == "RUNNING"
    assert complete() == 1
    row = work(connection, schemas, item_id)
    assert (row["state"], row["stage"]) == ("SUCCEEDED", "DONE")
    assert complete() == 0  # idempotent


# --- the tests of this feature are offline ---------------------------------------------------------------------


def test_a_connection_to_a_public_host_is_refused_at_once():
    import socket

    with pytest.raises(NetworkDenied):
        socket.create_connection(("93.184.215.14", 443), timeout=1)
    with pytest.raises(NetworkDenied):
        socket.getaddrinfo("workspace.example.invalid", 443)


def test_loopback_stays_reachable_for_the_throwaway_postgres():
    import socket

    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        with socket.create_connection(server.getsockname(), timeout=1):
            pass


def test_the_enrich_module_loads_with_the_runtime_stubbed_and_no_workspace_discovery(enrich):
    assert sys.modules["databricks.sdk.runtime"].spark is enrich.spark
