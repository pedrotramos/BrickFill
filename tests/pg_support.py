"""A throwaway Postgres schema set for the tests that run the workflow fragment (lakebase, publish).

Enabled with ``BRICKFILL_TEST_PG=1`` plus the discrete ``BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD``
variables (design Errata E1: never a connection URL). Each use creates three uniquely named schemas (app, results,
serving), applies the app's migrations to the app schema and drops everything afterwards.
"""

from __future__ import annotations

import os
import re
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, NamedTuple

import pytest

ROOT = Path(__file__).resolve().parents[1]
QUERIES = ROOT / "app" / "brickfill" / "config" / "lakebase-queries"
MIGRATIONS = ROOT / "app" / "brickfill" / "server" / "migrations"
ENABLED = os.environ.get("BRICKFILL_TEST_PG") == "1"
T0 = datetime(2026, 3, 1, tzinfo=UTC)


class Schemas(NamedTuple):
    app: str
    results: str
    serving: str


def at(hours: float) -> datetime:
    return T0 + timedelta(hours=hours)


def connect() -> Any:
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
    text = (QUERIES / name).read_text(encoding="utf-8")
    return re.sub(r"^--.*\n", "", text, flags=re.MULTILINE).strip()


def _migration(name: str, schemas: Schemas) -> str:
    text = (MIGRATIONS / name).read_text(encoding="utf-8")
    for key in ("app", "results", "serving"):
        text = text.replace("{{" + key + "}}", f'"{getattr(schemas, key)}"')
    return text


@contextmanager
def database() -> Iterator[tuple[Any, Schemas]]:
    """A connection (autocommit) and the schemas of one test module. Skips when Postgres is not configured."""
    if not ENABLED:
        pytest.skip("BRICKFILL_TEST_PG is not set")
    tag = f"bfp_{secrets.token_hex(4)}"
    schemas = Schemas(f"{tag}_app", f"{tag}_res", f"{tag}_srv")
    with connect() as connection:
        for schema in schemas:
            connection.execute(f'CREATE SCHEMA "{schema}"')
        connection.execute(
            f"""CREATE TABLE "{schemas.serving}".products (
                  gtin TEXT, product_id TEXT, title TEXT, brand TEXT, department_id TEXT, department TEXT,
                  category_id TEXT, category TEXT, subcategory_id TEXT, subcategory TEXT, is_active BOOLEAN)"""
        )
        connection.execute(
            f'CREATE TABLE "{schemas.results}".product_enrichment AS {_fragment("_pending_product_enrichment.sql")}'
        )
        connection.execute(_migration("000_baseline.sql", schemas))
        connection.execute(_migration("010_workflow.sql", schemas))
        try:
            yield connection, schemas
        finally:
            for schema in schemas:
                connection.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')


_counter = iter(range(10**6))


def add_product(
    connection: Any,
    schemas: Schemas,
    *,
    enriched: tuple[str, float] | None = None,
    review: tuple[str, str | None, float] | None = None,
    events: tuple[tuple[str, float], ...] = (),
    in_catalog: bool = True,
) -> str:
    """One product with the facts given: ``enriched`` = (run, hour), ``review`` = (status, run, hour)."""
    ean = f"789{next(_counter):010d}"
    if in_catalog:
        connection.execute(
            f'INSERT INTO "{schemas.serving}".products (gtin, product_id, title, is_active) VALUES (%s, %s, %s, TRUE)',
            (ean, f"p-{ean}", f"Product {ean}"),
        )
    if enriched:
        run, hour = enriched
        connection.execute(
            f"""INSERT INTO "{schemas.results}".product_enrichment (ean, run_id, created_at, status, result_json)
                VALUES (%s, %s, %s, 'ENRICHED', '{{}}')""",
            (ean, run, at(hour).replace(tzinfo=None)),
        )
    if review:
        status, run, hour = review
        connection.execute(
            f"""INSERT INTO "{schemas.app}".product_review (product_ean, status, run_id, updated_by, updated_at)
                VALUES (%s, %s, %s, 'tester', %s)""",
            (ean, status, run, at(hour)),
        )
    for event, hour in events:
        connection.execute(
            f"""INSERT INTO "{schemas.app}".audit_event (product_ean, event_type, actor, created_at)
                VALUES (%s, %s, 'tester', %s)""",
            (ean, event, at(hour)),
        )
    return ean
