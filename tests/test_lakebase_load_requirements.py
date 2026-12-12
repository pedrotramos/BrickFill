"""The attribute requirements the load syncs to Lakebase carry the contract's ``unit`` and ``attribute_role``.

The app derives the default review criticality of an attribute from them (design 4.7, BE-9): a non-null unit, or a
critical role, makes it CRITICAL. They come from ``attribute_definition`` (the prepare step copies them from
``v_attributes``); a table written by an older prepare lacks them and is read as NULL, and a Lakebase table created by
an older load gets them by an idempotent ``ALTER ... ADD COLUMN IF NOT EXISTS``.
"""

from __future__ import annotations

import sys
import types
from typing import Any

import pg_support
import pytest

from brickfill.lakebase_load import (
    REQUIREMENT_COLUMNS,
    ddl_statements,
    requirement_query,
    sync_attribute_requirements,
)

NEW = ("unit", "attribute_role")


def test_the_requirement_columns_carry_unit_and_role_as_nullable_text():
    for column in NEW:
        assert REQUIREMENT_COLUMNS[column] == "TEXT"


def test_the_requirement_query_selects_unit_and_role():
    query = requirement_query("`c`.`s`")
    assert "unit" in query
    assert "attribute_role" in query
    assert "NULL AS unit" not in query


def test_an_attribute_definition_written_before_them_is_read_as_null():
    old = {"subcategory_id", "attribute_code", "attribute_name", "category_id", "subcategory", "required"}
    query = requirement_query("`c`.`s`", old)
    assert "NULL AS unit" in query
    assert "NULL AS attribute_role" in query
    assert "NULL AS" not in requirement_query("`c`.`s`", old | {"source_required", *NEW})


def test_the_ddl_adds_them_to_a_table_an_older_load_created():
    ddl = ddl_statements('"enrichment"')
    for column in NEW:
        assert f'ALTER TABLE "enrichment".attribute_requirement_source ADD COLUMN IF NOT EXISTS {column} TEXT' in ddl
    # the key columns are never ALTERed in
    assert not any("attribute_requirement_source ADD COLUMN IF NOT EXISTS subcategory_id" in s for s in ddl)


# --- on a throwaway Postgres ---------------------------------------------------------------------------------------


class _Row(dict):
    """A Spark Row stand-in: indexed by column name."""


def _fake_spark(rows: list[dict[str, Any]], available: set[str]) -> Any:
    table = types.SimpleNamespace(schema=types.SimpleNamespace(fieldNames=lambda: sorted(available)))
    queries: list[str] = []

    def sql(query: str) -> Any:
        queries.append(query)
        return types.SimpleNamespace(collect=lambda: [_Row(row) for row in rows])

    return types.SimpleNamespace(table=lambda _name: table, sql=sql, queries=queries)


@pytest.fixture
def db():
    with pg_support.database() as (connection, schemas):
        yield connection, schemas


def _columns(connection: Any, schema: str) -> dict[str, str]:
    found = connection.execute(
        """SELECT column_name, is_nullable FROM information_schema.columns
           WHERE table_schema = %s AND table_name = 'attribute_requirement_source'""",
        (schema,),
    ).fetchall()
    return dict(found)


def test_an_older_lakebase_table_gains_the_columns_and_keeps_its_rows_idempotently(db):
    connection, schemas = db
    schema = f'"{schemas.results}"'
    # the shape a load of the previous release created
    connection.execute(
        f"""CREATE TABLE {schema}.attribute_requirement_source (
              subcategory_id TEXT NOT NULL, attribute_id TEXT NOT NULL, attribute_name TEXT, category_id TEXT,
              subcategory TEXT, source_required BOOLEAN, required BOOLEAN, sort_order INT,
              synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (subcategory_id, attribute_id))"""
    )
    connection.execute(
        f"INSERT INTO {schema}.attribute_requirement_source (subcategory_id, attribute_id) VALUES ('s', 'a')"
    )
    for _ in range(2):  # running the DDL again changes nothing
        for statement in ddl_statements(schema):
            connection.execute(statement)
    columns = _columns(connection, schemas.results)
    assert columns["unit"] == "YES"
    assert columns["attribute_role"] == "YES"
    assert connection.execute(
        f"SELECT unit, attribute_role FROM {schema}.attribute_requirement_source WHERE attribute_id = 'a'"
    ).fetchall() == [(None, None)]


def _sync(connection: Any, schema: str, rows: list[dict[str, Any]], available: set[str], monkeypatch) -> Any:
    spark = _fake_spark(rows, available)
    monkeypatch.setitem(sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(spark=spark))
    count = sync_attribute_requirements(connection, "`c`.`s`", schema)
    return count, spark


def _definition(attribute_id: str, unit: str | None, role: str | None) -> dict[str, Any]:
    return {
        "subcategory_id": "sub-1",
        "attribute_id": attribute_id,
        "attribute_name": attribute_id.title(),
        "category_id": "cat-1",
        "subcategory": "Sub",
        "source_required": None,
        "required": False,
        "sort_order": 1,
        "unit": unit,
        "attribute_role": role,
    }


def test_the_sync_fills_unit_and_role_from_the_definition_and_replaces_them_on_the_next_load(db, monkeypatch):
    connection, schemas = db
    schema = f'"{schemas.results}"'
    for statement in ddl_statements(schema):
        connection.execute(statement)
    full = set(REQUIREMENT_COLUMNS) - {"attribute_id"} | {"attribute_code"}
    rows = [_definition("weight", "kg", None), _definition("size", None, "size"), _definition("note", None, None)]
    count, spark = _sync(connection, schema, rows, full, monkeypatch)
    assert count == 3
    assert "attribute_role" in spark.queries[0]
    stored = connection.execute(
        f"SELECT attribute_id, unit, attribute_role FROM {schema}.attribute_requirement_source ORDER BY attribute_id"
    ).fetchall()
    assert stored == [("note", None, None), ("size", None, "size"), ("weight", "kg", None)]
    # a later load replaces the values (the role of size changed in the source, weight left it)
    _sync(connection, schema, [_definition("size", None, "model")], full, monkeypatch)
    assert connection.execute(
        f"SELECT attribute_id, unit, attribute_role FROM {schema}.attribute_requirement_source"
    ).fetchall() == [("size", None, "model")]


def test_the_sync_of_an_older_definition_stores_null_unit_and_role(db, monkeypatch):
    connection, schemas = db
    schema = f'"{schemas.results}"'
    for statement in ddl_statements(schema):
        connection.execute(statement)
    old = {"subcategory_id", "attribute_code", "attribute_name", "category_id", "subcategory", "required", "sort_order"}
    row = {key: value for key, value in _definition("weight", None, None).items()}
    count, spark = _sync(connection, schema, [row], old, monkeypatch)
    assert count == 1
    assert "NULL AS unit" in spark.queries[0]
    assert connection.execute(f"SELECT unit, attribute_role FROM {schema}.attribute_requirement_source").fetchall() == [
        (None, None)
    ]
