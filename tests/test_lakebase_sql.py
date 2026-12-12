from __future__ import annotations

import importlib.util
import re
from datetime import UTC, datetime
from pathlib import Path

import pg_support
import pytest

from brickfill import lakebase
from brickfill.issues import LEGACY_CODES, TEMPLATES
from brickfill.lakebase_load import (
    ATTRIBUTE_COLUMNS,
    ENRICHMENT_COLUMNS,
    ISSUE_COLUMNS,
    LATE_COLUMNS,
    REQUIREMENT_COLUMNS,
    ddl_statements,
    requirement_query,
    source_queries,
)

INTERFACE_CODES = {
    "INVALID_GTIN", "BRAND_TITLE_CONFLICT", "INVALID_LENGTH", "FACT_SHEET_MISSING_GTIN", "INVALID_ENRICHED_GTIN",
    "GTIN_LOGISTIC_RELATION_CONFLICT", "GTIN_PACKAGING_LEVEL_CONFLICT", "CATEGORY_REQUIRED_FACT",
    "TITLE_MISSING_BRAND", "TITLE_HYPHEN_SEPARATOR", "FACT_SHEET_EXTRA_SECTION", "DESCRIPTION_LINK", "META_SUFFIX", "FAQ_COUNT", "UNRESOLVED_SOURCE_CONFLICT", "EMOJI",
    "PROMOTIONAL_LANGUAGE", "DUPLICATE_ATTRIBUTE", "MISSING_ATTRIBUTE_DEFINITION", "UNKNOWN_ATTRIBUTE",
    "VOCABULARY_VALUE_NOT_ALLOWED", "VOCABULARY_VALUE_PREAPPROVED", "VOCABULARY_VALUE_PENDING",
    "MISSING_REQUIRED_ATTRIBUTE", "UNCITED_ATTRIBUTE", "MISSING_ATTRIBUTE_OBSERVATION", "GENERIC_ATTRIBUTE_VALUE",
    "NON_OFFICIAL_FAQ_SOURCE", "IMAGE_DIMENSIONS_UNKNOWN", "IMAGE_RESOLUTION", "IMAGE_BACKGROUND_UNVERIFIED",
    "NO_IMAGE_CANDIDATE", "VISUAL_EVIDENCE_INCOMPLETE", "AGENT_FAILURE",
}  # fmt: skip


def test_issue_codes_match_the_app_interface():
    assert set(TEMPLATES) == INTERFACE_CODES
    assert set(LEGACY_CODES) == {"META_ENDING", "ELECTRO_REQUIRED_FIELD", "FACT_SHEET_MISSING_EAN"}


def test_new_columns_and_migrations():
    assert {"product_id", "content_language", "content_profile", "department"} <= set(ENRICHMENT_COLUMNS)
    assert "product_code" not in ENRICHMENT_COLUMNS
    assert "params_json" in ISSUE_COLUMNS
    assert {"rejection_code", "applicability_code"} <= set(ATTRIBUTE_COLUMNS)
    ddl = "\n".join(ddl_statements('"enrichment"'))
    assert 'ALTER TABLE "enrichment".product_enrichment ADD COLUMN IF NOT EXISTS content_language TEXT' in ddl
    assert 'ALTER TABLE "enrichment".validation_issue ADD COLUMN IF NOT EXISTS params_json TEXT' in ddl
    assert "ADD COLUMN IF NOT EXISTS ean" not in ddl


def test_source_queries_select_every_column():
    queries = source_queries("`c`.`s`")
    for column in ENRICHMENT_COLUMNS:
        assert column in queries["product_enrichment"]
    for column in ISSUE_COLUMNS:
        if column != "row_id":
            assert f"t.{column}" in queries["validation_issue"]


def test_tables_written_before_this_release_load_without_the_new_columns():
    # a workspace upgraded before its next enrichment: the prepare step has not ALTERed the Delta tables yet
    old_attribute = {c for c in ATTRIBUTE_COLUMNS if c not in LATE_COLUMNS}
    old_catalog = {c for c in ENRICHMENT_COLUMNS if c not in LATE_COLUMNS}
    queries = source_queries("`c`.`s`", available={"product_attribute": old_attribute, "product_catalog": old_catalog})
    assert (
        "NULL AS required_origin" in queries["product_attribute"]
        and "t.required_origin" not in queries["product_attribute"]
    )
    assert "NULL AS prompt_version" in queries["product_enrichment"]
    assert "NULL AS instructions_version" in queries["product_enrichment"]
    # tables the map does not cover, and columns of earlier releases, are selected as they are
    assert "t.params_json" in queries["validation_issue"]
    assert "NULL AS" not in source_queries("`c`.`s`", available={"product_attribute": set()})["product_enrichment"]
    assert "t.attribute_code" in source_queries("`c`.`s`", available={"product_attribute": set()})["product_attribute"]
    # once the prepare step added them, they are read again
    full = source_queries("`c`.`s`", available={"product_attribute": set(ATTRIBUTE_COLUMNS)})
    assert "t.required_origin" in full["product_attribute"]
    assert "NULL AS source_required" in requirement_query("`c`.`s`", {"subcategory_id", "required"})
    assert "NULL AS" not in requirement_query("`c`.`s`", {"source_required", "unit", "attribute_role"})


@pytest.mark.parametrize(
    ("table", "columns"),
    [
        ("product_enrichment", {**ENRICHMENT_COLUMNS, "loaded_at": "TIMESTAMPTZ"}),
        ("validation_issue", ISSUE_COLUMNS),
        ("attribute_requirement_source", {**REQUIREMENT_COLUMNS, "synced_at": "TIMESTAMPTZ"}),
    ],
)
def test_app_stand_in_matches_the_results_table(table, columns):
    """The app reads these empty stand-ins until the first run creates the results tables."""
    sql = (Path(__file__).parents[1] / f"app/brickfill/config/lakebase-queries/_pending_{table}.sql").read_text()
    stand_in = {name: kind for kind, name in re.findall(r"NULL::([a-z ]+?) AS (\w+)", sql)}
    expected = {
        name: re.sub(r"\s+(PRIMARY KEY|NOT NULL|DEFAULT).*", "", kind).lower() for name, kind in columns.items()
    }
    assert stand_in == expected


# --- The job's view of the workflow state (design 4.1, BE-3b) ---------------------------------------------------------

QUERIES = Path(__file__).parents[1] / "app/brickfill/config/lakebase-queries"
SCHEMAS = ("brickfill_app", "enrichment", "brickfill_serving")


def _exporter():
    path = Path(__file__).parents[1] / "scripts/export_workflow_sql.py"
    spec = importlib.util.spec_from_file_location("export_workflow_sql", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _body(text: str) -> str:
    """The query without its comment lines, as the app's loader reads it."""
    return re.sub(r"^--.*\n", "", text, flags=re.MULTILINE).strip()


def test_the_old_python_rules_are_replaced_by_the_fragment():
    for name in ("decision_applies", "pending_reviews", "closed_reviews_from", "Decision"):
        assert not hasattr(lakebase, name), f"lakebase.{name} must be replaced by the workflow fragment"
    assert lakebase.PENDING_STATES == ("AWAITING_REVIEW", "IN_REVIEW", "REOPENED")


def test_the_fragment_the_job_runs_is_the_one_the_app_runs():
    """Same text as the app's exported copy, with the same placeholders filled the way the app fills them."""
    sql = lakebase.workflow_fragment(*SCHEMAS, work_item=True, publication=True)
    assert "{{" not in sql
    exported = _body(_exporter().render())
    products_base = _body((QUERIES / "_products_base.sql").read_text(encoding="utf-8"))
    expected = (
        exported.replace("{{work_item}}", '"brickfill_app".work_item')
        .replace("{{publication}}", '"enrichment".publication')
        .replace("{{products_base}}", products_base.replace("{{serving}}", '"brickfill_serving"'))
        .replace("{{app}}", '"brickfill_app"')
        .replace("{{results}}", '"enrichment"')
    )
    assert sql == expected


def test_the_stand_ins_stand_for_the_tables_that_do_not_exist_yet():
    sql = lakebase.workflow_fragment(*SCHEMAS, work_item=False, publication=False)
    assert "{{" not in sql
    assert _body((QUERIES / "_pending_work_item.sql").read_text(encoding="utf-8")) in sql
    assert _body((QUERIES / "_pending_publication.sql").read_text(encoding="utf-8")) in sql
    assert '"brickfill_app".work_item' not in sql and '"enrichment".publication' not in sql


def test_hostile_schema_names_are_refused():
    with pytest.raises(ValueError):
        lakebase.workflow_fragment("app; DROP TABLE x", "enrichment", "serving", work_item=True, publication=True)


class _Result:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class _FakeConnection:
    """Answers the catalog probes from ``tables`` ({(schema, table): {columns}}) and records the rest."""

    def __init__(self, tables, count=7):
        self.tables, self.count, self.statements = tables, count, []

    def execute(self, sql, params=None):
        self.statements.append(sql)
        if "information_schema.tables" in sql:
            return _Result([(1,)] if tuple(params) in self.tables else [])
        if "information_schema.columns" in sql:
            return _Result([(name,) for name in sorted(self.tables.get(tuple(params), ()))])
        return _Result([(self.count,)])


READY = {
    ("brickfill_app", "product_review"): {"product_ean", "status", "run_id", "updated_at", "ever_approved_at"},
    ("brickfill_app", "audit_event"): {"product_ean"},
    ("enrichment", "product_enrichment"): {"ean"},
    ("brickfill_serving", "products"): {"gtin"},
}


def test_the_count_asks_the_fragment_for_the_states_a_person_owes_a_decision_on():
    connection = _FakeConnection(READY)
    assert lakebase.pending_review_count(connection, *SCHEMAS) == 7
    sql = " ".join(connection.statements[-1].split())
    assert "workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED')" in sql
    assert "SELECT count(*) FROM (" in sql


@pytest.mark.parametrize(
    "missing",
    [
        ("brickfill_app", "product_review"),
        ("brickfill_app", "audit_event"),
        ("brickfill_serving", "products"),
    ],
)
def test_before_the_app_created_its_tables_every_enriched_product_is_pending(missing):
    tables = {key: value for key, value in READY.items() if key != missing}
    connection = _FakeConnection(tables)
    assert lakebase.pending_review_count(connection, *SCHEMAS) == 7
    sql = " ".join(connection.statements[-1].split())
    assert "workflow_state" not in sql and 'FROM "enrichment".product_enrichment' in sql


def test_a_review_table_the_app_has_not_migrated_yet_counts_the_legacy_way():
    tables = {**READY, ("brickfill_app", "product_review"): {"product_ean", "status", "updated_at"}}
    connection = _FakeConnection(tables)
    lakebase.pending_review_count(connection, *SCHEMAS)
    assert "workflow_state" not in connection.statements[-1]


def test_nothing_is_pending_before_the_first_result_is_loaded():
    connection = _FakeConnection({key: value for key, value in READY.items() if key[1] != "product_enrichment"})
    assert lakebase.pending_review_count(connection, *SCHEMAS) == 0
    assert not any("count(*)" in statement for statement in connection.statements)


# What the review queue counted before the fragment: the rule of the removed ``decision_applies``/``pending_reviews``,
# kept here as the oracle of the characterization below.
def _legacy_applies(decision_run, decision_at, run_id, created_at):
    if run_id is None:
        return False
    if decision_run is not None:
        return decision_run == run_id
    return decision_at is not None and created_at is not None and decision_at >= created_at


def _legacy_pending(enrichments, closed):
    return sum(
        1
        for ean, (run, created) in enrichments.items()
        if not (ean in closed and _legacy_applies(closed[ean][0], closed[ean][1], run, created))
    )


CHARACTERIZATION = {
    # name: (enriched (run, hour), review (status, run, hour) or None)
    "enriched-clean": (("r1", 10), None),
    "approved": (("r1", 10), ("APPROVED", "r1", 11)),
    "approved-then-enriched-again": (("r2", 20), ("APPROVED", "r1", 11)),
    "rejected": (("r2", 20), ("REJECTED", "r2", 21)),
    "rejected-then-enriched-again": (("r3", 30), ("REJECTED", "r2", 21)),
    "legacy-approval": (("r1", 10), ("APPROVED", None, 11)),
    "legacy-approval-before-result": (("r1", 10), ("APPROVED", None, 9)),
    "legacy-rejection": (("r1", 10), ("REJECTED", None, 12)),
    "in-review": (("r1", 10), ("IN_REVIEW", "r1", 11)),
    "pending-row": (("r1", 10), ("PENDING", "r1", 11)),
}


@pytest.fixture
def pg():
    with pg_support.database() as context:
        yield context


def test_the_capacity_count_equals_the_old_count_on_the_characterization_data(pg):
    connection, schemas = pg
    enrichments, closed, wanted = {}, {}, {}
    for name, (enriched, review) in CHARACTERIZATION.items():
        ean = pg_support.add_product(connection, schemas, enriched=enriched, review=review)
        enrichments[ean] = (enriched[0], pg_support.at(enriched[1]))
        if review and review[0] in ("APPROVED", "REJECTED"):
            closed[ean] = (review[1], pg_support.at(review[2]))
        wanted[name] = ean
    # a review of a product that was never enriched is not in the queue
    pg_support.add_product(connection, schemas, review=("APPROVED", "r0", 5))
    expected = _legacy_pending(enrichments, closed)
    assert expected == 6  # the oracle itself: clean, two re-enriched, a stale legacy approval, in review, pending row
    count = lakebase.pending_review_count(connection, schemas.app, schemas.results, schemas.serving)
    assert count == expected


def test_a_product_being_enriched_is_not_waiting_for_a_decision(pg):
    connection, schemas = pg
    connection.execute(
        f"""CREATE TABLE "{schemas.app}".work_item AS
            SELECT 'x'::text AS ean, 'RUNNING'::text AS state, NULL::text AS error_code,
                   now() AS created_at, NULL::timestamptz AS finished_at"""
    )
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10))
    connection.execute(f"""UPDATE "{schemas.app}".work_item SET ean = %s""", (ean,))
    pg_support.add_product(connection, schemas, enriched=("r1", 10))
    assert lakebase.pending_review_count(connection, schemas.app, schemas.results, schemas.serving) == 1


def test_naive_utc_still_reads_aware_timestamps():
    assert lakebase.naive_utc(datetime(2026, 10, 20, 9, 30, tzinfo=UTC)) == datetime(
        2026, 10, 20, 9, 30, tzinfo=UTC
    ).replace(tzinfo=None)


def _enrich_again(connection, schemas, ean, run, hour):
    connection.execute(
        f"""INSERT INTO "{schemas.results}".product_enrichment (ean, run_id, created_at, status, result_json)
            VALUES (%s, %s, %s, 'ENRICHED', '{{}}')""",
        (ean, run, pg_support.at(hour).replace(tzinfo=None)),
    )


def _count(connection, schemas):
    return lakebase.pending_review_count(connection, schemas.app, schemas.results, schemas.serving)


def test_legacy_fallback_counts_latest_products_not_enrichment_history(pg):
    # QA (PR #48): the old count grouped the results by EAN; a product enriched twice holds one place, not two
    connection, schemas = pg
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10))
    _enrich_again(connection, schemas, ean, "r2", 20)
    connection.execute(f'DROP TABLE "{schemas.app}".audit_event')
    assert _count(connection, schemas) == 1


def test_legacy_fallback_without_ever_approved_at_counts_each_product_once(pg):
    connection, schemas = pg
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10))
    _enrich_again(connection, schemas, ean, "r2", 20)
    connection.execute(f'ALTER TABLE "{schemas.app}".product_review DROP COLUMN ever_approved_at CASCADE')
    assert _count(connection, schemas) == 1


def test_legacy_fallback_without_the_serving_products_counts_each_product_once(pg):
    connection, schemas = pg
    ean = pg_support.add_product(connection, schemas, enriched=("r1", 10))
    _enrich_again(connection, schemas, ean, "r2", 20)
    connection.execute(f'DROP TABLE "{schemas.serving}".products')
    assert _count(connection, schemas) == 1


def test_legacy_fallback_keeps_only_products_still_in_the_catalog(pg):
    # as the old count did (its results were joined to product_input): a product the catalog dropped holds no place
    connection, schemas = pg
    pg_support.add_product(connection, schemas, enriched=("r1", 10))
    pg_support.add_product(connection, schemas, enriched=("r1", 10), in_catalog=False)
    connection.execute(f'DROP TABLE "{schemas.app}".audit_event')
    assert _count(connection, schemas) == 1
