from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping
from datetime import datetime
from typing import Any, NamedTuple

from brickfill.identifiers import identifier as _identifier
from brickfill.identifiers import pg_identifier as _pg_identifier
from brickfill.identifiers import qualified_table as _qualified_table
from brickfill.lakebase import (
    columns_of,
    connect,
    naive_utc,
    run_column,
    table_exists,
    workflow_fragment_for,
    workflow_ready,
)


def destination_ddl(destination_table: str) -> str:
    return f"""CREATE TABLE IF NOT EXISTS {_qualified_table(destination_table)} (
      product_id STRING COMMENT 'Retailer item id (v_products.product_id)',
      gtin STRING COMMENT 'GTIN of the item (v_products.gtin); key of the table',
      department STRING, category STRING, subcategory STRING,
      title STRING, short_description STRING, meta_description STRING,
      brand STRING, model STRING, supplier STRING,
      attributes_json STRING COMMENT 'Array of {{code, name, value, source, evidence}}; source is AI, HUMAN, HUMAN_NO_EVIDENCE or MISSING; evidence is a list of {{origin, url, excerpt, screenshot_path, crop_path, is_reference}} (origin AI or HUMAN; the AI reference capture first)',
      content_language STRING COMMENT 'Language the content was written in (en, pt-BR, es, ...)',
      run_id STRING, quality_score DOUBLE,
      approved_by STRING, approved_at TIMESTAMP, review_notes STRING
    ) USING DELTA
    COMMENT 'BrickFill: products approved in the review app, with the origin and evidence of every value'"""


REVIEW_VIEW = "approved_review"
OVERRIDE_VIEW = "active_override"
MANUAL_EVIDENCE_VIEW = "active_manual_evidence"


DESTINATION_COLUMNS = (
    "product_id", "gtin", "department", "category", "subcategory",
    "title", "short_description", "meta_description",
    "brand", "model", "supplier",
    "attributes_json",
    "content_language",
    "run_id", "quality_score",
    "approved_by", "approved_at", "review_notes",
)  # fmt: skip


# Columns added to the destination after the first release, ALTERed into an existing table by
# ``ensure_destination_columns`` (``CREATE TABLE IF NOT EXISTS`` keeps the old definition), like ``prepare.ADDED_COLUMNS``.
# None yet: the images columns of the publish contract v2 are added here by their own change.
DESTINATION_ADDED_COLUMNS: dict[str, str] = {}

# What the publication does with a product, by the workflow state of the shared fragment (design 4.1):
PUBLISH_STATES = ("APPROVED", "PUBLISHED")  # publish the approved result (PUBLISHED: again, the MERGE is idempotent)
KEEP_STATES = ("IN_REVIEW", "REOPENED", "ENRICHING")  # leave the last published version untouched
# every other state (rejected, waiting for review, not enriched) is not in the source: the MERGE removes the product


def _states(states: Iterable[str]) -> str:
    return ", ".join(f"'{state}'" for state in states)


def _approved_ctes(namespace: str) -> str:
    """``approved`` (the products the workflow says are APPROVED or PUBLISHED), ``latest`` (the result each approval
    holds for, when it is publishable) and ``reopened`` (the products that keep their published version: changed after
    the approval, enriched again, or being enriched), shared by the MERGE and its plan so the counts and the
    publication never disagree.

    Which products are approved is decided once, by the workflow fragment the app shares (``approved_review`` carries
    its ``workflow_state``; see ``read_decision_rows``). The result an approval holds for is the one the fragment
    names in ``run_id``; a decision saved before the app recorded the run (no run in the view) holds for a result not
    newer than it. A newer result (the product was enriched again) or a failed one (no content) is not publishable
    until a reviewer approves it.
    """
    return f"""approved AS (
    SELECT product_ean AS ean, run_id, updated_by AS approved_by, updated_at AS approved_at, notes
    FROM {REVIEW_VIEW}
    WHERE workflow_state IN ({_states(PUBLISH_STATES)})
  ), latest AS (
    SELECT c.* FROM {namespace}.product_catalog c JOIN approved a ON c.ean = a.ean
    WHERE c.run_id IS NOT NULL AND c.result_json IS NOT NULL
      AND (c.run_id = a.run_id OR (a.run_id IS NULL AND c.created_at <= a.approved_at))
  ), reopened AS (
    SELECT product_ean AS ean FROM {REVIEW_VIEW} WHERE workflow_state IN ({_states(KEEP_STATES)})
  )"""


def merge_statement(namespace: str, destination_table: str, reference_columns: bool = True) -> str:
    """MERGE that makes the destination hold the products currently APPROVED in the app, and only them.

    The source has one row per approved or reopened product. A product leaves the destination only when it is
    rejected or set back to pending. An approved product without a publishable result (``_approved_ctes``: it was
    enriched again after the approval, the new run failed, or its catalog row is missing at publication time) and a
    reopened one (``IN_REVIEW``: changed after the approval) keep their last published version untouched until a
    reviewer approves the current content.

    The effective view of a product is the approved AI result with the active human overrides applied (the app
    reopens the review whenever an edit or an evidence changes, so an approval always covers the current edits).
    Attributes without a value stay in the payload with source MISSING instead of being dropped; an attribute the
    AI marked as not applicable is published only when a reviewer edited it.
    Every value carries its evidence: an AI value keeps the sources and captures of its enrichment run plus the
    manual evidence attached to it on that run; an edited value carries the manual evidence of that edit. An edit
    without evidence (made before evidence became mandatory) is published as HUMAN_NO_EVIDENCE.
    The AI evidence of a value lists its reference capture first (``is_reference``: the one capture shown for the
    value, from its most reputable source), then the other sources by reputation. ``reference_columns`` is False for
    an evidence table the next enrichment has not upgraded yet (no reference is marked then).
    ``approved_review``, ``active_override`` and ``active_manual_evidence`` are temporary views over the app's
    Lakebase tables.
    """
    is_reference = "COALESCE(e.is_reference, false)" if reference_columns else "false"
    source_rank = "e.source_rank" if reference_columns else "CAST(NULL AS INT)"
    updates = ", ".join(f"target.{column} = source.{column}" for column in DESTINATION_COLUMNS)
    columns = ", ".join(DESTINATION_COLUMNS)
    values = ", ".join(f"source.{column}" for column in DESTINATION_COLUMNS)
    return f"""
MERGE INTO {_qualified_table(destination_table)} AS target
USING (
  WITH {_approved_ctes(namespace)}, overrides AS (
    SELECT id, product_ean AS ean, attribute_code, value
    FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY product_ean, attribute_code ORDER BY created_at DESC) AS row_number
      FROM {OVERRIDE_VIEW}
    ) WHERE row_number = 1
  ), ai_evidence AS (
    SELECT e.ean, e.attribute_code,
           transform(array_sort(collect_list(named_struct(
             'position', CASE WHEN {is_reference} THEN 0 ELSE 1000 END + COALESCE({source_rank}, 999),
             'item', named_struct(
               'origin', 'AI', 'url', e.url, 'excerpt', NULLIF(e.excerpt, ''),
               'screenshot_path', NULLIF(e.screenshot_path, ''), 'crop_path', NULLIF(e.crop_path, ''),
               'is_reference', {is_reference})))), entry -> entry.item) AS items
    FROM {namespace}.product_attribute_evidence e
    JOIN latest l ON e.run_id = l.run_id AND e.ean = l.ean
    WHERE e.capture_mode = 'ENRICHMENT'
    GROUP BY e.ean, e.attribute_code
  ), manual_evidence AS (
    SELECT product_ean AS ean, attribute_code, override_id,
           collect_list(named_struct(
             'origin', 'HUMAN', 'url', source_url, 'excerpt', excerpt,
             'screenshot_path', screenshot_path, 'crop_path', CAST(NULL AS STRING), 'is_reference', false)) AS items
    FROM {MANUAL_EVIDENCE_VIEW}
    WHERE override_id IS NOT NULL
    GROUP BY product_ean, attribute_code, override_id
  ), confirmed_evidence AS (
    -- evidence a reviewer attached to the AI value, only when it was attached on the published run
    SELECT e.product_ean AS ean, e.attribute_code,
           collect_list(named_struct(
             'origin', 'HUMAN', 'url', e.source_url, 'excerpt', e.excerpt,
             'screenshot_path', e.screenshot_path, 'crop_path', CAST(NULL AS STRING), 'is_reference', false)) AS items
    FROM {MANUAL_EVIDENCE_VIEW} e
    JOIN latest l ON l.ean = e.product_ean
    WHERE e.override_id IS NULL
      AND (e.run_id = l.run_id OR (e.run_id IS NULL AND e.created_at >= l.created_at))
    GROUP BY e.product_ean, e.attribute_code
  ), decided AS (
    SELECT ean, approved_by, approved_at, notes FROM approved
    UNION ALL
    SELECT ean, NULL, NULL, NULL FROM reopened
  ), attributes AS (
    SELECT l.ean,
           to_json(collect_list(named_struct(
             'code', a.attribute_code,
             'name', a.attribute_name,
             'value', COALESCE(o.value, a.attribute_value),
             'source', CASE WHEN o.value IS NOT NULL AND human.items IS NOT NULL THEN 'HUMAN'
                            WHEN o.value IS NOT NULL THEN 'HUMAN_NO_EVIDENCE'
                            WHEN a.attribute_value IS NOT NULL THEN 'AI' ELSE 'MISSING' END,
             'evidence', CASE
               WHEN o.value IS NOT NULL THEN COALESCE(human.items, array())
               WHEN a.attribute_value IS NULL THEN array()
               ELSE concat(
                 COALESCE(ai.items, transform(
                   from_json(a.evidence_urls_json, 'array<string>'),
                   url -> named_struct('origin', 'AI', 'url', url, 'excerpt', CAST(NULL AS STRING),
                                       'screenshot_path', CAST(NULL AS STRING), 'crop_path', CAST(NULL AS STRING),
                                       'is_reference', false))),
                 COALESCE(confirmed.items, array()))
             END))) AS items
    FROM {namespace}.product_attribute a
    JOIN latest l ON a.run_id = l.run_id AND a.ean = l.ean
    LEFT JOIN overrides o ON o.ean = a.ean AND o.attribute_code = a.attribute_code
    LEFT JOIN ai_evidence ai ON ai.ean = a.ean AND ai.attribute_code = a.attribute_code
    LEFT JOIN manual_evidence human
      ON human.ean = a.ean AND human.attribute_code = a.attribute_code AND human.override_id = o.id
    LEFT JOIN confirmed_evidence confirmed ON confirmed.ean = a.ean AND confirmed.attribute_code = a.attribute_code
    WHERE a.applicable OR o.value IS NOT NULL
    GROUP BY l.ean
  )
  SELECT d.ean AS gtin, l.product_id, l.department, l.category, l.subcategory,
         COALESCE(l.generated_title, l.source_title) AS title,
         l.short_description, l.meta_description,
         COALESCE(l.verified_brand, NULLIF(l.source_brand, '')) AS brand,
         l.model, l.supplier,
         COALESCE(t.items, '[]') AS attributes_json,
         l.content_language,
         l.run_id, l.quality_score,
         d.approved_by, CAST(d.approved_at AS TIMESTAMP) AS approved_at, d.notes AS review_notes,
         l.ean IS NOT NULL AS publishable
  FROM decided d
  LEFT JOIN latest l ON l.ean = d.ean
  LEFT JOIN attributes t ON t.ean = d.ean
) AS source
ON target.gtin = source.gtin
WHEN MATCHED AND source.publishable THEN UPDATE SET {updates}
WHEN NOT MATCHED AND source.publishable THEN INSERT ({columns}) VALUES ({values})
WHEN NOT MATCHED BY SOURCE THEN DELETE"""


class Review(NamedTuple):
    """A decision row of the app (``product_review``) and the result run it was made on."""

    status: str
    updated_by: str | None
    updated_at: datetime | None
    notes: str | None
    run_id: str | None


class AppState(NamedTuple):
    """What the publish job read from the app: counts for the report and the time of each approved decision (the
    publication marker records it)."""

    approved: int
    overrides: int
    evidence: int
    decided_at: dict[str, datetime]


def decision_rows(
    states: Mapping[str, tuple[str, str | None]], reviews: Mapping[str, Review]
) -> list[tuple[str, str, str | None, datetime | None, str | None, str | None]]:
    """The rows of the ``approved_review`` view: ``(ean, workflow_state, updated_by, updated_at, notes, run_id)`` for
    every product the publication publishes or leaves untouched; nothing for the ones it removes.

    ``states`` is what the workflow fragment says (``{ean: (workflow_state, run_id)}``, ``run_id`` being the result
    the state was derived against) and ``reviews`` the app's decision rows. A rejected or pending decision removes the
    product, whatever the state says. A product the fragment does not list (the catalog dropped it) or that has no
    result loaded yet decides by its own decision, as it did before the fragment: APPROVED and IN_REVIEW stay.
    """
    known = (*PUBLISH_STATES, *KEEP_STATES)
    rows = []
    for ean, (state, run_id) in states.items():
        review = reviews.get(ean)
        if state not in known or (review is not None and review.status in ("REJECTED", "PENDING")):
            continue
        rows.append((ean, state, *_decision_columns(review), run_id))
    for ean, review in reviews.items():
        if review.status in ("APPROVED", "IN_REVIEW") and states.get(ean, ("", None))[0] not in known:
            rows.append((ean, review.status, *_decision_columns(review), review.run_id))
    return rows


def _decision_columns(review: Review | None) -> tuple[str | None, datetime | None, str | None]:
    return (None, None, None) if review is None else (review.updated_by, review.updated_at, review.notes)


def read_decision_rows(connection: Any, app_schema: str, results_schema: str, serving_schema: str) -> list[tuple]:
    """The app's decisions with their workflow state, from Lakebase (see ``decision_rows``). Empty before the app
    created its tables; without the migrated schema the fragment needs, each decision stands for itself."""
    if not table_exists(connection, app_schema, "product_review"):
        return []
    schema = _pg_identifier(app_schema)
    if workflow_ready(connection, app_schema, results_schema, serving_schema):
        fragment = workflow_fragment_for(connection, app_schema, results_schema, serving_schema)
        fragment_columns = "w.workflow_state, w.run_id"
        join = f"LEFT JOIN ({fragment}) w ON w.ean = r.product_ean"
    else:
        fragment_columns, join = "NULL::text, NULL::text", ""
    # the app adds run_id on start; an older table has none
    decision_run = "r.run_id" if "run_id" in columns_of(connection, app_schema, "product_review") else "NULL::text"
    result = connection.execute(
        f"SELECT r.product_ean, r.status, r.updated_by, r.updated_at, r.notes, {decision_run}, "
        f"{fragment_columns} FROM {schema}.product_review r {join} "
        "WHERE r.status IN ('APPROVED', 'IN_REVIEW', 'REJECTED', 'PENDING')"
    ).fetchall()
    states, reviews = {}, {}
    for ean, status, by, at, notes, decision_run, state, result_run in result:
        reviews[ean] = Review(status, by, at, notes, decision_run)
        if state is not None:
            states[ean] = (state, result_run)
    return decision_rows(states, reviews)


def load_app_state(
    endpoint: str,
    database: str,
    app_schema: str,
    results_schema: str = "enrichment",
    serving_schema: str = "brickfill_serving",
) -> AppState:
    """Read the app's decisions straight from Lakebase and expose them as temporary views."""
    from databricks.sdk.runtime import spark
    from pyspark.sql.types import LongType, StringType, StructField, StructType, TimestampType

    schema = f'"{_identifier(app_schema)}"'
    with connect(endpoint, database) as connection:
        reviews = read_decision_rows(connection, app_schema, results_schema, serving_schema)
        overrides = connection.execute(
            f"SELECT id, product_ean, attribute_code, value, created_at FROM {schema}.attribute_override WHERE active"
        ).fetchall()
        exists = table_exists(connection, app_schema, "attribute_evidence")
        evidence = (
            connection.execute(
                f"SELECT product_ean, attribute_code, override_id, source_url, excerpt, screenshot_path, "
                f"{run_column(connection, app_schema, 'attribute_evidence')}, created_at "
                f"FROM {schema}.attribute_evidence WHERE active"
            ).fetchall()
            if exists
            else []  # the app creates the table on start; older deployments have no manual evidence yet
        )
    string, timestamp = StringType(), TimestampType()
    review_schema = StructType(
        [
            StructField("product_ean", string),
            StructField("workflow_state", string),
            StructField("updated_by", string),
            StructField("updated_at", timestamp),
            StructField("notes", string),
            StructField("run_id", string),
        ]
    )
    override_schema = StructType(
        [
            StructField("id", LongType()),
            StructField("product_ean", string),
            StructField("attribute_code", string),
            StructField("value", string),
            StructField("created_at", timestamp),
        ]
    )
    evidence_schema = StructType(
        [
            StructField("product_ean", string),
            StructField("attribute_code", string),
            StructField("override_id", LongType()),
            StructField("source_url", string),
            StructField("excerpt", string),
            StructField("screenshot_path", string),
            StructField("run_id", string),
            StructField("created_at", timestamp),
        ]
    )
    review_rows = [(r[0], r[1], r[2], naive_utc(r[3]), r[4], r[5]) for r in reviews]
    override_rows = [(r[0], r[1], r[2], r[3], naive_utc(r[4])) for r in overrides]
    evidence_rows = [(*r[:7], naive_utc(r[7])) for r in evidence]
    spark.createDataFrame(review_rows, schema=review_schema).createOrReplaceTempView(REVIEW_VIEW)
    spark.createDataFrame(override_rows, schema=override_schema).createOrReplaceTempView(OVERRIDE_VIEW)
    spark.createDataFrame(evidence_rows, schema=evidence_schema).createOrReplaceTempView(MANUAL_EVIDENCE_VIEW)
    decided_at = {r[0]: r[3] for r in reviews if r[1] in PUBLISH_STATES and r[3] is not None}
    approved = sum(1 for r in reviews if r[1] in PUBLISH_STATES)
    return AppState(approved, len(override_rows), len(evidence_rows), decided_at)


def publication_plan(namespace: str, destination_table: str) -> str:
    """Counts of what the MERGE will do, read before it runs (over the same temporary views)."""
    destination = _qualified_table(destination_table)
    return f"""
WITH {_approved_ctes(namespace)},
published AS (SELECT gtin AS ean FROM {destination})
SELECT
  (SELECT COUNT(*) FROM approved) AS approved,
  (SELECT COUNT(*) FROM latest) AS publishable,
  (SELECT COUNT(*) FROM approved a LEFT ANTI JOIN latest l ON l.ean = a.ean
     JOIN published p ON p.ean = a.ean) AS kept,
  (SELECT COUNT(*) FROM approved a LEFT ANTI JOIN latest l ON l.ean = a.ean
     LEFT ANTI JOIN published p ON p.ean = a.ean) AS waiting,
  (SELECT COUNT(*) FROM reopened r JOIN published p ON p.ean = r.ean) AS reopened,
  (SELECT COUNT(*) FROM published p LEFT ANTI JOIN approved a ON a.ean = p.ean
     LEFT ANTI JOIN reopened r ON r.ean = p.ean) AS removed,
  (SELECT COUNT(*) FROM published) AS published"""


def published_query(namespace: str) -> str:
    """The products the MERGE publishes from their approved result and the run it published (over the same temporary
    views, read after the MERGE): the rows of the publication marker."""
    return f"""
WITH {_approved_ctes(namespace)}
SELECT ean, run_id FROM latest"""


def check_plan(approved: int, published: int, reopened: int = 0) -> None:
    """Fail closed instead of emptying the destination when the app state reads as no approval at all."""
    if approved == 0 and reopened == 0 and published > 0:
        raise RuntimeError(
            f"The app has no APPROVED product but the destination has {published} published products; refusing to "
            "delete them. Check lakebase_schema and the app's product_review table. To unpublish everything on "
            "purpose, delete the rows of the destination table directly."
        )


def ensure_destination_columns(
    destination_table: str, columns: Mapping[str, str] | None = None, session: Any = None
) -> list[str]:
    """ALTER into an existing destination the columns added after the first release (``DESTINATION_ADDED_COLUMNS``;
    ``CREATE TABLE IF NOT EXISTS`` keeps the table it finds). Idempotent: columns already there (any case) are left.
    Returns the names added."""
    table = _qualified_table(destination_table)
    wanted = DESTINATION_ADDED_COLUMNS if columns is None else columns
    if not wanted:
        return []
    if session is None:
        from databricks.sdk.runtime import spark as session
    existing = {name.lower() for name in session.table(table).schema.fieldNames()}
    missing = {name: kind for name, kind in wanted.items() if _identifier(name).lower() not in existing}
    if missing:
        session.sql(
            f"ALTER TABLE {table} ADD COLUMNS ({', '.join(f'{name} {kind}' for name, kind in missing.items())})"
        )
    return list(missing)


# The publication marker (design 4.1, fact P): which decision and result each product was last published from. The app
# derives PUBLISHED from it (the marker matches the current decision) and APPROVED while it does not. The job writes
# it after the MERGE, in the results schema it owns on Lakebase.
PUBLICATION_TABLE = "publication"
_DELETE_CHUNK = 10_000


def ensure_publication_table(connection: Any, results_schema: str) -> None:
    """Create ``<results>.publication`` when it does not exist (idempotent). The schema is created by the load step;
    it is created here only when this job runs first."""
    schema = _pg_identifier(results_schema)
    if not connection.execute(
        "SELECT 1 FROM information_schema.schemata WHERE schema_name = %s", (results_schema,)
    ).fetchone():
        connection.execute(f"CREATE SCHEMA IF NOT EXISTS {schema}")
    connection.execute(
        f"""CREATE TABLE IF NOT EXISTS {schema}.{PUBLICATION_TABLE} (
          ean TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          decision_updated_at TIMESTAMPTZ NOT NULL,
          published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          publish_job_run_id TEXT
        )"""
    )


def write_publication_marker(
    connection: Any,
    results_schema: str,
    published: Mapping[str, tuple[str, datetime]],
    destination: Collection[str],
    job_run_id: str | None,
) -> tuple[int, int]:
    """Record what the MERGE just published and forget what it deleted. Returns ``(written, removed)``.

    ``published`` maps each GTIN published from an approved result to ``(run_id, decision_updated_at)``;
    ``destination`` is every GTIN the destination holds after the MERGE. A product whose marker already says the same is
    left as it is (``published_at`` keeps the time it was first published, so re-running the job changes nothing); one
    that was reopened keeps its marker with the version it published; a marker whose product left the destination is
    deleted.
    """
    schema = _pg_identifier(results_schema)
    table = f"{schema}.{PUBLICATION_TABLE}"
    existing = {
        row[0]: (row[1], naive_utc(row[2]))
        for row in connection.execute(f"SELECT ean, run_id, decision_updated_at FROM {table}").fetchall()
    }
    changed = [
        (ean, run_id, decided_at, job_run_id)
        for ean, (run_id, decided_at) in sorted(published.items())
        if existing.get(ean) != (run_id, naive_utc(decided_at))
    ]
    removed = sorted(set(existing) - set(destination))
    with connection.cursor() as cursor:
        if changed:
            cursor.executemany(
                f"""INSERT INTO {table} (ean, run_id, decision_updated_at, published_at, publish_job_run_id)
                VALUES (%s, %s, %s, now(), %s)
                ON CONFLICT (ean) DO UPDATE SET run_id = EXCLUDED.run_id,
                  decision_updated_at = EXCLUDED.decision_updated_at, published_at = EXCLUDED.published_at,
                  publish_job_run_id = EXCLUDED.publish_job_run_id""",
                changed,
            )
        for start in range(0, len(removed), _DELETE_CHUNK):
            cursor.execute(f"DELETE FROM {table} WHERE ean = ANY(%s)", (removed[start : start + _DELETE_CHUNK],))
    return len(changed), len(removed)


def current_job_run_id() -> str | None:
    """The id of the job run this notebook runs in, when the cluster reports it."""
    try:
        from databricks.sdk.runtime import spark

        return str(spark.conf.get("spark.databricks.job.runId")) or None
    except Exception:  # noqa: BLE001 - a cluster that does not report its run id (any client error) just has none
        return None


def run(
    *,
    catalog: str,
    schema: str,
    endpoint: str,
    database: str = "databricks_postgres",
    lakebase_schema: str = "brickfill_app",
    lakebase_results_schema: str = "enrichment",
    lakebase_serving_schema: str = "brickfill_serving",
    destination_table: str,
    job_run_id: str | None = None,
) -> None:
    """Publish the products approved in the app (Lakebase) to the destination Delta table, then record in
    ``<lakebase_results_schema>.publication`` what was published."""
    from databricks.sdk.runtime import spark

    namespace = f"`{_identifier(catalog)}`.`{_identifier(schema)}`"
    spark.sql(destination_ddl(destination_table))
    ensure_destination_columns(destination_table, session=spark)
    state = load_app_state(endpoint, database, lakebase_schema, lakebase_results_schema, lakebase_serving_schema)
    approved, overrides, evidence = state.approved, state.overrides, state.evidence
    plan = spark.sql(publication_plan(namespace, destination_table)).first()
    check_plan(plan["approved"], plan["published"], plan["reopened"])
    evidence_columns = {name.lower() for name in spark.table(f"{namespace}.product_attribute_evidence").columns}
    spark.sql(merge_statement(namespace, destination_table, {"is_reference", "source_rank"} <= evidence_columns))
    published = spark.table(_qualified_table(destination_table)).count()
    marks = {
        row["ean"]: (row["run_id"], state.decided_at[row["ean"]])
        for row in spark.sql(published_query(namespace)).collect()
        if row["ean"] in state.decided_at
    }
    destination = {row["gtin"] for row in spark.table(_qualified_table(destination_table)).select("gtin").collect()}
    with connect(endpoint, database) as connection:
        ensure_publication_table(connection, lakebase_results_schema)
        marked, unmarked = write_publication_marker(
            connection,
            lakebase_results_schema,
            marks,
            destination,
            job_run_id if job_run_id is not None else current_job_run_id(),
        )
    print(
        f"{approved} products approved in the app ({overrides} active edits, {evidence} manual evidence): "
        f"{plan['publishable']} published from their approved result, {plan['removed']} rejected or pending removed; "
        f"{published} rows in {destination_table}; publication marker: {marked} written, {unmarked} removed"
    )
    unverified = spark.sql(
        f"SELECT COUNT(*) AS n FROM {_qualified_table(destination_table)} "
        'WHERE attributes_json LIKE \'%"source":"HUMAN_NO_EVIDENCE"%\''
    ).first()["n"]
    if unverified:
        print(f"WARNING: {unverified} published products have edits without evidence (source HUMAN_NO_EVIDENCE)")
    if plan["kept"]:
        print(
            f"WARNING: {plan['kept']} approved products have no publishable result (enriched again after the "
            "approval, a failed run, or no catalog row); their last published version was kept. Review them again "
            "in the app to publish the current result"
        )
    if plan["reopened"]:
        print(
            f"WARNING: {plan['reopened']} published products were changed after their approval (reopened or "
            "enriched again); their last approved version was kept until a reviewer approves them again"
        )
    if plan["waiting"]:
        print(
            f"WARNING: {plan['waiting']} approved products have no publishable result and were never published; "
            "review them again in the app"
        )
