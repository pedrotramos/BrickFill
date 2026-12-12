"""Lakebase (Postgres) connection and the reads the jobs make from the app's schema.

The app owns its schema (``LAKEBASE_APP_SCHEMA``, default ``brickfill_app``): reviews, edits, manual evidence, audit
and settings. The jobs only read it; every read tolerates tables the app has not created yet (first deploy).
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from brickfill.identifiers import pg_identifier

# The workflow state of a product is derived by ONE SQL fragment (design 4.1), shared with the app. The jobs read it
# here instead of keeping a copy of the rule: the review queue size (``pending_review_count``) and the publication
# (``publish.read_decision_rows``) both ask the fragment.
WORKFLOW_SOURCE = Path(__file__).parent / "sql" / "workflow.sql"
# The states in which a person owes a decision (REOPENED included: an approved product that changed or was enriched
# again needs a new one).
PENDING_STATES = ("AWAITING_REVIEW", "IN_REVIEW", "REOPENED")

# Stand-ins of the tables that later changes create (runs, publication marker): empty until the table exists. The
# app keeps the same text in config/lakebase-queries/_pending_*.sql (a test pins both copies together).
_PENDING_WORK_ITEM = """SELECT
  NULL::text AS ean,
  NULL::text AS state,
  NULL::text AS error_code,
  NULL::timestamptz AS created_at,
  NULL::timestamptz AS finished_at
WHERE FALSE"""
_PENDING_PUBLICATION = """SELECT
  NULL::text AS ean,
  NULL::text AS run_id,
  NULL::timestamptz AS decision_updated_at,
  NULL::timestamptz AS published_at
WHERE FALSE"""
# The products the fragment ranges over; the app keeps the same text in config/lakebase-queries/_products_base.sql.
_PRODUCTS_BASE = """SELECT gtin::text AS ean,
       product_id::text AS product_id,
       TRIM(title) AS source_title,
       NULLIF(TRIM(brand), '') AS source_brand,
       department_id::text AS department_id,
       TRIM(department) AS department,
       category_id::text AS category_id,
       TRIM(category) AS category,
       subcategory_id::text AS subcategory_id,
       TRIM(subcategory) AS subcategory
FROM {{serving}}.products
WHERE gtin IS NOT NULL
  AND NULLIF(TRIM(title), '') IS NOT NULL
  AND COALESCE(is_active, TRUE)"""

_EVENTS = re.compile(r"^--\s*@events\s+([A-Z_]+)\s+(.+?)\s*$", re.MULTILINE)


def naive_utc(value: datetime | None) -> datetime | None:
    """Lakebase returns aware timestamps and Spark naive UTC ones; compare them as naive UTC."""
    if value is not None and value.tzinfo is not None:
        return value.astimezone(UTC).replace(tzinfo=None)
    return value


def _action_events(source: str) -> list[str]:
    """The ACTION event types, as ``scripts/export_workflow_sql.py`` computes them: the declared ACTION set, or REOPEN
    plus ACTION_EXTRA."""
    declared = {name: [e.strip() for e in events.split(",") if e.strip()] for name, events in _EVENTS.findall(source)}
    return declared.get("ACTION") or [*declared["REOPEN"], *declared.get("ACTION_EXTRA", [])]


def workflow_fragment(
    app_schema: str, results_schema: str, serving_schema: str, *, work_item: bool, publication: bool
) -> str:
    """The workflow-state query of every product, with its placeholders filled (design 4.1): one row per product with
    ``ean``, ``workflow_state``, ``run_id``, ``published_run_id`` and the other columns the app reads.

    ``work_item`` and ``publication`` say whether those tables exist yet; an empty stand-in replaces a missing one.
    Schema names are validated and quoted.
    """
    app, results, serving = (pg_identifier(name) for name in (app_schema, results_schema, serving_schema))
    source = WORKFLOW_SOURCE.read_text(encoding="utf-8")
    actions = ", ".join(f"'{event}'" for event in _action_events(source))
    text = "\n".join(line for line in source.splitlines() if not line.startswith("--")).strip()
    return (
        text.replace("{{action_events}}", actions)
        .replace("{{work_item}}", f"{app}.work_item" if work_item else f"({_PENDING_WORK_ITEM})")
        .replace("{{publication}}", f"{results}.publication" if publication else f"({_PENDING_PUBLICATION})")
        .replace("{{products_base}}", _PRODUCTS_BASE.replace("{{serving}}", serving))
        .replace("{{app}}", app)
        .replace("{{results}}", results)
    )


def workflow_ready(connection: Any, app_schema: str, results_schema: str, serving_schema: str) -> bool:
    """Whether everything the fragment reads exists: the app's migrated review and audit tables and the serving
    products. False on a first deploy, before the app started or the products were synced."""
    return (
        table_exists(connection, app_schema, "product_review")
        and "ever_approved_at" in columns_of(connection, app_schema, "product_review")
        and table_exists(connection, app_schema, "audit_event")
        and table_exists(connection, results_schema, "product_enrichment")
        and table_exists(connection, serving_schema, "products")
    )


def workflow_fragment_for(connection: Any, app_schema: str, results_schema: str, serving_schema: str) -> str:
    """The fragment for what exists in this database (``workflow_ready`` is checked by the caller)."""
    return workflow_fragment(
        app_schema,
        results_schema,
        serving_schema,
        work_item=table_exists(connection, app_schema, "work_item"),
        publication=table_exists(connection, results_schema, "publication"),
    )


def pending_review_count(connection: Any, app_schema: str, results_schema: str, serving_schema: str) -> int:
    """Products waiting for a person's decision (``PENDING_STATES``): what the review queue holds, and what the
    enrichment job subtracts from the reviewers' capacity.

    Before the app created and migrated its tables (first deploy, or an app not upgraded yet) nobody can have decided
    anything, so every enriched product counts, as before the fragment existed.
    """
    if not table_exists(connection, results_schema, "product_enrichment"):
        return 0
    if workflow_ready(connection, app_schema, results_schema, serving_schema):
        fragment = workflow_fragment_for(connection, app_schema, results_schema, serving_schema)
        states = ", ".join(f"'{state}'" for state in PENDING_STATES)
        query = f"SELECT count(*) FROM ({fragment}) w WHERE w.workflow_state IN ({states})"
    else:
        query = legacy_pending_query(
            results_schema, serving_schema, table_exists(connection, serving_schema, "products")
        )
    return int(connection.execute(query).fetchone()[0])


def legacy_pending_query(results_schema: str, serving_schema: str, catalog: bool) -> str:
    """Count of the products with a result, each counted once however many times it was enriched (the queue holds
    the latest result of a product). With the serving products (``catalog``), only the ones the catalog still lists,
    as the app shows them; without it, every product with a result."""
    results = pg_identifier(results_schema)
    listed = (
        f" AND e.ean IN (SELECT b.ean FROM ({_PRODUCTS_BASE.replace('{{serving}}', pg_identifier(serving_schema))}) b)"
        if catalog
        else ""
    )
    return f"SELECT count(DISTINCT e.ean) FROM {results}.product_enrichment e WHERE e.run_id IS NOT NULL{listed}"


def connect(endpoint: str, database: str) -> Any:
    """A psycopg connection to the Lakebase endpoint, authenticated with a short-lived database credential."""
    import psycopg  # imported late: only the Lakebase steps need the driver
    from databricks.sdk import WorkspaceClient

    if not endpoint:
        raise ValueError("lakebase_endpoint is required")
    workspace = WorkspaceClient()
    host = workspace.postgres.get_endpoint(name=endpoint).status.hosts.host
    token = workspace.postgres.generate_database_credential(endpoint=endpoint).token
    user = workspace.current_user.me().user_name
    return psycopg.connect(host=host, dbname=database, user=user, password=token, sslmode="require", autocommit=False)


def table_exists(connection: Any, schema: str, table: str) -> bool:
    return bool(
        connection.execute(
            "SELECT 1 FROM information_schema.tables WHERE table_schema = %s AND table_name = %s",
            (schema, table),
        ).fetchone()
    )


def columns_of(connection: Any, schema: str, table: str) -> set[str]:
    return {
        row[0]
        for row in connection.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = %s",
            (schema, table),
        ).fetchall()
    }


def run_column(connection: Any, schema: str, table: str) -> str:
    """``run_id`` of an app table, or NULL while the app has not migrated it yet (it adds the column on start)."""
    return "run_id" if "run_id" in columns_of(connection, schema, table) else "CAST(NULL AS TEXT) AS run_id"
