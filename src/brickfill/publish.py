from __future__ import annotations

import hashlib
import io
import json
import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from datetime import datetime
from itertools import groupby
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

# Version of what the destination table holds (its columns and the meaning of each), next to the source contract's
# ``contract.CONTRACT_VERSION``. 2: the images columns (design 4.10). Written to the table's TBLPROPERTIES.
PUBLISH_CONTRACT_VERSION = "2"
PUBLISH_CONTRACT_PROPERTY = "brickfill.publish_contract_version"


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
      approved_by STRING, approved_at TIMESTAMP, review_notes STRING,
      images_json STRING COMMENT 'Ordered array (cover first) of {{position, role, angle, path, sha256, width, height, format, source_url, source_page_url, source_tier, origin, rights, alt}}; path is a file of the published images Volume',
      image_count INT COMMENT 'Number of published images (0: none)',
      primary_image_path STRING COMMENT 'Published Volume path of the cover (position 1); NULL without images',
      images_version STRING COMMENT 'Hash of the ordered image set: changes exactly when the published images change'
    ) USING DELTA
    COMMENT 'BrickFill: products approved in the review app, with the origin and evidence of every value'
    TBLPROPERTIES ('{PUBLISH_CONTRACT_PROPERTY}' = '{PUBLISH_CONTRACT_VERSION}')"""


def contract_version_statement(destination_table: str) -> str:
    """Stamp the publish contract version on the destination (also on a table an older release created)."""
    return (
        f"ALTER TABLE {_qualified_table(destination_table)} "
        f"SET TBLPROPERTIES ('{PUBLISH_CONTRACT_PROPERTY}' = '{PUBLISH_CONTRACT_VERSION}')"
    )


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
    "images_json", "image_count", "primary_image_path", "images_version",
)  # fmt: skip


# Columns added to the destination after the first release, ALTERed into an existing table by
# ``ensure_destination_columns`` (``CREATE TABLE IF NOT EXISTS`` keeps the old definition), like ``prepare.ADDED_COLUMNS``.
# Publish contract v2: the images (design 4.10).
DESTINATION_ADDED_COLUMNS: dict[str, str] = {
    "images_json": "STRING",
    "image_count": "INT",
    "primary_image_path": "STRING",
    "images_version": "STRING",
}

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


IMAGE_VIEW = "approved_image"

# The ``alt`` of a published image is ``"<title> - <angle label>"`` in the product's content language (a deterministic
# template, no model; English when the language has no label). Keys are the vision roles of ``images.vision``.
ANGLE_LABELS: dict[str, dict[str, str]] = {
    "en": {
        "FRONT": "Front", "BACK": "Back", "SIDE": "Side", "ANGLE": "Angle view", "DETAIL": "Detail",
        "IN_USE": "In use", "PACKAGING": "Packaging", "INFOGRAPHIC": "Infographic", "SIZE_CHART": "Size chart",
        "OTHER": "Other view",
    },
    "pt-BR": {
        "FRONT": "Frente", "BACK": "Verso", "SIDE": "Lateral", "ANGLE": "Vista em ângulo", "DETAIL": "Detalhe",
        "IN_USE": "Em uso", "PACKAGING": "Embalagem", "INFOGRAPHIC": "Infográfico", "SIZE_CHART": "Tabela de medidas",
        "OTHER": "Outra vista",
    },
    "es": {
        "FRONT": "Frente", "BACK": "Reverso", "SIDE": "Lateral", "ANGLE": "Vista en ángulo", "DETAIL": "Detalle",
        "IN_USE": "En uso", "PACKAGING": "Embalaje", "INFOGRAPHIC": "Infografía", "SIZE_CHART": "Tabla de tallas",
        "OTHER": "Otra vista",
    },
}  # fmt: skip


def _image_ctes() -> str:
    """``image_labels`` (the alt template's words) and ``images`` (one row per product: the ordered set it publishes,
    only for the result ``latest`` publishes)."""
    labels = ", ".join(
        f"('{language}', '{angle}', '{label}')"
        for language, by_angle in ANGLE_LABELS.items()
        for angle, label in by_angle.items()
    )
    return f"""image_labels AS (
    SELECT * FROM VALUES {labels} AS t(language, angle, label)
  ), images AS (
    SELECT i.ean,
           to_json(transform(array_sort(collect_list(named_struct('position', i.position, 'item', named_struct(
             'position', i.position,
             'role', CASE WHEN i.position = 1 THEN 'COVER' END,
             'angle', i.angle,
             'path', i.path,
             'sha256', i.sha256,
             'width', i.width,
             'height', i.height,
             'format', i.format,
             'source_url', i.source_url,
             'source_page_url', i.source_page_url,
             'source_tier', i.source_tier,
             'origin', i.origin,
             'rights', i.rights,
             'alt', NULLIF(concat_ws(' - ', COALESCE(l.generated_title, l.source_title), COALESCE(own.label, en.label)), '')
           )))), entry -> entry.item), map('ignoreNullFields', 'false')) AS images_json,
           CAST(COUNT(*) AS INT) AS image_count,
           min_by(i.path, i.position) AS primary_image_path,
           first(i.images_version) AS images_version
    FROM {IMAGE_VIEW} i JOIN latest l ON l.ean = i.ean AND l.run_id = i.run_id
    LEFT JOIN image_labels own ON own.language = l.content_language AND own.angle = i.angle
    LEFT JOIN image_labels en ON en.language = 'en' AND en.angle = i.angle
    GROUP BY i.ean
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

    Images (publish contract v2): ``approved_image`` is the temporary view of the renditions the job has just copied
    to the published Volume (``copy_images``), one row per image of the confirmed set of the result being published.
    A product without one publishes ``image_count = 0`` and ``images_json = '[]'``; a reopened one keeps the images
    of its last published version with the rest of its row.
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
  ), {_image_ctes()}
  SELECT d.ean AS gtin, l.product_id, l.department, l.category, l.subcategory,
         COALESCE(l.generated_title, l.source_title) AS title,
         l.short_description, l.meta_description,
         COALESCE(l.verified_brand, NULLIF(l.source_brand, '')) AS brand,
         l.model, l.supplier,
         COALESCE(t.items, '[]') AS attributes_json,
         l.content_language,
         l.run_id, l.quality_score,
         d.approved_by, CAST(d.approved_at AS TIMESTAMP) AS approved_at, d.notes AS review_notes,
         COALESCE(img.images_json, '[]') AS images_json,
         COALESCE(img.image_count, 0) AS image_count,
         img.primary_image_path,
         COALESCE(img.images_version, '{images_version([])}') AS images_version,
         l.ean IS NOT NULL AS publishable
  FROM decided d
  LEFT JOIN latest l ON l.ean = d.ean
  LEFT JOIN attributes t ON t.ean = d.ean
  LEFT JOIN images img ON img.ean = d.ean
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


# --- Images (publish contract v2, design 4.10) -------------------------------------------------------------------------
# What publishes: the effective set (a person's decision wins, else the agent's proposal) of a product whose set a
# reviewer confirmed for the very result being published, restricted to the selected images that have a rendition and
# were not rejected, never ``FLAGGED`` and, when ``images.require_rights_cleared`` is on, only ``CLEARED``. The renditions
# are copied (write-once, content-named) to the published Volume before the MERGE, so a crash leaves unreferenced files,
# never a row pointing to a missing file.

RIGHTS_STATES = ("NOT_CHECKED", "CLEARED", "FLAGGED")
_FAILED_IMAGE_STATUSES = ("FETCH_FAILED", "FAILED")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_CONTENT_ID = re.compile(r"^[0-9a-f]{32}$")
_EAN = re.compile(r"^[0-9A-Za-z_-]{1,64}$")  # images.store.EAN_PATTERN: the only characters a path segment gets
_RENDITION_FORMATS = {"jpg": ("JPEG", "jpeg"), "webp": ("WEBP", "webp")}  # extension -> (Pillow format, published)
_MAX_RENDITION_PIXELS = 50_000_000
_IMAGE_VIEW_SCHEMA = (
    "ean STRING, run_id STRING, position INT, angle STRING, path STRING, sha256 STRING, width INT, height INT, "
    "format STRING, source_url STRING, source_page_url STRING, source_tier INT, origin STRING, rights STRING, "
    "images_version STRING"
)
_IMAGE_VIEW_COLUMNS = tuple(part.split()[0] for part in _IMAGE_VIEW_SCHEMA.split(", "))


class PublishImage(NamedTuple):
    """One image of a product's publishable set, numbered 1..n (1 is the cover)."""

    ean: str
    image_id: str
    position: int
    role: str | None  # the angle the vision step saw (FRONT, SIDE, ...); None for an upload
    origin: str
    rights: str
    source_path: str  # the rendition, relative to the evidence Volume
    sha256: str  # content hash of the source image (image_id is its first 32 characters)
    extension: str
    source_url: str | None
    source_page_url: str | None
    source_tier: int | None


class ImageSet(NamedTuple):
    run_id: str  # the result the reviewer confirmed the set for
    images: list[PublishImage]


class CopyReport(NamedTuple):
    copied: int  # files written to the published Volume
    skipped: int  # already there (a re-run copies nothing)
    rows: list[dict[str, Any]]  # the rows of the ``approved_image`` view


def _rendition(row: Mapping[str, Any]) -> tuple[str, str] | None:
    """``(source_path, extension)`` of the row's rendition, or None when anything about it looks wrong: the path must be
    the one the images task writes for this very product and image (no traversal, no other product's file)."""
    ean, image_id, path, sha = (row.get(k) for k in ("ean", "image_id", "normalized_path", "sha256"))
    if not (
        isinstance(ean, str) and _EAN.fullmatch(ean) and isinstance(image_id, str) and _CONTENT_ID.fullmatch(image_id)
    ):
        return None
    if not (isinstance(sha, str) and _SHA256.fullmatch(sha) and sha.startswith(image_id)):
        return None
    match = re.fullmatch(rf"images/{re.escape(ean)}/{re.escape(image_id)}/normalized\.(jpg|webp)", str(path or ""))
    return (match.group(0), match.group(1)) if match else None


def effective_images(rows: Iterable[Mapping[str, Any]], require_rights_cleared: bool) -> list[PublishImage]:
    """The publishable images of one product's current rows (``read_image_sets`` reads them), ordered by position with
    the cover first and renumbered 1..n. Mirrors the app's ``effectiveOf`` (server/images/store.ts)."""
    chosen = []
    for row in rows:
        decided = bool(row.get("has_decision"))
        if decided:
            rejected = row.get("reject_reason") is not None
            selected, position = bool(row.get("d_selected")), row.get("d_position")
            rights = row.get("rights_state") or "NOT_CHECKED"
        else:
            rejected = row.get("status") == "AUTO_REJECTED" or row.get("verdict") == "POOR"
            selected, position, rights = bool(row.get("proposed_selected")), row.get("proposed_position"), "NOT_CHECKED"
        rendition = _rendition(row)
        if not selected or rejected or rendition is None or row.get("status") in _FAILED_IMAGE_STATUSES:
            continue
        if rights not in RIGHTS_STATES or rights == "FLAGGED" or (require_rights_cleared and rights != "CLEARED"):
            continue
        chosen.append((position if isinstance(position, int) else None, row, rendition, rights))
    chosen.sort(key=lambda item: (item[0] is None, item[0] or 0, item[1]["image_id"]))
    images = []
    for number, (_position, row, (path, extension), rights) in enumerate(chosen, start=1):
        role = row.get("role")
        tier = row.get("source_tier")
        images.append(
            PublishImage(
                ean=row["ean"],
                image_id=row["image_id"],
                position=number,
                role=role if role in ANGLE_LABELS["en"] else None,
                origin="UPLOADED" if row.get("origin") == "UPLOADED" else "SCRAPED",
                rights=rights,
                source_path=path,
                sha256=row["sha256"],
                extension=extension,
                source_url=row.get("source_url"),
                source_page_url=row.get("page_url"),
                source_tier=tier if isinstance(tier, int) else None,
            )
        )
    return images


_IMAGE_QUERY_COLUMNS = (
    "ean", "image_id", "origin", "status", "verdict", "proposed_selected", "proposed_position", "normalized_path",
    "sha256", "source_url", "page_url", "source_tier", "role", "confirmed_run",
    "has_decision", "d_selected", "d_position", "reject_reason", "rights_state",
)  # fmt: skip


def read_image_sets(
    connection: Any,
    app_schema: str,
    results_schema: str,
    runs: Mapping[str, str],
    require_rights_cleared: bool,
) -> dict[str, ImageSet]:
    """The publishable image set of each product of ``runs`` (``{ean: run_id of the result being published}``), from
    Lakebase: ``<results>.product_image`` overlaid with the app's ``image_decision``, only for a product whose
    ``image_set_confirmation`` names that same run (an unconfirmed set never publishes: the agent's proposal alone
    publishes nothing). Empty before the images tables exist; products with nothing to publish are absent."""
    if not runs or not (
        table_exists(connection, results_schema, "product_image")
        and table_exists(connection, app_schema, "image_set_confirmation")
    ):
        return {}
    app, results = _pg_identifier(app_schema), _pg_identifier(results_schema)
    if table_exists(connection, app_schema, "image_decision"):
        decision_columns = "d.product_ean IS NOT NULL, d.selected, d.position, d.reject_reason, d.rights_state"
        decision_join = f"LEFT JOIN {app}.image_decision d ON d.product_ean = i.ean AND d.image_id = i.image_id"
    else:
        decision_columns, decision_join = "FALSE, NULL::boolean, NULL::int, NULL::text, NULL::text", ""
    statement = (
        "SELECT i.ean, i.image_id, i.origin, i.status, i.verdict, i.proposed_selected, i.proposed_position, "
        "i.normalized_path, i.sha256, i.source_url, i.page_url, i.source_tier, i.vision->>'role', c.run_id, "
        f"{decision_columns} FROM {results}.product_image i "
        f"JOIN {app}.image_set_confirmation c ON c.product_ean = i.ean {decision_join} "
        "WHERE i.ean = ANY(%s) AND (i.origin = 'UPLOADED' OR i.last_seen_run_id = c.run_id)"
    )
    by_product: dict[str, list[dict[str, Any]]] = {}
    eans = sorted(runs)
    for start in range(0, len(eans), _DELETE_CHUNK):
        for values in connection.execute(statement, (eans[start : start + _DELETE_CHUNK],)).fetchall():
            row = dict(zip(_IMAGE_QUERY_COLUMNS, values, strict=True))
            if row["confirmed_run"] == runs.get(row["ean"]):
                by_product.setdefault(row["ean"], []).append(row)
    sets = {}
    for ean, rows in by_product.items():
        images = effective_images(rows, require_rights_cleared)
        if images:
            sets[ean] = ImageSet(runs[ean], images)
    return sets


def published_name(position: int, sha256: str, extension: str) -> str:
    """``<NN>-<sha8>.<ext>``: the position in the set and the content hash, so a file is never rewritten."""
    return f"{position:02d}-{sha256[:8]}.{extension}"


def images_version(images: Sequence[tuple[str, str]]) -> str:
    """Hash of an ordered set of ``(published path, sha256)``: equal sets, equal versions; any change, a new one."""
    return hashlib.sha256("\n".join(f"{path}|{sha}" for path, sha in images).encode()).hexdigest()[:16]


class PublishedFile(NamedTuple):
    """What the destination says a published path holds."""

    width: int
    height: int
    sha256: str | None  # None: the row does not say (unknown owner, checked against the bytes before any reuse)


def published_sizes(rows: Iterable[Any]) -> dict[str, PublishedFile]:
    """``{path: PublishedFile}`` of the images the destination already lists: a re-run takes the size of a published
    file from there instead of downloading it, and the full hash tells whose file the path holds (the name carries only
    8 characters of it). Malformed values are ignored; a malformed or missing hash is unknown (None)."""
    files: dict[str, PublishedFile] = {}
    for row in rows:
        try:
            images = json.loads(row["images_json"] or "[]")
        except (KeyError, IndexError, ValueError, TypeError):
            continue
        for image in images if isinstance(images, list) else []:
            if not isinstance(image, dict):
                continue
            path, width, height, sha = (image.get(k) for k in ("path", "width", "height", "sha256"))
            if isinstance(path, str) and isinstance(width, int) and isinstance(height, int):
                files[path] = PublishedFile(
                    width, height, sha if isinstance(sha, str) and _SHA256.fullmatch(sha) else None
                )
    return files


def rendition_size(content: bytes, extension: str) -> tuple[int, int]:
    """Width and height of a rendition read from its header; ``ValueError`` when the bytes are not that format."""
    from PIL import Image

    expected = _RENDITION_FORMATS[extension][0]
    try:
        with Image.open(io.BytesIO(content)) as image:
            image_format, size = image.format, image.size
    except Exception as exc:  # any decoder error means the file is not a rendition
        raise ValueError(f"The rendition is not a readable {expected} image") from exc
    if image_format != expected or size[0] * size[1] > _MAX_RENDITION_PIXELS or min(size) < 1:
        raise ValueError(f"The rendition is not a valid {expected} image")
    return size


def _file_exists(workspace: Any, path: str) -> bool:
    try:
        workspace.files.get_metadata(path)
    except Exception:  # noqa: BLE001 - not found (or not readable): the write-once upload that follows decides
        return False
    return True


def _download(workspace: Any, path: str) -> bytes:
    response = workspace.files.download(path)
    contents = response.contents
    try:
        return contents.read()
    finally:
        close = getattr(contents, "close", None)
        if close is not None:
            close()


class ImageCollisionError(RuntimeError):
    """A published path already holds another image's file (same position, same 8-character hash prefix)."""


def _collision(destination: str, image: PublishImage, why: str) -> ImageCollisionError:
    return ImageCollisionError(
        f"Published image name collision at {destination}: it {why}, not image {image.image_id} (sha256 "
        f"{image.sha256}). Nothing was copied or published; move or remove that file after checking which product it "
        "belongs to, then run the job again"
    )


def copy_images(
    workspace: Any,
    evidence_root: str,
    published_root: str,
    sets: Mapping[str, ImageSet],
    known_sizes: Mapping[str, PublishedFile] | None = None,
) -> CopyReport:
    """Copy each publishable rendition to ``<published_root>/<gtin>/<NN>-<sha8>.<ext>`` (Files API, never overwriting)
    and return the rows of the ``approved_image`` view.

    Fail closed on name collisions (the name carries 8 characters of the hash): every destination that already exists
    is checked first, before any file of the run is written. One the destination lists with the same full hash is reused
    (a re-run copies and downloads nothing); with another hash it is a collision. One whose hash is unknown (a legacy row
    without it, or no row: a crash between the copy and the MERGE) is reused only when its bytes are the source's (a
    legacy row whose size differs is a collision without downloading the file). Any collision raises
    :class:`ImageCollisionError`, any read or write failure its own error, before the MERGE references anything."""
    known = known_sizes or {}
    planned: list[tuple[str, ImageSet, PublishImage, str]] = []
    for ean in sorted(sets):
        for image in sets[ean].images:
            name = published_name(image.position, image.sha256, image.extension)
            planned.append((ean, sets[ean], image, f"{published_root}/{ean}/{name}"))
    destinations = [item[3] for item in planned]
    if len(set(destinations)) != len(destinations):
        duplicate = next(d for d in destinations if destinations.count(d) > 1)
        raise _collision(duplicate, next(i[2] for i in planned if i[3] == duplicate), "is wanted by two images")
    # 1. check what is already there; nothing is written yet
    sizes: dict[str, tuple[int, int]] = {}
    for _ean, _set, image, destination in planned:
        if not _file_exists(workspace, destination):
            continue
        prior = known.get(destination)
        if prior is not None and prior.sha256 is not None:
            if prior.sha256 != image.sha256:
                raise _collision(destination, image, f"holds sha256 {prior.sha256}")
            sizes[destination] = (prior.width, prior.height)
            continue
        content = _download(workspace, f"{evidence_root}/{image.source_path}")
        size = rendition_size(content, image.extension)
        if prior is not None and (prior.width, prior.height) != tuple(size):
            raise _collision(destination, image, f"is listed as {prior.width}x{prior.height}")
        if _download(workspace, destination) != content:
            raise _collision(destination, image, "holds other bytes")
        sizes[destination] = size
    # 2. copy what is missing
    copied = 0
    for _ean, _set, image, destination in planned:
        if destination in sizes:
            continue
        content = _download(workspace, f"{evidence_root}/{image.source_path}")
        sizes[destination] = rendition_size(content, image.extension)
        workspace.files.create_directory(destination.rsplit("/", 1)[0])
        try:
            workspace.files.upload(destination, io.BytesIO(content), overwrite=False)
        except Exception:
            if not _file_exists(workspace, destination):
                raise
            if _download(workspace, destination) != content:  # a concurrent writer of another image
                raise _collision(destination, image, "was just written with other bytes") from None
            continue  # a concurrent writer of the same content
        copied += 1
    rows: list[dict[str, Any]] = []
    for ean, items in groupby(planned, key=lambda item: item[0]):  # planned is in product order
        entries = [
            {
                "ean": ean,
                "run_id": image_set.run_id,
                "position": image.position,
                "angle": image.role,
                "path": destination,
                "sha256": image.sha256,
                "width": int(sizes[destination][0]),
                "height": int(sizes[destination][1]),
                "format": _RENDITION_FORMATS[image.extension][1],
                "source_url": image.source_url,
                "source_page_url": image.source_page_url,
                "source_tier": image.source_tier,
                "origin": image.origin,
                "rights": image.rights,
            }
            for _ean, image_set, image, destination in items
        ]
        version = images_version([(entry["path"], entry["sha256"]) for entry in entries])
        rows += [{**entry, "images_version": version} for entry in entries]
    return CopyReport(copied, len(planned) - copied, rows)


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
    evidence_volume: str = "brickfill_evidence",
    published_images_volume: str = "brickfill_published_images",
    require_rights_cleared: bool = False,
    workspace: Any = None,
) -> None:
    """Publish the products approved in the app (Lakebase) to the destination Delta table, then record in
    ``<lakebase_results_schema>.publication`` what was published.

    Order (design 4.10): upgrade and stamp the destination, read the app, copy the images of the products being
    published to the published Volume, MERGE, then write the marker. ``require_rights_cleared`` publishes only images
    whose rights a reviewer CLEARED (``FLAGGED`` ones never publish)."""
    from databricks.sdk.runtime import spark

    namespace = f"`{_identifier(catalog)}`.`{_identifier(schema)}`"
    volumes = f"/Volumes/{_identifier(catalog)}/{_identifier(schema)}"
    evidence_root = f"{volumes}/{_identifier(evidence_volume)}"
    published_root = f"{volumes}/{_identifier(published_images_volume)}"
    destination_name = _qualified_table(destination_table)
    spark.sql(destination_ddl(destination_table))
    ensure_destination_columns(destination_table, session=spark)
    spark.sql(contract_version_statement(destination_table))
    state = load_app_state(endpoint, database, lakebase_schema, lakebase_results_schema, lakebase_serving_schema)
    approved, overrides, evidence = state.approved, state.overrides, state.evidence
    plan = spark.sql(publication_plan(namespace, destination_table)).first()
    check_plan(plan["approved"], plan["published"], plan["reopened"])
    # the products published from their approved result and its run (the same rule as the MERGE; the MERGE does not
    # change it): their images are copied now, and they are the rows of the marker afterwards
    latest = {row["ean"]: row["run_id"] for row in spark.sql(published_query(namespace)).collect()}
    with connect(endpoint, database) as connection:
        sets = read_image_sets(connection, lakebase_schema, lakebase_results_schema, latest, require_rights_cleared)
    sets = {ean: image_set for ean, image_set in sets.items() if latest.get(ean) == image_set.run_id}
    if workspace is None and sets:
        from databricks.sdk import WorkspaceClient

        workspace = WorkspaceClient()
    known = published_sizes(spark.table(destination_name).select("images_json").collect()) if sets else {}
    copy = copy_images(workspace, evidence_root, published_root, sets, known)
    view_rows = [tuple(row[column] for column in _IMAGE_VIEW_COLUMNS) for row in copy.rows]
    spark.createDataFrame(view_rows, schema=_IMAGE_VIEW_SCHEMA).createOrReplaceTempView(IMAGE_VIEW)
    evidence_columns = {name.lower() for name in spark.table(f"{namespace}.product_attribute_evidence").columns}
    spark.sql(merge_statement(namespace, destination_table, {"is_reference", "source_rank"} <= evidence_columns))
    published = spark.table(destination_name).count()
    marks = {ean: (run_id, state.decided_at[ean]) for ean, run_id in latest.items() if ean in state.decided_at}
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
        f"{published} rows in {destination_table}; publication marker: {marked} written, {unmarked} removed; "
        f"images: {len(copy.rows)} published for {len(sets)} products ({copy.copied} copied, {copy.skipped} already "
        f"in {published_images_volume})"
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
