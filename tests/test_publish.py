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
    added = {"images_json": "STRING", "image_count": "INT"}
    spark = _FakeSpark([c for c in publish.DESTINATION_COLUMNS if c not in added])
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    assert len(spark.statements) == 1
    assert (
        "ALTER TABLE `main`.`ecommerce`.`approved_products` ADD COLUMNS (images_json STRING, image_count INT)"
        in (spark.statements[0])
    )


def test_ensure_destination_columns_is_idempotent_and_case_insensitive():
    added = {"images_json": "STRING", "image_count": "INT"}
    spark = _FakeSpark([*(c for c in publish.DESTINATION_COLUMNS if c not in added), "Images_Json"])
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    publish.ensure_destination_columns(DESTINATION, columns=added, session=spark)
    assert len(spark.statements) == 1 and "image_count INT" in spark.statements[0]
    assert "images_json" not in spark.statements[0]


def test_nothing_is_altered_when_the_destination_already_has_every_column():
    spark = _FakeSpark(publish.DESTINATION_COLUMNS)
    publish.ensure_destination_columns(DESTINATION, session=spark)
    assert spark.statements == []


def test_a_destination_that_is_not_a_table_reference_is_refused():
    with pytest.raises(ValueError):
        publish.ensure_destination_columns("main.ecommerce", columns={"a": "STRING"}, session=_FakeSpark([]))


# --- run(): images copied before the MERGE, the marker written after it ----------------------------------------------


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

    @property
    def schema(self):  # the destination already has every column: ensure_destination_columns alters nothing
        return types.SimpleNamespace(fieldNames=lambda: list(publish.DESTINATION_COLUMNS))

    def createOrReplaceTempView(self, name):
        self.view = name


_PLAN = {"approved": 1, "publishable": 1, "kept": 0, "waiting": 0, "reopened": 0, "removed": 1, "published": 2}


class _RunSpark:
    """Spark as ``run`` uses it: records every statement and the rows of the temporary image view."""

    def __init__(self, events, destination, latest):
        self.events, self.destination, self.latest = events, destination, latest
        self.statements, self.views = [], {}

    def sql(self, statement):
        text = " ".join(statement.split())
        self.statements.append(text)
        if text.startswith("MERGE"):
            self.events.append("merge")
        elif "SELECT ean, run_id FROM latest" in text:
            self.events.append("read-published")
            return _Frame(self.latest)
        elif "AS publishable" in text:
            return _Frame([dict(_PLAN)])
        elif "AS n FROM" in text:
            return _Frame([{"n": 0}])
        return _Frame()

    def table(self, name):
        return _Frame(self.destination, count=len(self.destination))

    def createDataFrame(self, rows, schema=None):
        frame = _Frame(rows)
        spark = self

        class View(_Frame):
            def createOrReplaceTempView(self, name):
                spark.views[name] = list(rows)
                spark.events.append(f"view:{name}")

        view = View(rows)
        view.columns = frame.columns
        return view


class _MarkerConnection(_Connection):
    def __init__(self, events, existing):
        super().__init__(existing=existing)
        self.events = events

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        if "INSERT INTO" in sql or "DELETE FROM" in sql:
            self.events.append("marker")
        return super().execute(sql, params)

    def cursor(self):
        events = self.events

        class Recording(_Cursor):
            def executemany(self, sql, rows):
                events.append("marker")
                super().executemany(sql, rows)

        return Recording(self.log)


def _run(monkeypatch, *, spark, connection, image_sets=None, workspace=None, **kwargs):
    monkeypatch.setitem(sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(spark=spark))
    monkeypatch.setattr(publish, "connect", lambda endpoint, database: connection)
    monkeypatch.setattr(
        publish,
        "load_app_state",
        lambda *args, **kw: publish.AppState(1, 0, 0, {"new": pg_support.at(11)}),
    )
    monkeypatch.setattr(publish, "read_image_sets", lambda *args, **kw: dict(image_sets or {}))
    publish.run(
        catalog="main",
        schema="brickfill",
        endpoint="projects/p/branches/b/endpoints/e",
        destination_table=DESTINATION,
        job_run_id="4242",
        workspace=workspace if workspace is not None else _Workspace(),
        **kwargs,
    )


def test_run_writes_the_marker_after_the_merge_and_drops_the_one_of_a_deleted_product(monkeypatch):
    events: list[str] = []
    spark = _RunSpark(events, [{"gtin": "new"}, {"gtin": "kept"}], [{"ean": "new", "run_id": "r1"}])
    connection = _MarkerConnection(events, {"gone": ("r1", pg_support.at(1)), "kept": ("r1", pg_support.at(1))})
    _run(monkeypatch, spark=spark, connection=connection)
    assert events.index("merge") < events.index("marker")
    deleted = [e for e in connection.log if "DELETE FROM" in str(e[1])]
    assert deleted and deleted[0][2] == (["gone"],)
    upserts = [e for e in connection.log if e[0] == "executemany" and "INSERT INTO" in e[1]]
    assert upserts[0][2][0][0] == "new" and upserts[0][2][0][-1] == "4242"


# --- Publish contract v2: images (design 4.10, IMG-6) -----------------------------------------------------------------

# The destination as the first release created it (publish contract v1): the table an existing deployment holds.
OLD_DDL = """CREATE TABLE IF NOT EXISTS {table} (
      product_id STRING, gtin STRING, department STRING, category STRING, subcategory STRING,
      title STRING, short_description STRING, meta_description STRING,
      brand STRING, model STRING, supplier STRING, attributes_json STRING, content_language STRING,
      run_id STRING, quality_score DOUBLE, approved_by STRING, approved_at TIMESTAMP, review_notes STRING
    ) USING DELTA"""
IMAGE_COLUMNS = ("images_json", "image_count", "primary_image_path", "images_version")
SHA_A = "a1" * 32
SHA_B = "b2" * 32
SHA_C = "c3" * 32
EVIDENCE = "/Volumes/main/brickfill/brickfill_evidence"
PUBLISHED = "/Volumes/main/brickfill/brickfill_published_images"


def _old_columns():
    body = OLD_DDL[OLD_DDL.index("(") + 1 : OLD_DDL.rindex(")")]
    return [part.split()[0] for part in body.split(",")]


def test_the_publish_contract_is_version_2_and_is_stamped_on_the_destination():
    assert publish.PUBLISH_CONTRACT_VERSION == "2"
    ddl = _compact(publish.destination_ddl(DESTINATION))
    assert "TBLPROPERTIES ('brickfill.publish_contract_version' = '2')" in ddl
    stamp = _compact(publish.contract_version_statement(DESTINATION))
    assert stamp == (
        "ALTER TABLE `main`.`ecommerce`.`approved_products` "
        "SET TBLPROPERTIES ('brickfill.publish_contract_version' = '2')"
    )


def test_a_new_destination_has_the_image_columns():
    ddl = _compact(publish.destination_ddl(DESTINATION))
    for column, kind in zip(IMAGE_COLUMNS, ("STRING", "INT", "STRING", "STRING"), strict=True):
        assert f"{column} {kind}" in ddl
    assert publish.DESTINATION_COLUMNS[-4:] == IMAGE_COLUMNS
    assert publish.DESTINATION_ADDED_COLUMNS == {
        "images_json": "STRING",
        "image_count": "INT",
        "primary_image_path": "STRING",
        "images_version": "STRING",
    }


def test_an_existing_destination_created_with_the_old_ddl_is_upgraded_in_place():
    spark = _FakeSpark(_old_columns())
    assert len(spark.columns) == 18 and not set(IMAGE_COLUMNS) & set(spark.columns)
    added = publish.ensure_destination_columns(DESTINATION, session=spark)
    assert added == list(IMAGE_COLUMNS)
    assert spark.statements == [
        (
            "ALTER TABLE `main`.`ecommerce`.`approved_products` ADD COLUMNS "
            "(images_json STRING, image_count INT, primary_image_path STRING, images_version STRING)"
        )
    ]
    # the upgraded table now has every column the MERGE writes; a second run alters nothing
    assert {c.lower() for c in spark.columns} == set(publish.DESTINATION_COLUMNS)
    assert publish.ensure_destination_columns(DESTINATION, session=spark) == []
    assert len(spark.statements) == 1


def test_the_merge_writes_the_image_columns_and_a_product_without_images_gets_zero():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    for column in IMAGE_COLUMNS:
        assert f"target.{column} = source.{column}" in sql
    insert = sql[sql.index("THEN INSERT (") :]
    assert all(column in insert for column in IMAGE_COLUMNS)
    assert "COALESCE(img.images_json, '[]') AS images_json" in sql
    assert "COALESCE(img.image_count, 0) AS image_count" in sql
    assert "img.primary_image_path" in sql
    assert f"COALESCE(img.images_version, '{publish.images_version([])}') AS images_version" in sql


def test_the_images_of_the_merge_are_the_copied_ones_of_the_published_result_ordered_by_position():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    images = sql[sql.index("images AS (") :]
    # only the rows the job copied, and only for the result being published (a reopened product is not in `latest`)
    assert "FROM approved_image i JOIN latest l ON l.ean = i.ean AND l.run_id = i.run_id" in images
    assert "array_sort(collect_list(named_struct('position', i.position, 'item'" in images
    assert "'role', CASE WHEN i.position = 1 THEN 'COVER' END" in images
    assert "min_by(i.path, i.position) AS primary_image_path" in images
    assert "map('ignoreNullFields', 'false')" in images  # role null and absent values stay in the JSON
    for field in (
        "position", "role", "angle", "path", "sha256", "width", "height", "format",
        "source_url", "source_page_url", "source_tier", "origin", "rights", "alt",
    ):  # fmt: skip
        assert f"'{field}'," in images
    assert "LEFT JOIN images img ON img.ean = d.ean" in sql


def test_the_alt_text_is_a_deterministic_template_in_the_content_language():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    assert "concat_ws(' - ', COALESCE(l.generated_title, l.source_title), COALESCE(own.label, en.label))" in sql
    assert "LEFT JOIN image_labels own ON own.language = l.content_language AND own.angle = i.angle" in sql
    assert set(publish.ANGLE_LABELS) == {"en", "pt-BR", "es"}
    roles = set(publish.ANGLE_LABELS["en"])
    assert {"FRONT", "BACK", "SIDE", "ANGLE", "DETAIL", "IN_USE"} <= roles
    assert all(set(labels) == roles for labels in publish.ANGLE_LABELS.values())
    assert "('pt-BR', 'FRONT', 'Frente')" in sql
    # a label never breaks out of its literal
    assert all("'" not in label for labels in publish.ANGLE_LABELS.values() for label in labels.values())


def test_a_reopened_product_keeps_the_images_it_was_published_with():
    sql = _compact(merge_statement(NAMESPACE, DESTINATION))
    # a reopened product is in the source without a publishable result: no UPDATE touches its row, images included
    assert "WHEN MATCHED AND source.publishable THEN UPDATE SET" in sql
    assert "SELECT ean, NULL, NULL, NULL FROM reopened" in sql


# --- The effective image set (decision wins, else the proposal) -------------------------------------------------------


def _image(image_id, **overrides):
    row = {
        "ean": "7891234567895",
        "image_id": image_id,
        "origin": "SCRAPED",
        "status": "NORMALIZED",
        "verdict": "GOOD",
        "proposed_selected": True,
        "proposed_position": 1,
        "normalized_path": f"images/7891234567895/{image_id}/normalized.jpg",
        "sha256": image_id[:2] * 32,
        "source_url": f"https://shop.example/{image_id}.jpg",
        "page_url": "https://shop.example/p",
        "source_tier": 1,
        "role": "FRONT",
        "has_decision": False,
        "d_selected": None,
        "d_position": None,
        "reject_reason": None,
        "rights_state": None,
    }
    row.update(overrides)
    return row


def _decided(image_id, selected, position, rights="NOT_CHECKED", reject=None, **overrides):
    return _image(
        image_id,
        has_decision=True,
        d_selected=selected,
        d_position=position,
        rights_state=rights,
        reject_reason=reject,
        **overrides,
    )


def _ids(images):
    return [(image.position, image.image_id) for image in images]


def test_the_effective_set_is_ordered_by_position_with_the_cover_first_and_renumbered():
    rows = [
        _decided("cc" * 16, True, 3),
        _decided("aa" * 16, True, 1),
        _decided("bb" * 16, True, 2, rights="FLAGGED"),
        _decided("dd" * 16, False, None),
    ]
    assert _ids(publish.effective_images(rows, require_rights_cleared=False)) == [(1, "aa" * 16), (2, "cc" * 16)]


def test_flagged_images_never_publish_and_not_checked_ones_only_when_rights_are_not_required():
    rows = [
        _decided("aa" * 16, True, 1, rights="CLEARED"),
        _decided("bb" * 16, True, 2, rights="NOT_CHECKED"),
        _decided("cc" * 16, True, 3, rights="FLAGGED"),
        _image("dd" * 16, proposed_position=4),  # no decision: rights NOT_CHECKED
    ]
    assert _ids(publish.effective_images(rows, require_rights_cleared=False)) == [
        (1, "aa" * 16),
        (2, "bb" * 16),
        (3, "dd" * 16),
    ]
    assert _ids(publish.effective_images(rows, require_rights_cleared=True)) == [(1, "aa" * 16)]


def test_a_decision_wins_over_the_proposal_and_rejected_or_unready_images_never_publish():
    rows = [
        _image("aa" * 16, proposed_position=1),
        _decided("bb" * 16, True, 1),  # the reviewer made this one the cover
        _decided("cc" * 16, True, 2, reject="WATERMARK"),  # rejected by a person
        _image("dd" * 16, status="AUTO_REJECTED", verdict="POOR", proposed_position=3),
        _image("ee" * 16, proposed_selected=False, proposed_position=None),
        _image("ff" * 16, normalized_path=None, proposed_position=5),  # no rendition
        _image("ab" * 16, status="FAILED", proposed_position=6),
        _decided("ac" * 16, False, None),  # the reviewer took the proposal out
    ]
    rows[0]["proposed_position"] = 2
    got = publish.effective_images(rows, require_rights_cleared=False)
    assert _ids(got) == [(1, "bb" * 16), (2, "aa" * 16)]
    assert got[0].role == "FRONT" and got[0].origin == "SCRAPED"


def test_hostile_or_malformed_image_rows_are_left_out():
    ean = "7891234567895"
    rows = [
        _image("aa" * 16, normalized_path=f"images/{ean}/../../secrets/normalized.jpg"),
        _image("bb" * 16, normalized_path=f"images/0000000000000/{'bb' * 16}/normalized.jpg"),  # another product
        _image("cc" * 16, normalized_path=f"images/{ean}/{'cc' * 16}/normalized.svg"),
        _image("dd" * 16, sha256="not-a-hash"),
        _image("u-" + "e" * 30),  # a URL-derived id has no content: never a rendition
        _image("ff" * 16, proposed_position=2),
    ]
    assert _ids(publish.effective_images(rows, require_rights_cleared=False)) == [(1, "ff" * 16)]
    assert publish.effective_images([], require_rights_cleared=True) == []


def test_the_published_name_is_the_position_and_the_content_hash():
    assert publish.published_name(1, SHA_A, "jpg") == f"01-{SHA_A[:8]}.jpg"
    assert publish.published_name(12, SHA_B, "webp") == f"12-{SHA_B[:8]}.webp"
    assert publish.images_version([]) == publish.images_version([])
    assert publish.images_version([("p1", SHA_A)]) != publish.images_version([("p1", SHA_B)])
    assert publish.images_version([("p1", SHA_A), ("p2", SHA_B)]) != publish.images_version(
        [("p2", SHA_B), ("p1", SHA_A)]
    )


# --- Copying the renditions to the published Volume -------------------------------------------------------------------


def _jpeg(width=40, height=40):
    import io

    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(buffer, format="JPEG")
    return buffer.getvalue()


class _Workspace:
    """The Files API as the copy step uses it."""

    def __init__(self, files=None, events=None):
        self.store = dict(files or {})
        self.uploads, self.downloads, self.events = [], [], events if events is not None else []
        workspace = self

        class Files:
            def get_metadata(self, path):
                if path not in workspace.store:
                    raise FileNotFoundError(path)
                return types.SimpleNamespace(content_length=len(workspace.store[path]))

            def download(self, path):
                workspace.downloads.append(path)
                if path not in workspace.store:
                    raise FileNotFoundError(path)
                import io

                return types.SimpleNamespace(contents=io.BytesIO(workspace.store[path]))

            def create_directory(self, path):
                pass

            def upload(self, path, contents, overwrite=False):
                assert overwrite is False
                if path in workspace.store:
                    raise FileExistsError(path)
                workspace.uploads.append(path)
                workspace.events.append("copy")
                workspace.store[path] = contents.read()

        self.files = Files()


def _set(ean, run_id, *images):
    return publish.ImageSet(run_id, list(images))


def _published(ean, position, image_id, sha, **fields):
    rows = [_decided(image_id, True, position, sha256=sha, normalized_path=f"images/{ean}/{image_id}/normalized.jpg")]
    rows[0].update(ean=ean, **fields)
    return publish.effective_images(rows, require_rights_cleared=False)[0]


def test_the_renditions_are_copied_to_the_published_volume_by_gtin_position_and_hash():
    ean = "7891234567895"
    cover = _published(ean, 1, SHA_A[:32], SHA_A)
    second = _published(ean, 2, SHA_B[:32], SHA_B, role="SIDE")
    second = second._replace(position=2)
    workspace = _Workspace(
        {
            f"{EVIDENCE}/{cover.source_path}": _jpeg(2000, 2000),
            f"{EVIDENCE}/{second.source_path}": _jpeg(1800, 1800),
        }
    )
    report = publish.copy_images(workspace, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", cover, second)})
    assert workspace.uploads == [f"{PUBLISHED}/{ean}/01-{SHA_A[:8]}.jpg", f"{PUBLISHED}/{ean}/02-{SHA_B[:8]}.jpg"]
    assert report.copied == 2 and report.skipped == 0
    first = report.rows[0]
    assert (first["ean"], first["run_id"], first["position"]) == (ean, "r1", 1)
    assert first["path"] == f"{PUBLISHED}/{ean}/01-{SHA_A[:8]}.jpg"
    assert (first["width"], first["height"], first["format"]) == (2000, 2000, "jpeg")
    assert first["angle"] == "FRONT" and first["rights"] == "NOT_CHECKED" and first["origin"] == "SCRAPED"
    assert first["sha256"] == SHA_A and first["source_url"].startswith("https://")
    assert report.rows[1]["width"] == 1800
    # every row of a product carries the same version, the one of its ordered set
    assert {row["images_version"] for row in report.rows} == {
        publish.images_version([(row["path"], row["sha256"]) for row in report.rows])
    }
    assert (
        workspace.store[f"{PUBLISHED}/{ean}/01-{SHA_A[:8]}.jpg"] == workspace.store[f"{EVIDENCE}/{cover.source_path}"]
    )


def test_a_second_run_copies_nothing_and_reads_the_sizes_it_already_published():
    ean = "7891234567895"
    cover = _published(ean, 1, SHA_A[:32], SHA_A)
    workspace = _Workspace({f"{EVIDENCE}/{cover.source_path}": _jpeg(64, 64)})
    sets = {ean: _set(ean, "r1", cover)}
    first = publish.copy_images(workspace, EVIDENCE, PUBLISHED, sets)
    known = publish.published_sizes([{"images_json": publish.json.dumps(first.rows)}])
    workspace.uploads.clear(), workspace.downloads.clear()
    again = publish.copy_images(workspace, EVIDENCE, PUBLISHED, sets, known_sizes=known)
    assert workspace.uploads == [] and workspace.downloads == []
    assert (again.copied, again.skipped) == (0, 1)
    assert again.rows == first.rows
    # a file already there but unknown to the destination (a crash between the copy and the MERGE) is measured, not copied
    unknown = publish.copy_images(workspace, EVIDENCE, PUBLISHED, sets)
    assert workspace.uploads == [] and unknown.rows[0]["width"] == 64


def test_a_rendition_that_cannot_be_read_fails_the_job_before_the_merge():
    ean = "7891234567895"
    cover = _published(ean, 1, SHA_A[:32], SHA_A)
    with pytest.raises(FileNotFoundError):
        publish.copy_images(_Workspace(), EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", cover)})
    not_an_image = _Workspace({f"{EVIDENCE}/{cover.source_path}": b"<svg/>"})
    with pytest.raises(ValueError):
        publish.copy_images(not_an_image, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", cover)})
    assert not_an_image.uploads == []


def test_published_sizes_tolerate_malformed_destination_rows():
    rows = [
        {"images_json": None},
        {"images_json": "not json"},
        {"images_json": '{"path": "x"}'},
        {"images_json": '[{"path": 1}, {"path": "/v/a.jpg", "width": 10, "height": 20}, {"path": "/v/b.jpg"}]'},
    ]
    # a row without its sha256 (written before the hash was recorded, or edited by hand) is kept with an unknown hash
    assert publish.published_sizes(rows) == {"/v/a.jpg": (10, 20, None)}
    with_hash = [{"images_json": publish.json.dumps([{"path": "/v/a.jpg", "width": 1, "height": 2, "sha256": SHA_A}])}]
    assert publish.published_sizes(with_hash) == {"/v/a.jpg": (1, 2, SHA_A)}
    bad_hash = [{"images_json": '[{"path": "/v/a.jpg", "width": 1, "height": 2, "sha256": 7}]'}]
    assert publish.published_sizes(bad_hash) == {"/v/a.jpg": (1, 2, None)}


# --- QA FAIL on PR #62: an 8-character name must never let another image's file stand in --------------------------

SHA_X = "deadbeef" + "11" * 28
SHA_Y = "deadbeef" + "22" * 28


def test_a_sha8_collision_fails_closed_instead_of_reusing_another_images_file():
    ean = "7891234567895"
    first_image = _published(ean, 1, SHA_X[:32], SHA_X)
    second_image = _published(ean, 1, SHA_Y[:32], SHA_Y)
    workspace = _Workspace(
        {
            f"{EVIDENCE}/{first_image.source_path}": _jpeg(30, 30),
            f"{EVIDENCE}/{second_image.source_path}": _jpeg(50, 50),
        }
    )
    first = publish.copy_images(workspace, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", first_image)})
    path = f"{PUBLISHED}/{ean}/01-deadbeef.jpg"
    assert workspace.uploads == [path]
    known = publish.published_sizes([{"images_json": publish.json.dumps(first.rows)}])
    with pytest.raises(RuntimeError, match="collision"):
        publish.copy_images(workspace, EVIDENCE, PUBLISHED, {ean: _set(ean, "r2", second_image)}, known_sizes=known)
    assert workspace.uploads == [path]
    assert workspace.store[path] == workspace.store[f"{EVIDENCE}/{first_image.source_path}"]


def test_a_collision_stops_the_copy_before_any_file_of_the_run_is_written():
    ean, other = "7891234567895", "7890000000017"
    taken = _published(ean, 1, SHA_X[:32], SHA_X)
    colliding = _published(ean, 1, SHA_Y[:32], SHA_Y)
    fresh = _published(other, 1, SHA_A[:32], SHA_A)
    path = f"{PUBLISHED}/{ean}/01-deadbeef.jpg"
    workspace = _Workspace(
        {
            path: _jpeg(30, 30),
            f"{EVIDENCE}/{colliding.source_path}": _jpeg(50, 50),
            f"{EVIDENCE}/{fresh.source_path}": _jpeg(),
        }
    )
    known = {path: publish.PublishedFile(30, 30, taken.sha256)}
    # `other` sorts first and needs a copy: still nothing is written, the whole run stops
    sets = {other: _set(other, "r1", fresh), ean: _set(ean, "r1", colliding)}
    with pytest.raises(RuntimeError, match="collision"):
        publish.copy_images(workspace, EVIDENCE, PUBLISHED, sets, known_sizes=known)
    assert workspace.uploads == []


def test_a_published_file_of_unknown_hash_is_reused_only_when_it_is_the_same_file():
    ean = "7891234567895"
    image = _published(ean, 1, SHA_X[:32], SHA_X)
    source = f"{EVIDENCE}/{image.source_path}"
    path = f"{PUBLISHED}/{ean}/01-deadbeef.jpg"
    # legacy row (no sha256) with the same size and the same bytes on the Volume: a skip
    same = _Workspace({source: _jpeg(30, 30), path: _jpeg(30, 30)})
    report = publish.copy_images(
        same, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", image)}, {path: publish.PublishedFile(30, 30, None)}
    )
    assert (report.copied, report.skipped, same.uploads) == (0, 1, [])
    assert report.rows[0]["sha256"] == SHA_X and report.rows[0]["width"] == 30
    # legacy row whose size is not the one of this image: another image's file
    sized = _Workspace({source: _jpeg(30, 30), path: _jpeg(30, 30)})
    with pytest.raises(RuntimeError, match="collision"):
        publish.copy_images(
            sized, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", image)}, {path: publish.PublishedFile(99, 99, None)}
        )
    # no row at all (a crash between the copy and the MERGE) and different bytes on the Volume
    other = _Workspace({source: _jpeg(30, 30), path: _jpeg(50, 50)})
    with pytest.raises(RuntimeError, match="collision"):
        publish.copy_images(other, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", image)})
    assert sized.uploads == [] and other.uploads == []


def test_duplicate_positions_are_broken_by_image_id_and_renumbered_with_the_cover_first():
    rows = [
        _decided("cc" * 16, True, 2),
        _decided("bb" * 16, True, 2),
        _decided("dd" * 16, True, 1),
        _image("aa" * 16, proposed_position=2),
    ]
    got = publish.effective_images(rows, require_rights_cleared=False)
    assert _ids(got) == [(1, "dd" * 16), (2, "aa" * 16), (3, "bb" * 16), (4, "cc" * 16)]
    assert _ids(publish.effective_images(list(reversed(rows)), require_rights_cleared=False)) == _ids(got)


def test_a_twelve_image_set_goes_through_ordering_renumbering_names_copy_and_images_json():
    ean = "7891234567895"
    ids = [f"{n:02x}" * 16 for n in range(1, 13)]  # 0101..., 0202..., ... 0c0c...
    # stored positions 120, 110, ..., 10: the last id is the cover
    rows = [
        _decided(image_id, True, (12 - index) * 10, sha256=image_id * 2, role="SIDE" if index % 2 else "FRONT")
        for index, image_id in enumerate(ids)
    ]
    images = publish.effective_images(rows, require_rights_cleared=False)
    expected_order = list(reversed(ids))
    assert _ids(images) == [(n, image_id) for n, image_id in enumerate(expected_order, start=1)]
    workspace = _Workspace({f"{EVIDENCE}/{image.source_path}": _jpeg(20 + n, 20 + n) for n, image in enumerate(images)})
    report = publish.copy_images(workspace, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", *images)})
    names = [f"{PUBLISHED}/{ean}/{n:02d}-{image_id[:8]}.jpg" for n, image_id in enumerate(expected_order, start=1)]
    assert names[0].endswith("/01-0c0c0c0c.jpg") and names[11].endswith("/12-01010101.jpg")
    assert workspace.uploads == names
    assert (report.copied, report.skipped) == (12, 0)
    assert [(row["position"], row["path"], row["sha256"]) for row in report.rows] == [
        (n, names[n - 1], image_id * 2) for n, image_id in enumerate(expected_order, start=1)
    ]
    assert [row["width"] for row in report.rows] == [20 + n for n in range(12)]
    assert len({row["images_version"] for row in report.rows}) == 1
    # what the destination will list round-trips into the next run's index, which then copies nothing
    known = publish.published_sizes([{"images_json": publish.json.dumps(report.rows)}])
    assert list(known) == names and all(known[path][2] == row["sha256"] for path, row in zip(names, report.rows))
    again = publish.copy_images(workspace, EVIDENCE, PUBLISHED, {ean: _set(ean, "r1", *images)}, known_sizes=known)
    assert (again.copied, again.skipped) == (0, 12) and again.rows == report.rows


def test_run_copies_the_images_of_the_published_products_before_the_merge_and_only_theirs(monkeypatch):
    events: list[str] = []
    ean, reopened = "7891234567895", "7890000000017"
    cover = _published(ean, 1, SHA_A[:32], SHA_A)
    other = _published(reopened, 1, SHA_C[:32], SHA_C)
    stale = _published("7890000000024", 1, SHA_B[:32], SHA_B)
    workspace = _Workspace(
        {f"{EVIDENCE}/{image.source_path}": _jpeg() for image in (cover, other, stale)},
        events=events,
    )
    spark = _RunSpark(
        events,
        [{"gtin": ean, "images_json": None}, {"gtin": reopened, "images_json": "[]"}],
        # only `ean` is published from its result now; `7890000000024` is approved on r2 but its confirmed set is r1
        [{"ean": ean, "run_id": "r1"}, {"ean": "7890000000024", "run_id": "r2"}],
    )
    connection = _MarkerConnection(events, {})
    seen = {}

    def read_sets(connection, app_schema, results_schema, runs, require_rights_cleared):
        seen.update(runs=dict(runs), require=require_rights_cleared)
        return {ean: _set(ean, "r1", cover), "7890000000024": _set("7890000000024", "r1", stale)}

    monkeypatch.setitem(sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(spark=spark))
    monkeypatch.setattr(publish, "connect", lambda endpoint, database: connection)
    monkeypatch.setattr(publish, "load_app_state", lambda *a, **k: publish.AppState(1, 0, 0, {ean: pg_support.at(11)}))
    monkeypatch.setattr(publish, "read_image_sets", read_sets)
    publish.run(
        catalog="main",
        schema="brickfill",
        endpoint="projects/p/branches/b/endpoints/e",
        destination_table=DESTINATION,
        job_run_id="1",
        workspace=workspace,
        require_rights_cleared=True,
    )
    assert seen == {"runs": {ean: "r1", "7890000000024": "r2"}, "require": True}
    assert workspace.uploads == [f"{PUBLISHED}/{ean}/01-{SHA_A[:8]}.jpg"]
    assert events.index("copy") < events.index(f"view:{publish.IMAGE_VIEW}") < events.index("merge")
    assert events.index("merge") < events.index("marker")
    assert [row[0] for row in spark.views[publish.IMAGE_VIEW]] == [ean]  # tuples in _IMAGE_VIEW_SCHEMA order
    # the destination is stamped with the contract version and upgraded before anything is copied
    assert any("SET TBLPROPERTIES ('brickfill.publish_contract_version' = '2')" in s for s in spark.statements)


def test_run_with_no_image_publishes_an_empty_view_and_copies_nothing(monkeypatch):
    events: list[str] = []
    spark = _RunSpark(events, [], [{"ean": "new", "run_id": "r1"}])
    workspace = _Workspace(events=events)
    _run(monkeypatch, spark=spark, connection=_MarkerConnection(events, {}), workspace=workspace)
    assert spark.views[publish.IMAGE_VIEW] == [] and workspace.uploads == []
    assert "merge" in events


# --- Reading the confirmed set from Lakebase --------------------------------------------------------------------------


def _image_tables(connection, schemas):
    from brickfill import lakebase_load_images

    for statement in lakebase_load_images.ddl_statements(f'"{schemas.results}"'):
        connection.execute(statement)
    # migration 060_images (IMG-5), the columns the publish job reads
    connection.execute(
        f"""CREATE TABLE "{schemas.app}".image_decision (
              product_ean TEXT NOT NULL, image_id TEXT NOT NULL, selected BOOLEAN NOT NULL, position INT,
              reject_reason TEXT, reject_note TEXT, restored_reason TEXT,
              rights_state TEXT NOT NULL DEFAULT 'NOT_CHECKED', rights_by TEXT, rights_at TIMESTAMPTZ, rights_note TEXT,
              updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (product_ean, image_id))"""
    )
    connection.execute(
        f"""CREATE TABLE "{schemas.app}".image_set_confirmation (
              product_ean TEXT PRIMARY KEY, run_id TEXT NOT NULL, confirmed_by TEXT NOT NULL,
              confirmed_at TIMESTAMPTZ NOT NULL, event_id BIGINT NOT NULL)"""
    )


def _add_image(connection, schemas, ean, image_id, run_id, *, origin="SCRAPED", position=1, role="FRONT", **extra):
    values = {
        "ean": ean,
        "image_id": image_id,
        "origin": origin,
        "last_seen_run_id": run_id,
        "status": "NORMALIZED",
        "verdict": "GOOD",
        "proposed_selected": position is not None,
        "proposed_position": position,
        "normalized_path": f"images/{ean}/{image_id}/normalized.jpg",
        "sha256": image_id * 2,
        "source_url": f"https://shop.example/{image_id}.jpg",
        "page_url": "https://shop.example/p",
        "source_tier": 1,
        "vision": publish.json.dumps({"role": role}),
        **extra,
    }
    columns = ", ".join(values)
    marks = ", ".join("%s::jsonb" if c == "vision" else "%s" for c in values)
    connection.execute(
        f'INSERT INTO "{schemas.results}".product_image ({columns}) VALUES ({marks})', tuple(values.values())
    )


def _confirm(connection, schemas, ean, run_id):
    connection.execute(
        f"""INSERT INTO "{schemas.app}".image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id)
            VALUES (%s, %s, 'ana@example.com', now(), 1)""",
        (ean, run_id),
    )


def test_without_the_image_tables_no_product_has_images(pg):
    connection, schemas = pg
    assert publish.read_image_sets(connection, schemas.app, schemas.results, {"789": "r1"}, False) == {}


def test_only_a_set_confirmed_for_the_published_run_publishes_images(pg):
    connection, schemas = pg
    _image_tables(connection, schemas)
    confirmed, unconfirmed, older, uploads = "7891111111111", "7892222222222", "7893333333333", "7894444444444"
    a, b, c = "a" * 32, "b" * 32, "c" * 32
    _add_image(connection, schemas, confirmed, a, "r1", position=2, role="SIDE")
    _add_image(connection, schemas, confirmed, b, "r1", position=1)
    _add_image(connection, schemas, confirmed, c, "r0", position=3)  # a scraped row of an earlier run
    _confirm(connection, schemas, confirmed, "r1")
    _add_image(connection, schemas, unconfirmed, a, "r1")
    _add_image(connection, schemas, older, a, "r1")
    _confirm(connection, schemas, older, "r0")  # confirmed for another run: the set the approval holds for is unknown
    _add_image(connection, schemas, uploads, c, "upload-run", origin="UPLOADED", position=None)
    _confirm(connection, schemas, uploads, "r5")
    connection.execute(
        f"""INSERT INTO "{schemas.app}".image_decision (product_ean, image_id, selected, position, rights_state, updated_by)
            VALUES (%s, %s, TRUE, 1, 'CLEARED', 'ana@example.com')""",
        (uploads, c),
    )
    runs = {confirmed: "r1", unconfirmed: "r1", older: "r1", uploads: "r5"}
    sets = publish.read_image_sets(connection, schemas.app, schemas.results, runs, False)
    assert set(sets) == {confirmed, uploads}
    assert sets[confirmed].run_id == "r1"
    assert [(i.position, i.image_id, i.role) for i in sets[confirmed].images] == [(1, b, "FRONT"), (2, a, "SIDE")]
    assert [(i.image_id, i.origin, i.rights) for i in sets[uploads].images] == [(c, "UPLOADED", "CLEARED")]


def test_a_flagged_decision_read_from_lakebase_is_left_out(pg):
    connection, schemas = pg
    _image_tables(connection, schemas)
    ean, a, b = "7895555555555", "a" * 32, "b" * 32
    _add_image(connection, schemas, ean, a, "r1", position=1)
    _add_image(connection, schemas, ean, b, "r1", position=2)
    _confirm(connection, schemas, ean, "r1")
    connection.execute(
        f"""INSERT INTO "{schemas.app}".image_decision (product_ean, image_id, selected, position, rights_state, updated_by)
            VALUES (%s, %s, TRUE, 1, 'FLAGGED', 'legal@example.com')""",
        (ean, a),
    )
    sets = publish.read_image_sets(connection, schemas.app, schemas.results, {ean: "r1"}, False)
    assert [(i.position, i.image_id) for i in sets[ean].images] == [(1, b)]
    # with rights required, the remaining NOT_CHECKED image is held too: the product publishes with no image
    sets = publish.read_image_sets(connection, schemas.app, schemas.results, {ean: "r1"}, True)
    assert sets.get(ean) is None or sets[ean].images == []
