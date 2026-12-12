from __future__ import annotations

import sys
import types
from datetime import UTC, datetime, timedelta, timezone

import pg_support
import pytest

from brickfill import lakebase, publish
from brickfill.lakebase import naive_utc
from brickfill.publish import check_plan, merge_statement, publication_plan

NAMESPACE = "`main`.`brickfill`"
DESTINATION = "main.ecommerce.approved_products"
CREATED = datetime(2026, 10, 20, 12, 0, tzinfo=UTC).replace(tzinfo=None)  # Spark reads naive UTC


def _compact(sql: str) -> str:
    return " ".join(sql.split())


def test_an_approval_publishes_only_the_run_it_was_made_on_with_content():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert "c.run_id IS NOT NULL AND c.result_json IS NOT NULL" in sql
    assert "AND (c.run_id = a.run_id OR (a.run_id IS NULL AND c.created_at <= a.approved_at))" in sql
    # without a publishable result the last published row is kept, neither replaced nor deleted
    assert "WHEN MATCHED AND source.publishable THEN UPDATE" in sql
    assert "l.ean IS NOT NULL AS publishable" in sql


def test_a_reopened_approval_keeps_the_last_published_version():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert "reopened AS ( SELECT product_ean AS ean FROM approved_review WHERE workflow_state IN" in sql
    # reopened products are in the source (not deleted) without a publishable result (not replaced)
    assert "SELECT ean, NULL, NULL, NULL FROM reopened" in sql
    assert "FROM decided d LEFT JOIN latest l ON l.ean = d.ean" in sql
    assert "WHEN NOT MATCHED BY SOURCE THEN DELETE" in sql


def test_manual_evidence_of_an_ai_value_is_published_only_on_its_run():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert (
        "WHERE e.override_id IS NULL AND (e.run_id = l.run_id OR (e.run_id IS NULL AND e.created_at >= l.created_at))"
        in sql
    )
    assert "LEFT JOIN confirmed_evidence confirmed ON confirmed.ean = a.ean" in sql
    # the evidence of an edit stays with that edit
    assert "WHERE override_id IS NOT NULL GROUP BY product_ean, attribute_code, override_id" in sql


def test_an_edited_attribute_is_published_even_when_the_ai_marked_it_not_applicable():
    assert "WHERE a.applicable OR o.value IS NOT NULL" in _compact(merge_statement(NAMESPACE, DESTINATION))


def test_the_plan_counts_with_the_same_approval_rule_as_the_merge():
    merge, plan = _compact(merge_statement(NAMESPACE, DESTINATION)), _compact(publication_plan(NAMESPACE, DESTINATION))
    approved = merge[merge.index("approved AS (") : merge.index(", overrides AS (")]
    assert approved in plan
    assert "(SELECT COUNT(*) FROM latest) AS publishable" in plan


def test_check_plan_refuses_to_empty_the_destination():
    check_plan(approved=0, published=0)
    check_plan(approved=3, published=10)
    check_plan(approved=0, published=2, reopened=1)  # the reopened products keep their published version
    with pytest.raises(RuntimeError, match="refusing to delete"):
        check_plan(approved=0, published=2)


def test_lakebase_times_are_compared_as_naive_utc():
    # Lakebase returns aware timestamps, Spark naive UTC ones
    aware = datetime(2026, 10, 20, 9, 30, tzinfo=timezone(timedelta(hours=-3)))
    assert naive_utc(aware) == CREATED + timedelta(minutes=30)
    assert naive_utc(CREATED) == CREATED and naive_utc(None) is None


def test_the_publishable_products_are_the_states_the_fragment_calls_approved_or_published():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert (
        "approved AS ( SELECT product_ean AS ean, run_id, updated_by AS approved_by, updated_at AS approved_at, notes"
        in sql
    )
    assert "FROM approved_review WHERE workflow_state IN ('APPROVED', 'PUBLISHED') )" in sql
    # no second copy of the approval rule: the status of the decision is not read here any more
    assert "status = 'APPROVED'" not in sql and "status = 'IN_REVIEW'" not in sql
    assert "FROM approved_review WHERE workflow_state IN ('IN_REVIEW', 'REOPENED', 'ENRICHING')" in sql


def test_ai_evidence_lists_the_reference_capture_first():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert (
        "'position', CASE WHEN COALESCE(e.is_reference, false) THEN 0 ELSE 1000 END + COALESCE(e.source_rank, 999)"
        in sql
    )
    assert "'is_reference', COALESCE(e.is_reference, false))))), entry -> entry.item) AS items" in sql
    # every evidence shape carries the flag, so the AI and manual lists concatenate
    assert sql.count("'is_reference', false") == 3


def test_an_evidence_table_without_the_reference_columns_still_publishes():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION, reference_columns=False))
    assert "e.is_reference" not in sql and "e.source_rank" not in sql
    assert "COALESCE(CAST(NULL AS INT), 999)" in sql


# --- What the publish job reads: the workflow state, not its own copy of the rule ------------------------------------


def _review(status, run="r1", hour=11):
    return publish.Review(status, "ana@example.com", pg_support.at(hour), "ok", run)


def test_the_view_holds_the_products_to_publish_and_the_ones_that_keep_their_version():
    states = {
        "approved": ("APPROVED", "r1"),
        "published": ("PUBLISHED", "r1"),
        "edited-after-approval": ("IN_REVIEW", "r1"),
        "re-enriched": ("REOPENED", "r2"),
        "being-enriched": ("ENRICHING", "r1"),
        "rejected": ("REJECTED", "r1"),
        "waiting": ("AWAITING_REVIEW", "r1"),
        "never-enriched": ("NOT_ENRICHED", None),
    }
    reviews = {name: _review("APPROVED") for name in ("approved", "published", "re-enriched", "being-enriched")}
    reviews["edited-after-approval"] = _review("IN_REVIEW")
    reviews["rejected"] = _review("REJECTED")
    rows = publish.decision_rows(states, reviews)
    assert {row[0]: row[1] for row in rows} == {
        "approved": "APPROVED",
        "published": "PUBLISHED",
        "edited-after-approval": "IN_REVIEW",
        "re-enriched": "REOPENED",
        "being-enriched": "ENRICHING",
    }
    by_ean = {row[0]: row for row in rows}
    # (ean, workflow_state, updated_by, updated_at, notes, run_id): the run is the result the approval applies to
    assert by_ean["approved"] == ("approved", "APPROVED", "ana@example.com", pg_support.at(11), "ok", "r1")


def test_a_product_rejected_while_it_is_enriched_again_is_still_removed():
    rows = publish.decision_rows({"p": ("ENRICHING", "r1")}, {"p": _review("REJECTED")})
    assert rows == []
    assert publish.decision_rows({"p": ("ENRICHING", "r1")}, {}) != []  # no decision: nothing says to remove it


def test_products_the_catalog_no_longer_lists_keep_what_the_old_rule_kept():
    # not in the serving products: the fragment has no row for them; the decision decides as it did before
    reviews = {
        "gone-approved": _review("APPROVED", run="r1"),
        "gone-reopened": _review("IN_REVIEW"),
        "gone-rejected": _review("REJECTED"),
        "gone-pending": _review("PENDING"),
    }
    rows = {row[0]: row for row in publish.decision_rows({}, reviews)}
    assert set(rows) == {"gone-approved", "gone-reopened"}
    assert rows["gone-approved"][1] == "APPROVED" and rows["gone-approved"][5] == "r1"
    assert rows["gone-reopened"][1] == "IN_REVIEW"


def test_reading_the_decisions_asks_the_fragment_and_tolerates_a_fresh_app():
    class Connection:
        def __init__(self, tables):
            self.tables, self.statements = tables, []

        def execute(self, sql, params=None):
            self.statements.append(sql)
            if "information_schema.tables" in sql:
                return _Rows([(1,)] if tuple(params) in self.tables else [])
            if "information_schema.columns" in sql:
                return _Rows([(c,) for c in sorted(self.tables.get(tuple(params), ()))])
            return _Rows([])

    class _Rows:
        def __init__(self, rows):
            self.rows = rows

        def fetchall(self):
            return self.rows

        def fetchone(self):
            return self.rows[0] if self.rows else None

    # the app has created nothing yet: nothing to publish, and no query touches a missing table
    empty = Connection({})
    assert publish.read_decision_rows(empty, "brickfill_app", "enrichment", "brickfill_serving") == []
    assert not any("product_review" in s for s in empty.statements if "information_schema" not in s)


def test_the_products_published_are_read_back_from_the_same_publishable_rule():
    sql = " ".join(publish.published_query(NAMESPACE).split())
    assert sql.endswith("SELECT ean, run_id FROM latest")
    assert "approved AS (" in sql and "FROM approved_review WHERE workflow_state IN ('APPROVED', 'PUBLISHED')" in sql


# --- The publication marker (enrichment.publication) ------------------------------------------------------------------


class _Cursor:
    def __init__(self, log):
        self.log = log

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.log.append(("execute", sql, params))

    def executemany(self, sql, rows):
        self.log.append(("executemany", sql, list(rows)))


class _Connection:
    def __init__(self, existing=None):
        self.log, self.existing = [], dict(existing or {})

    def execute(self, sql, params=None):
        self.log.append(("execute", sql, params))
        rows = [(ean, *marker) for ean, marker in self.existing.items()] if "SELECT ean, run_id" in sql else []
        return types.SimpleNamespace(fetchall=lambda: rows, fetchone=lambda: rows[0] if rows else None)

    def cursor(self):
        return _Cursor(self.log)


def test_the_marker_table_is_created_with_the_columns_the_fragment_reads():
    connection = _Connection()
    publish.ensure_publication_table(connection, "enrichment")
    sql = " ".join(" ".join(str(entry[1]).split()) for entry in connection.log)
    assert 'CREATE TABLE IF NOT EXISTS "enrichment".publication' in sql
    for column in ("ean TEXT PRIMARY KEY", "run_id TEXT NOT NULL", "decision_updated_at TIMESTAMPTZ NOT NULL"):
        assert column in sql
    for column in ("published_at TIMESTAMPTZ NOT NULL", "publish_job_run_id TEXT"):
        assert column in sql
    with pytest.raises(ValueError):
        publish.ensure_publication_table(connection, 'enrichment"; DROP')


def test_the_marker_is_upserted_for_what_was_published_and_removed_for_what_the_merge_deleted():
    connection = _Connection(
        existing={
            "kept": ("r1", pg_support.at(1)),
            "gone": ("r1", pg_support.at(1)),
            "again": ("r1", pg_support.at(4)),
        },
    )
    written, removed = publish.write_publication_marker(
        connection,
        "enrichment",
        {"again": ("r2", pg_support.at(5)), "new": ("r1", pg_support.at(6))},
        destination={"kept", "again", "new"},
        job_run_id="9001",
    )
    assert (written, removed) == (2, 1)
    upsert = next(e for e in connection.log if e[0] == "executemany" and "INSERT INTO" in e[1])
    assert "ON CONFLICT (ean) DO UPDATE" in " ".join(upsert[1].split())
    assert sorted(row[0] for row in upsert[2]) == ["again", "new"]
    assert all(row[-1] == "9001" for row in upsert[2])
    delete = next(e for e in connection.log if "DELETE FROM" in str(e[1]))
    assert delete[2] == (["gone"],)


def test_a_marker_for_nothing_published_and_nothing_removed_writes_nothing():
    connection = _Connection(existing={"kept": ("r1", pg_support.at(1))})
    assert publish.write_publication_marker(connection, "enrichment", {}, destination={"kept"}, job_run_id=None) == (
        0,
        0,
    )
    assert not any(e[0] == "executemany" or "DELETE" in str(e[1]) for e in connection.log)


@pytest.fixture
def pg():
    with pg_support.database() as context:
        yield context


def _state(connection, schemas, ean):
    row = connection.execute(
        f"""SELECT workflow_state FROM ({lakebase.workflow_fragment(*schemas, work_item=False, publication=True)}) w
            WHERE ean = %s""",
        (ean,),
    ).fetchone()
    return row[0]


def test_the_marker_turns_an_approved_product_into_a_published_one_until_the_decision_changes(pg):
    connection, schemas = pg
    publish.ensure_publication_table(connection, schemas.results)
    publish.ensure_publication_table(connection, schemas.results)  # idempotent
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10), review=("APPROVED", "r1", 11))
    assert _state(connection, schemas, ean) == "APPROVED"
    publish.write_publication_marker(
        connection, schemas.results, {ean: ("r1", pg_support.at(11))}, destination={ean}, job_run_id="77"
    )
    assert _state(connection, schemas, ean) == "PUBLISHED"
    # a new decision (a reviewer edited and approved again) is not the one that was published
    connection.execute(
        f'UPDATE "{schemas.app}".product_review SET updated_at = %s WHERE product_ean = %s', (pg_support.at(12), ean)
    )
    assert _state(connection, schemas, ean) == "APPROVED"
    publish.write_publication_marker(
        connection, schemas.results, {ean: ("r1", pg_support.at(12))}, destination={ean}, job_run_id="78"
    )
    assert _state(connection, schemas, ean) == "PUBLISHED"
    row = connection.execute(
        f'SELECT publish_job_run_id FROM "{schemas.results}".publication WHERE ean = %s', (ean,)
    ).fetchone()
    assert row == ("78",)


def test_publishing_again_what_is_already_published_keeps_the_time_it_was_published(pg):
    connection, schemas = pg
    publish.ensure_publication_table(connection, schemas.results)
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10), review=("APPROVED", "r1", 11))
    published = {ean: ("r1", pg_support.at(11))}
    publish.write_publication_marker(connection, schemas.results, published, destination={ean}, job_run_id="1")
    connection.execute(f'UPDATE "{schemas.results}".publication SET published_at = %s', (pg_support.at(100),))
    assert publish.write_publication_marker(
        connection, schemas.results, published, destination={ean}, job_run_id="2"
    ) == (0, 0)
    row = connection.execute(f'SELECT published_at, publish_job_run_id FROM "{schemas.results}".publication').fetchone()
    assert row == (pg_support.at(100), "1")


def test_a_product_the_merge_deleted_loses_its_marker_and_one_that_kept_its_version_keeps_it(pg):
    connection, schemas = pg
    publish.ensure_publication_table(connection, schemas.results)
    gone = pg_support.add_product(connection, schemas, enriched=("r1", 10), review=("APPROVED", "r1", 11))
    kept = pg_support.add_product(connection, schemas, enriched=("r1", 10), review=("APPROVED", "r1", 11))
    both = {gone: ("r1", pg_support.at(11)), kept: ("r1", pg_support.at(11))}
    publish.write_publication_marker(connection, schemas.results, both, destination={gone, kept}, job_run_id="1")
    # the decision on `gone` is rejected, `kept` is reopened: only the first leaves the destination
    connection.execute(
        f"UPDATE \"{schemas.app}\".product_review SET status = 'REJECTED' WHERE product_ean = %s", (gone,)
    )
    connection.execute(
        f"UPDATE \"{schemas.app}\".product_review SET status = 'IN_REVIEW' WHERE product_ean = %s", (kept,)
    )
    assert publish.write_publication_marker(connection, schemas.results, {}, destination={kept}, job_run_id="2") == (
        0,
        1,
    )
    remaining = connection.execute(f'SELECT ean FROM "{schemas.results}".publication').fetchall()
    assert remaining == [(kept,)]
    assert _state(connection, schemas, kept) == "REOPENED"
    assert _state(connection, schemas, gone) == "REJECTED"


def test_the_job_reads_the_decisions_through_the_real_fragment(pg):
    connection, schemas = pg
    publish.ensure_publication_table(connection, schemas.results)
    make = lambda **facts: pg_support.add_product(connection, schemas, **facts)
    approved = make(enriched=("r1", 10), review=("APPROVED", "r1", 11))
    published = make(enriched=("r1", 10), review=("APPROVED", "r1", 11))
    reopened = make(enriched=("r2", 20), review=("APPROVED", "r1", 11))
    edited = make(enriched=("r1", 10), review=("IN_REVIEW", "r1", 12))
    rejected = make(enriched=("r1", 10), review=("REJECTED", "r1", 12))
    waiting = make(enriched=("r1", 10))
    off_catalog = make(enriched=("r1", 10), review=("APPROVED", "r1", 11), in_catalog=False)
    publish.write_publication_marker(
        connection, schemas.results, {published: ("r1", pg_support.at(11))}, destination={published}, job_run_id="1"
    )
    rows = {
        row[0]: row for row in publish.read_decision_rows(connection, schemas.app, schemas.results, schemas.serving)
    }
    assert {ean: row[1] for ean, row in rows.items()} == {
        approved: "APPROVED",
        published: "PUBLISHED",
        reopened: "REOPENED",
        edited: "IN_REVIEW",
        off_catalog: "APPROVED",
    }
    assert rejected not in rows and waiting not in rows
    assert rows[approved][3] == pg_support.at(11) and rows[approved][5] == "r1"
    assert rows[reopened][5] == "r2"  # the result it was re-enriched to; the approval no longer holds for it


# --- ensure_destination_columns (the ADDED_COLUMNS pattern of prepare.py) -----------------------------------------------


class _FakeSpark:
    def __init__(self, columns):
        self.columns, self.statements = list(columns), []

    def table(self, name):
        return types.SimpleNamespace(schema=types.SimpleNamespace(fieldNames=lambda: list(self.columns)))

    def sql(self, statement):
        self.statements.append(statement)
        if statement.startswith("ALTER TABLE"):
            added = statement[statement.index("(") + 1 : statement.rindex(")")]
            self.columns += [part.strip().split()[0] for part in added.split(",")]


def test_destination_columns_added_after_a_release_are_altered_into_an_existing_table():
    spark = _FakeSpark(publish.DESTINATION_COLUMNS)
    added = {"images_json": "STRING", "image_count": "INT"}
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    assert len(spark.statements) == 1
    assert (
        "ALTER TABLE `main`.`ecommerce`.`approved_products` ADD COLUMNS (images_json STRING, image_count INT)"
        in (spark.statements[0])
    )


def test_ensure_destination_columns_is_idempotent_and_case_insensitive():
    spark = _FakeSpark([*publish.DESTINATION_COLUMNS, "Images_Json"])
    added = {"images_json": "STRING", "image_count": "INT"}
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    assert len(spark.statements) == 1 and "image_count INT" in spark.statements[0]
    assert "images_json" not in spark.statements[0]


def test_nothing_is_altered_when_no_column_was_added_since_the_first_release():
    assert publish.DESTINATION_ADDED_COLUMNS == {}
    spark = _FakeSpark(publish.DESTINATION_COLUMNS)
    publish.ensure_destination_columns(DESTINATION, session=spark)
    assert spark.statements == []


def test_a_destination_that_is_not_a_table_reference_is_refused():
    with pytest.raises(ValueError):
        publish.ensure_destination_columns("main.ecommerce", columns={"a": "STRING"}, session=_FakeSpark([]))


# --- run(): the marker is written after the MERGE ----------------------------------------------------------------------


class _Frame:
    def __init__(self, rows=(), count=0):
        self.rows, self._count = list(rows), count
        self.columns = ["is_reference", "source_rank"]

    def first(self):
        return self.rows[0]

    def collect(self):
        return self.rows

    def count(self):
        return self._count

    def select(self, *_):
        return self


def test_run_writes_the_marker_after_the_merge_and_drops_the_one_of_a_deleted_product(monkeypatch):
    events: list[str] = []
    destination = [{"gtin": "new"}, {"gtin": "kept"}]

    class Spark:
        def sql(self, statement):
            text = " ".join(statement.split())
            if text.startswith("MERGE"):
                events.append("merge")
            elif "SELECT ean, run_id FROM latest" in text:
                events.append("read-published")
                return _Frame([{"ean": "new", "run_id": "r1"}])
            elif "AS publishable" in text:
                return _Frame(
                    [
                        {
                            "approved": 1,
                            "publishable": 1,
                            "kept": 0,
                            "waiting": 0,
                            "reopened": 0,
                            "removed": 1,
                            "published": 2,
                        }
                    ]
                )
            elif "AS n FROM" in text:
                return _Frame([{"n": 0}])
            return _Frame()

        def table(self, name):
            return _Frame(destination, count=len(destination))

    class Connection(_Connection):
        def __init__(self):
            super().__init__(existing={"gone": ("r1", pg_support.at(1)), "kept": ("r1", pg_support.at(1))})

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, sql, params=None):
            if "INSERT INTO" in sql or "DELETE FROM" in sql:
                events.append("marker")
            return super().execute(sql, params)

        def cursor(self):
            class Recording(_Cursor):
                def executemany(self, sql, rows):
                    events.append("marker")
                    super().executemany(sql, rows)

            return Recording(self.log)

    connection = Connection()
    monkeypatch.setitem(sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(spark=Spark()))
    monkeypatch.setattr(publish, "connect", lambda endpoint, database: connection)
    monkeypatch.setattr(
        publish,
        "load_app_state",
        lambda *args, **kwargs: publish.AppState(1, 0, 0, {"new": pg_support.at(11)}),
    )
    publish.run(
        catalog="main",
        schema="brickfill",
        endpoint="projects/p/branches/b/endpoints/e",
        destination_table=DESTINATION,
        job_run_id="4242",
    )
    assert events.index("merge") < events.index("marker")
    deleted = [e for e in connection.log if "DELETE FROM" in str(e[1])]
    assert deleted and deleted[0][2] == (["gone"],)
    upserts = [e for e in connection.log if e[0] == "executemany" and "INSERT INTO" in e[1]]
    assert upserts[0][2][0][0] == "new" and upserts[0][2][0][-1] == "4242"
