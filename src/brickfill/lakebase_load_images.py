"""Copy the images task's results from Delta to ``enrichment.product_image`` and ``product_image_set`` (design §4.10).

One more loader of ``lakebase_load.LOADERS``: it creates its tables (idempotently), upserts the rows keyed
``(ean, image_id)`` with ``last_seen_run_id``, upserts the per-product set (the marker, like ``product_enrichment``) and only
then removes the ``SCRAPED`` rows of earlier runs: a photo found again keeps its row (and so the reviewer's decisions, which
key on the content hash), a photo that is gone disappears, and ``UPLOADED`` rows always persist. ``CANDIDATE`` rows are
bookkeeping of the pipeline and are never loaded. Safe to repeat.

``brickfill.lakebase_load`` imports this module, so nothing here may import it at module level (``context`` is duck typed:
``namespace``, ``schema`` (quoted), ``run_id``, ``scope``).
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Sequence
from typing import Any

from brickfill.images.store import SHARED_IMAGE_FIELDS

IMAGE_STATUSES = ("CANDIDATE", "FETCH_FAILED", "AUTO_REJECTED", "SCORED", "NORMALIZED", "FAILED")
ORIGINS = ("SCRAPED", "UPLOADED")
VERDICTS = ("GOOD", "CHECK", "POOR")


def _quoted(values: Sequence[str]) -> str:
    return ",".join(f"'{value}'" for value in values)


_CONSTRAINTS = {
    "ean": "TEXT NOT NULL",
    "image_id": "TEXT NOT NULL",
    "origin": f"TEXT NOT NULL CHECK (origin IN ({_quoted(ORIGINS)}))",
    "status": f"TEXT NOT NULL CHECK (status IN ({_quoted(IMAGE_STATUSES)}))",
    "verdict": f"TEXT CHECK (verdict IN ({_quoted(VERDICTS)}))",
}
# Postgres columns of enrichment.product_image, in the order of the INSERT (design §4.10).
IMAGE_COLUMNS: dict[str, str] = {}
for _name, _spark, _pg in SHARED_IMAGE_FIELDS:
    IMAGE_COLUMNS[_name] = _CONSTRAINTS.get(_name, _pg)
    if _name == "origin":
        IMAGE_COLUMNS["last_seen_run_id"] = "TEXT"
IMAGE_SET_COLUMNS: dict[str, str] = {
    "ean": "TEXT PRIMARY KEY",
    "run_id": "TEXT NOT NULL",
    "consistency_score": "SMALLINT",
    "selected_count": "INT",
    "outliers": "JSONB",
    "rules": "JSONB",
    "pipeline_version": "TEXT",
    "created_at": "TIMESTAMPTZ",
}
JSON_COLUMNS = frozenset({"metrics", "vision", "outliers", "rules"})
# Delta column -> Lakebase column, where the names differ
SET_SOURCE = {"outliers": "outliers_json", "rules": "rules_json"}

Reader = Callable[[str, str, str], tuple[list[dict[str, Any]], list[dict[str, Any]]]]


def ddl_statements(schema: str) -> list[str]:
    """Idempotent DDL; ``schema`` is the quoted results schema (``lakebase_load.results_schema``)."""
    image = ", ".join(f"{name} {kind}" for name, kind in IMAGE_COLUMNS.items())
    image_set = ", ".join(f"{name} {kind}" for name, kind in IMAGE_SET_COLUMNS.items())
    return [
        f"CREATE TABLE IF NOT EXISTS {schema}.product_image ({image}, PRIMARY KEY (ean, image_id))",
        f"CREATE TABLE IF NOT EXISTS {schema}.product_image_set ({image_set})",
    ]


def upsert_statement(schema: str, table: str, columns: Sequence[str], conflict: Sequence[str]) -> str:
    placeholders = ", ".join("%s::jsonb" if column in JSON_COLUMNS else "%s" for column in columns)
    updates = ", ".join(f"{c} = EXCLUDED.{c}" for c in columns if c not in conflict)
    return (
        f"INSERT INTO {schema}.{table} ({', '.join(columns)}) VALUES ({placeholders}) "
        f"ON CONFLICT ({', '.join(conflict)}) DO UPDATE SET {updates}"
    )


def purge_superseded_statement(schema: str) -> str:
    """Scraped images the product's newest run did not find again. Uploads are never touched."""
    return (
        f"DELETE FROM {schema}.product_image i USING {schema}.product_image_set s "
        "WHERE i.ean = s.ean AND i.origin = 'SCRAPED' AND i.last_seen_run_id <> s.run_id AND s.ean = ANY(%s)"
    )


def _newest(rows: Iterable[dict[str, Any]], key: tuple[str, ...]) -> list[dict[str, Any]]:
    """The last row written for each key (Delta is append-only: a repaired product may have the row twice)."""
    best: dict[tuple, dict[str, Any]] = {}
    for row in rows:
        ident = tuple(row[k] for k in key)
        stamp = (row.get("created_at") is not None, row.get("created_at"))
        old = best.get(ident)
        if old is None or stamp >= (old.get("created_at") is not None, old.get("created_at")):
            best[ident] = row
    return list(best.values())


def _image_params(row: dict[str, Any]) -> tuple:
    values = []
    for column in IMAGE_COLUMNS:
        value = row["run_id"] if column == "last_seen_run_id" else row.get(column)
        if column in ("verdict_reasons", "treatments") and value is not None:
            value = list(value)
        values.append(value)
    return tuple(values)


def _set_params(row: dict[str, Any]) -> tuple:
    values = []
    for column in IMAGE_SET_COLUMNS:
        value = row.get(SET_SOURCE.get(column, column))
        if column in JSON_COLUMNS and value is None:
            value = json.dumps([] if column == "outliers" else {})
        values.append(value)
    return tuple(values)


def spark_reader(namespace: str, run_id: str, scope: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The rows to load from Delta: the run's (``scope="run"``) or the latest of every product (``scope="all"``)."""
    from databricks.sdk.runtime import spark  # imported late: the statements above are tested without Spark

    def exists(table: str) -> bool:
        return bool(spark.catalog.tableExists(f"{namespace}.{table}"))

    if not (exists("product_image") and exists("product_image_set")):
        return [], []
    if scope == "run":
        args = {"run_id": run_id}
        images = spark.sql(
            f"SELECT * FROM {namespace}.product_image WHERE run_id = :run_id AND status <> 'CANDIDATE'", args=args
        )
        sets = spark.sql(f"SELECT * FROM {namespace}.product_image_set WHERE run_id = :run_id", args=args)
    else:
        latest = (
            f"SELECT s.* FROM {namespace}.product_image_set s JOIN "
            f"(SELECT ean, MAX(created_at) AS newest FROM {namespace}.product_image_set GROUP BY ean) l "
            "ON s.ean = l.ean AND s.created_at = l.newest"
        )
        sets = spark.sql(latest)
        images = spark.sql(
            f"SELECT i.* FROM {namespace}.product_image i WHERE i.status <> 'CANDIDATE' AND (i.origin = 'UPLOADED' "
            f"OR EXISTS (SELECT 1 FROM ({latest}) s WHERE s.ean = i.ean AND s.run_id = i.run_id))"
        )
    return [row.asDict() for row in images.toLocalIterator()], [row.asDict() for row in sets.toLocalIterator()]


def _executemany(connection: Any, statement: str, rows: list[tuple]) -> None:
    from brickfill.lakebase_load import batches  # imported late: that module imports this one

    for batch in batches(rows):
        with connection.cursor() as cursor:
            cursor.executemany(statement, batch)
        connection.commit()


def load_images(connection: Any, context: Any, *, reader: Reader | None = None) -> dict[str, int]:
    """Loader of ``lakebase_load.LOADERS``: images first, the set (marker) next, the superseded scraped rows last."""
    schema = context.schema
    for statement in ddl_statements(schema):
        connection.execute(statement)
    connection.commit()
    counts = {"product_image": 0, "product_image_set": 0}
    if context.scope == "run" and not context.run_id:
        return counts  # the enrichment run enriched nothing
    read = reader or spark_reader
    delta_images, delta_sets = read(context.namespace, context.run_id, context.scope)
    images = _newest((r for r in delta_images if r.get("status") != "CANDIDATE"), ("ean", "image_id"))
    sets = _newest(delta_sets, ("ean",))
    image_columns, set_columns = list(IMAGE_COLUMNS), list(IMAGE_SET_COLUMNS)
    _executemany(
        connection,
        upsert_statement(schema, "product_image", image_columns, ["ean", "image_id"]),
        [_image_params(r) for r in images],
    )
    counts["product_image"] = len(images)
    _executemany(
        connection,
        upsert_statement(schema, "product_image_set", set_columns, ["ean"]),
        [_set_params(r) for r in sets],
    )
    counts["product_image_set"] = len(sets)
    if sets:
        connection.execute(purge_superseded_statement(schema), ([r["ean"] for r in sets],))
        connection.commit()
    return counts


def pending_uploads(connection: Any, app_schema: str, ean: str = "") -> list[tuple[str, str, str]]:
    """``(ean, image_id, original_path)`` of the uploads the app queued (``image_upload.state = 'PENDING'``).

    Read only: ``image_upload.state`` is written by the app alone. Before the app created the table there is nothing.
    """
    from brickfill.identifiers import pg_identifier

    schema = pg_identifier(app_schema)
    exists = connection.execute("SELECT to_regclass(%s)", (f"{schema}.image_upload",)).fetchone()
    if not exists or exists[0] is None:
        return []
    where, params = ("AND product_ean = %s", (ean,)) if ean else ("", ())
    rows = connection.execute(
        f"SELECT product_ean, image_id, original_path FROM {schema}.image_upload "
        f"WHERE state IN ('PENDING', 'PROCESSING') {where} ORDER BY created_at, product_ean, image_id",
        params,
    ).fetchall()
    return [(str(r[0]), str(r[1]), str(r[2])) for r in rows]


def stage_reporter(connect: Callable[[], Any], app_schema: str, run_id: str) -> Callable[[str, str], None]:
    """``report(ean, stage)`` for the pipeline: moves the product's open work item to ``stage`` (the Runs screen shows
    IMAGES while the pictures are processed). Only the stage moves: the item stays open until the load step succeeds it."""
    from brickfill.identifiers import pg_identifier
    from brickfill.runs import STAGES

    schema = pg_identifier(app_schema)

    def report(ean: str, stage: str) -> None:
        if stage not in STAGES:
            raise ValueError(f"unknown stage {stage!r}")
        with connect() as connection:
            connection.execute(
                f"UPDATE {schema}.work_item SET stage = %s, stage_at = now() "
                "WHERE run_id = %s AND ean = %s AND state IN ('CLAIMED', 'RUNNING')",
                (stage, run_id, ean),
            )
            connection.commit()

    return report
