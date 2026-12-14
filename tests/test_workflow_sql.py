"""The workflow-state fragment (src/brickfill/sql/workflow.sql), exported for the app as _workflow.sql.

Two things are pinned here: the exported copy is not stale, and the fragment derives the eight workflow states of the
design (section 4.1) from stored facts. The facts-to-state matrix is shared with the app's vitest suite
(tests/fixtures/workflow_matrix.json): both run the same fragment on the same Postgres, and both must agree.

The Postgres tests run with BRICKFILL_TEST_PG=1 and the discrete BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD
variables (a throwaway database); without them they are skipped.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import secrets
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
QUERIES = ROOT / "app" / "brickfill" / "config" / "lakebase-queries"
MIGRATIONS = ROOT / "app" / "brickfill" / "server" / "migrations"
MATRIX = json.loads((ROOT / "tests" / "fixtures" / "workflow_matrix.json").read_text(encoding="utf-8"))
T0 = datetime(2026, 3, 1, tzinfo=UTC)

STATES = {
    "NOT_ENRICHED",
    "ENRICHING",
    "AWAITING_REVIEW",
    "IN_REVIEW",
    "APPROVED",
    "PUBLISHED",
    "REOPENED",
    "REJECTED",
}


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


exporter = _load("export_workflow_sql", ROOT / "scripts" / "export_workflow_sql.py")


def test_exported_fragment_is_current() -> None:
    generated = QUERIES / "_workflow.sql"
    assert generated.read_text(encoding="utf-8") == exporter.render(), (
        "app/brickfill/config/lakebase-queries/_workflow.sql is stale: run `uv run python scripts/export_workflow_sql.py`"
    )


def test_event_sets_are_defined_once_and_consistent() -> None:
    sets = exporter.parse_event_sets(exporter.SOURCE.read_text(encoding="utf-8"))
    reopen, action, neutral = set(sets["REOPEN"]), set(sets["ACTION"]), set(sets["NEUTRAL"])
    assert {
        "ATTRIBUTE_OVERRIDE_SET",
        "ATTRIBUTE_OVERRIDE_REMOVED",
        "EVIDENCE_ADDED",
        "EVIDENCE_REMOVED",
        "IMAGE_SET_SAVED",
        "IMAGE_REJECTED",
        "IMAGE_RESTORED",
        "IMAGE_UPLOADED",
        "IMAGE_RIGHTS_CHANGED",
    } <= reopen
    assert action == reopen | {"ATTRIBUTE_CHECKED", "REVIEW_STATUS_IN_REVIEW"}
    assert not action & neutral
    assert {"ENRICHMENT_REQUESTED", "REVIEW_REOPENED", "REVIEW_UPDATED"} <= neutral
    # the exported copy carries the same sets, so the app never keeps its own list
    exported = exporter.parse_event_sets((QUERIES / "_workflow.sql").read_text(encoding="utf-8"))
    assert exported == sets
    body = (QUERIES / "_workflow.sql").read_text(encoding="utf-8")
    assert "{{action_events}}" not in body and "{{reopen_events}}" not in body
    for event in action:
        assert f"'{event}'" in body


def test_matrix_covers_every_state_with_at_least_forty_rows() -> None:
    assert len(MATRIX) >= 40
    assert {row["expect"]["state"] for row in MATRIX} == STATES
    assert len({row["name"] for row in MATRIX}) == len(MATRIX)


# --- Postgres -------------------------------------------------------------------------------------------------------

ENABLED = os.environ.get("BRICKFILL_TEST_PG") == "1"


def _connect():
    import psycopg

    return psycopg.connect(
        host=os.environ.get("BRICKFILL_TEST_PG_HOST", "127.0.0.1"),
        port=int(os.environ.get("BRICKFILL_TEST_PG_PORT", "5432")),
        dbname=os.environ["BRICKFILL_TEST_PG_DATABASE"],
        user=os.environ["BRICKFILL_TEST_PG_USER"],
        password=os.environ.get("BRICKFILL_TEST_PG_PASSWORD"),
        autocommit=True,
    )


def _fragment(name: str) -> str:
    """A query-directory fragment without its comment lines, as the app's loader reads it."""
    text = (QUERIES / name).read_text(encoding="utf-8")
    return re.sub(r"^--.*\n", "", text, flags=re.MULTILINE).strip()


def _render(schemas: dict[str, str], *, work_item: bool = True, publication: bool = True) -> str:
    """The fragment with its placeholders filled, as the app does (workflow.ts renderWorkflow)."""
    text = _fragment("_workflow.sql")
    stand_in = {
        "work_item": f"({_fragment('_pending_work_item.sql')})",
        "publication": f"({_fragment('_pending_publication.sql')})",
    }
    text = text.replace("{{work_item}}", f"{schemas['app']}.work_item" if work_item else stand_in["work_item"])
    text = text.replace(
        "{{publication}}", f"{schemas['results']}.publication" if publication else stand_in["publication"]
    )
    for key in ("app", "results", "serving"):
        text = text.replace("{{" + key + "}}", schemas[key])
    return text.replace("{{products_base}}", _fragment("_products_base.sql").replace("{{serving}}", schemas["serving"]))


def _migration(name: str, schemas: dict[str, str]) -> str:
    text = (MIGRATIONS / name).read_text(encoding="utf-8")
    for key in ("app", "results", "serving"):
        text = text.replace("{{" + key + "}}", schemas[key])
    return text


@pytest.fixture(scope="module")
def database():
    if not ENABLED:
        pytest.skip("BRICKFILL_TEST_PG is not set")
    tag = f"bft_{secrets.token_hex(4)}"
    schemas = {"app": f'"{tag}_app"', "results": f'"{tag}_res"', "serving": f'"{tag}_srv"'}
    with _connect() as connection:
        for schema in schemas.values():
            connection.execute(f"CREATE SCHEMA {schema}")
        connection.execute(
            f"""CREATE TABLE {schemas["serving"]}.products (
                  gtin TEXT, product_id TEXT, title TEXT, brand TEXT, department_id TEXT, department TEXT,
                  category_id TEXT, category TEXT, subcategory_id TEXT, subcategory TEXT, is_active BOOLEAN)"""
        )
        connection.execute(
            f"CREATE TABLE {schemas['results']}.product_enrichment AS {_fragment('_pending_product_enrichment.sql')}"
        )
        connection.execute(_migration("000_baseline.sql", schemas))
        connection.execute(_migration("010_workflow.sql", schemas))
        connection.execute(f"CREATE TABLE {schemas['app']}.work_item AS {_fragment('_pending_work_item.sql')}")
        connection.execute(f"CREATE TABLE {schemas['results']}.publication AS {_fragment('_pending_publication.sql')}")
        yield connection, schemas
        for schema in schemas.values():
            connection.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")


def _at(hours: float) -> datetime:
    return T0 + timedelta(hours=hours)


_next_ean = iter(range(10**6))


def _insert_facts(connection, schemas: dict[str, str], rows: list[dict]) -> dict[str, dict]:
    """One product per row, with a GTIN no other test of the module used."""
    expected: dict[str, dict] = {}
    for row in rows:
        index = next(_next_ean)
        ean = f"789{index:010d}"
        expected[ean] = row
        connection.execute(
            f"INSERT INTO {schemas['serving']}.products (gtin, product_id, title, is_active) VALUES (%s, %s, %s, TRUE)",
            (ean, f"p{index}", f"Product {index}"),
        )
        enrichment = row.get("enrichment")
        if enrichment:
            connection.execute(
                f"""INSERT INTO {schemas["results"]}.product_enrichment (ean, run_id, created_at, status, result_json)
                    VALUES (%s, %s, %s, 'ENRICHED', '{{}}')""",
                (ean, enrichment["run"], _at(enrichment["at"]).replace(tzinfo=None)),
            )
        if row.get("open"):
            connection.execute(
                f"INSERT INTO {schemas['app']}.work_item (ean, state, created_at) VALUES (%s, %s, %s)",
                (ean, row["open"], _at(25)),
            )
        for state, at, error in row.get("items", []):
            connection.execute(
                f"""INSERT INTO {schemas["app"]}.work_item (ean, state, error_code, created_at, finished_at)
                    VALUES (%s, %s, %s, %s, %s)""",
                (ean, state, error, _at(at), _at(at)),
            )
        review = row.get("review")
        if review:
            # the trigger of 010 sets ever_approved_at on approval; the matrix states it explicitly afterwards
            connection.execute(
                f"""INSERT INTO {schemas["app"]}.product_review (product_ean, status, run_id, updated_by, updated_at)
                    VALUES (%s, %s, %s, 'matrix', %s)""",
                (ean, review["status"], review["run"], _at(review["at"])),
            )
            connection.execute(
                f"UPDATE {schemas['app']}.product_review SET ever_approved_at = %s WHERE product_ean = %s",
                (_at(review["ever"]) if review.get("ever") is not None else None, ean),
            )
        publication = row.get("publication")
        if publication:
            connection.execute(
                f"""INSERT INTO {schemas["results"]}.publication (ean, run_id, decision_updated_at, published_at)
                    VALUES (%s, %s, %s, %s)""",
                (ean, publication["run"], _at(publication["d"]), _at(publication["at"])),
            )
        for event, at in row.get("events", []):
            connection.execute(
                f"""INSERT INTO {schemas["app"]}.audit_event (product_ean, event_type, actor, created_at)
                    VALUES (%s, %s, 'matrix', %s)""",
                (ean, event, _at(at)),
            )
    return expected


def _derive(connection, schemas: dict[str, str]) -> dict[str, dict]:
    cursor = connection.execute(f"SELECT * FROM ({_render(schemas)}) w")
    names = [column.name for column in cursor.description]
    result: dict[str, dict] = {}
    for values in cursor.fetchall():
        record = dict(zip(names, values, strict=True))
        assert record["ean"] not in result, f"two rows for {record['ean']}: a product must have exactly one state"
        result[record["ean"]] = record
    return result


def test_the_fragment_outputs_the_documented_columns(database) -> None:
    connection, schemas = database
    cursor = connection.execute(f"SELECT * FROM ({_render(schemas)}) w WHERE FALSE")
    assert [column.name for column in cursor.description] == [
        "ean",
        "workflow_state",
        "state_since",
        "reason_code",
        "reason_params",
        "run_id",
        "published_run_id",
        "previously_enriched",
        "exception_code",
        "images_to_check",
        "stale_source",
        "blockers",
    ]


def test_matrix_rows_derive_their_state(database) -> None:
    connection, schemas = database
    expected = _insert_facts(connection, schemas, MATRIX)
    derived = _derive(connection, schemas)
    assert set(expected) <= set(derived)
    mismatches = []
    for ean, row in expected.items():
        record = derived[ean]
        if record["workflow_state"] != row["expect"]["state"]:
            mismatches.append((row["name"], row["expect"]["state"], record["workflow_state"]))
        for flag, value in row["expect"].get("flags", {}).items():
            if record[flag] != value:
                mismatches.append((row["name"], f"{flag}={value!r}", f"{flag}={record[flag]!r}"))
    assert not mismatches, "\n".join(f"{name}: expected {want}, got {got}" for name, want, got in mismatches)


def test_every_action_event_moves_awaiting_to_in_review_and_neutral_ones_do_not(database) -> None:
    connection, schemas = database
    sets = exporter.parse_event_sets(exporter.SOURCE.read_text(encoding="utf-8"))
    rows = [
        {"name": f"event {event}", "enrichment": {"run": "r1", "at": 10}, "events": [[event, 11]], "kind": kind}
        for kind in ("ACTION", "NEUTRAL")
        for event in sets[kind]
    ]
    expected = _insert_facts(connection, schemas, rows)
    derived = _derive(connection, schemas)
    for ean, row in expected.items():
        want = "IN_REVIEW" if row["kind"] == "ACTION" else "AWAITING_REVIEW"
        assert derived[ean]["workflow_state"] == want, row["name"]


def test_without_the_work_item_and_publication_tables_the_stand_ins_keep_the_fragment_working(database) -> None:
    connection, schemas = database
    expected = _insert_facts(connection, schemas, [MATRIX[3], MATRIX[0]])
    cursor = connection.execute(
        f"SELECT ean, workflow_state FROM ({_render(schemas, work_item=False, publication=False)}) w"
    )
    states = dict(cursor.fetchall())
    for ean, row in expected.items():
        assert states[ean] == row["expect"]["state"]
