"""Persistence of the images task (design §4.10): row shapes, Delta tables, the write-once file archive.

Delta is append-only: every row carries the ``run_id`` of the enrichment run it belongs to and the ``pipeline_version``
that wrote it. The enrich task appends ``CANDIDATE`` rows (free: the pages are already paid for); the images task appends
one row per candidate with its outcome and, last, one ``product_image_set`` row per product, the marker that says the
product is done for the run. A candidate row is never rewritten, so a re-run finds the markers and writes nothing.

Files are content addressed (``images/<ean>/<image_id>/...`` where ``image_id = sha256(original)[:32]``) and written once:
the same bytes always land on the same path, and a path that exists is never overwritten.

Rows that have no content hash (a download that failed, a duplicate of bytes already stored) get a URL-derived id
``u-<30 hex>`` instead, so the ``(ean, image_id)`` key of the Lakebase copy stays unique.

Nothing here imports Spark, Firecrawl or a network client: the Spark-backed store imports pyspark when it is built.
"""

from __future__ import annotations

import hashlib
import io
import re
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlsplit

from brickfill.images.models import Candidate

PIPELINE_VERSION = "images-1"
EAN_PATTERN = re.compile(r"^[0-9A-Za-z_-]{1,64}$")
IMAGE_ID_PATTERN = re.compile(r"^(?:[0-9a-f]{32}|u-[0-9a-f]{30})$")
CONTENT_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")

# (column, Spark SQL type, Postgres type). Shared by the Delta table and its Lakebase copy; the two sides add their own
# columns (Delta: run_id, candidate_id, created_at; Lakebase: last_seen_run_id).
SHARED_IMAGE_FIELDS: tuple[tuple[str, str, str], ...] = (
    ("ean", "STRING", "TEXT"),
    ("image_id", "STRING", "TEXT"),
    ("origin", "STRING", "TEXT"),
    ("source_url", "STRING", "TEXT"),
    ("source_host", "STRING", "TEXT"),
    ("page_url", "STRING", "TEXT"),
    ("page_title", "STRING", "TEXT"),
    ("source_tier", "INT", "INT"),
    ("capture_id", "STRING", "TEXT"),
    ("captured_at", "TIMESTAMP", "TIMESTAMPTZ"),
    ("discovery", "STRING", "TEXT"),
    ("alt", "STRING", "TEXT"),
    ("status", "STRING", "TEXT"),
    ("error_code", "STRING", "TEXT"),
    ("auto_reject_reason", "STRING", "TEXT"),
    ("duplicate_of", "STRING", "TEXT"),
    ("width", "INT", "INT"),
    ("height", "INT", "INT"),
    ("bytes", "INT", "INT"),
    ("format", "STRING", "TEXT"),
    ("sha256", "STRING", "TEXT"),
    ("dhash", "BIGINT", "BIGINT"),
    ("metrics", "STRING", "JSONB"),
    ("vision", "STRING", "JSONB"),
    ("verdict", "STRING", "TEXT"),
    ("verdict_reasons", "ARRAY<STRING>", "TEXT[]"),
    ("outlier_reason", "STRING", "TEXT"),
    ("proposed_selected", "BOOLEAN", "BOOLEAN"),
    ("proposed_position", "INT", "INT"),
    ("treatments", "ARRAY<STRING>", "TEXT[]"),
    ("original_path", "STRING", "TEXT"),
    ("normalized_path", "STRING", "TEXT"),
    ("preview_path", "STRING", "TEXT"),
    ("thumb_path", "STRING", "TEXT"),
    ("pipeline_version", "STRING", "TEXT"),
)
DELTA_ONLY_IMAGE_FIELDS: tuple[tuple[str, str], ...] = (
    ("run_id", "STRING"),
    ("candidate_id", "STRING"),
    ("created_at", "TIMESTAMP"),
)
DELTA_IMAGE_COLUMNS: dict[str, str] = {
    **{name: spark for name, spark, _pg in SHARED_IMAGE_FIELDS},
    **dict(DELTA_ONLY_IMAGE_FIELDS),
}
DELTA_SET_COLUMNS: dict[str, str] = {
    "ean": "STRING",
    "run_id": "STRING",
    "consistency_score": "INT",
    "selected_count": "INT",
    "outliers_json": "STRING",
    "rules_json": "STRING",
    "pipeline_version": "STRING",
    "created_at": "TIMESTAMP",
}
# validation_issue, as the enrich task writes it (the images task appends the IMAGE_* issues measured from the pixels)
DELTA_ISSUE_COLUMNS: dict[str, str] = {
    "run_id": "STRING",
    "ean": "STRING",
    "issue_code": "STRING",
    "severity": "STRING",
    "field": "STRING",
    "message": "STRING",
    "created_at": "TIMESTAMP",
    "params_json": "STRING",
}


def image_id_for(content: bytes) -> str:
    """The content-addressed id of an original: the first 32 hex characters of its SHA-256."""
    return hashlib.sha256(content).hexdigest()[:32]


def url_image_id(value: str) -> str:
    """An id for a row without content (``u-`` + 30 hex of the SHA-256 of the URL): never collides with a content id."""
    return "u-" + hashlib.sha256(value.encode("utf-8", "replace")).hexdigest()[:30]


def valid_ean(ean: str) -> bool:
    """An EAN/GTIN as the file layout accepts it: one safe path segment (no separators, dots or whitespace)."""
    return bool(EAN_PATTERN.fullmatch(ean or ""))


def blank_image_row() -> dict[str, Any]:
    """Every Delta column, empty: rows built from it always have the same keys."""
    return {name: None for name in DELTA_IMAGE_COLUMNS}


def candidate_rows(
    ean: str,
    run_id: str,
    candidates: Sequence[Candidate],
    *,
    now: datetime,
    page_meta: Mapping[str, Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """The ``CANDIDATE`` rows the enrich task writes for one product: provenance only, nothing downloaded yet.

    ``page_meta`` maps a page URL to what the capture knows about it (``title``, ``capture_id``, ``captured_at``).
    """
    meta = page_meta or {}
    rows: list[dict[str, Any]] = []
    for candidate in candidates:
        page = meta.get(candidate.page_url, {})
        row = blank_image_row()
        row.update(
            ean=ean,
            image_id=url_image_id(candidate.url),
            candidate_id=url_image_id(candidate.url),
            origin="SCRAPED",
            run_id=run_id,
            source_url=candidate.url,
            source_host=(urlsplit(candidate.url).hostname or "").lower() or None,
            page_url=candidate.page_url,
            page_title=page.get("title"),
            source_tier=candidate.source_tier,
            capture_id=page.get("capture_id"),
            captured_at=page.get("captured_at"),
            discovery=candidate.discovery,
            alt=candidate.alt or None,
            status="CANDIDATE",
            pipeline_version=PIPELINE_VERSION,
            created_at=now,
        )
        rows.append(row)
    return rows


# --- files -------------------------------------------------------------------------------------------------------


class ImageArchive:
    """The evidence Volume as the images task writes it: write-once, content-addressed, never outside its root.

    With a ``workspace`` (the Databricks SDK client) files go through the Files API with ``overwrite=False``; without,
    they go to a local directory (tests, local runs). Creating the object touches nothing.
    """

    def __init__(self, root: str, workspace: Any = None) -> None:
        self.root = root.rstrip("/")
        self.workspace = workspace
        if workspace is not None and not re.fullmatch(r"/Volumes/[^/]+/[^/]+/[^/]+", self.root):
            raise ValueError("The image archive root must identify a Unity Catalog Volume")

    def _destination(self, relative: str) -> str:
        path = Path(relative)
        if not relative or path.is_absolute() or any(part in ("", ".", "..") for part in path.parts):
            raise ValueError("Invalid image archive path")
        return f"{self.root}/{relative}"

    def _exists(self, destination: str) -> bool:
        try:
            self.workspace.files.get_metadata(destination)
        except Exception:  # noqa: BLE001 - not found, or not readable: the write that follows decides
            return False
        return True

    def write_once(self, relative: str, content: bytes) -> bool:
        """Write ``content`` at ``relative`` unless something is already there. True when this call wrote it."""
        destination = self._destination(relative)
        if self.workspace is None:
            target = Path(destination)
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                with target.open("xb") as output:
                    output.write(content)
            except FileExistsError:
                return False
            return True
        files = self.workspace.files
        if self._exists(destination):
            return False
        files.create_directory(str(Path(destination).parent))
        try:
            files.upload(destination, io.BytesIO(content), overwrite=False)
        except Exception:
            if self._exists(destination):  # lost a race with a writer of the same content-addressed file: success
                return False
            raise
        return True


# --- the stores --------------------------------------------------------------------------------------------------


class ImageStore(Protocol):
    """What the pipeline needs from Delta (a Spark-backed store in the job, a memory store in tests).

    A product's writes go in this order: image rows, measured issues, the corrected result, and the ``product_image_set``
    marker last. Each write is skipped when its rows already exist, so a task killed between two of them is repaired by the
    next run without duplicating anything.
    """

    def pending(self, run_id: str, eans: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
        """``{ean: candidate rows}`` of the products of the run that have no ``product_image_set`` yet (an empty list
        when the product has no candidate at all). Products already done are absent."""

    def has_image(self, ean: str, image_id: str, origin: str) -> bool:
        """A successful row for the key already exists (a failed attempt does not count)."""

    def has_outcome(self, run_id: str, ean: str) -> bool:
        """The run already wrote outcome rows (anything but ``CANDIDATE``) for the product."""

    def issue_rows(self, run_id: str, ean: str) -> list[dict[str, Any]]:
        """Every ``validation_issue`` row of the product for the run (the enrich task's and the measured ones)."""

    def enrichment_row(self, run_id: str, ean: str) -> dict[str, Any] | None:
        """The newest ``product_enrichment`` row of the product for the run."""

    def append_images(self, images: list[dict[str, Any]]) -> None: ...

    def append_issues(self, issues: list[dict[str, Any]]) -> None: ...

    def append_enrichment(self, row: dict[str, Any]) -> None:
        """A corrected ``product_enrichment`` row (a new version; the table stays append-only)."""

    def append_set(self, image_set: dict[str, Any]) -> None:
        """The marker: the product is done for the run. Always the last write."""


class MemoryImageStore:
    """In-memory Delta stand-in: the same contract as :class:`DeltaImageStore`, for tests and dry runs."""

    def __init__(self) -> None:
        self.images: list[dict[str, Any]] = []
        self.sets: list[dict[str, Any]] = []
        self.issues: list[dict[str, Any]] = []
        self.enrichments: list[dict[str, Any]] = []

    def add(self, rows: Iterable[dict[str, Any]]) -> None:
        self.images.extend(dict(row) for row in rows)

    def pending(self, run_id: str, eans: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
        done = {s["ean"] for s in self.sets if s["run_id"] == run_id}
        out: dict[str, list[dict[str, Any]]] = {}
        for ean in eans:
            if ean in done:
                continue
            out[ean] = [
                dict(r) for r in self.images if r["ean"] == ean and r["run_id"] == run_id and r["status"] == "CANDIDATE"
            ]
        return out

    def has_image(self, ean: str, image_id: str, origin: str) -> bool:
        return any(
            r["ean"] == ean and r["image_id"] == image_id and r["origin"] == origin and r["status"] != "FAILED"
            for r in self.images
        )

    def has_outcome(self, run_id: str, ean: str) -> bool:
        return any(r["ean"] == ean and r["run_id"] == run_id and r["status"] != "CANDIDATE" for r in self.images)

    def issue_rows(self, run_id: str, ean: str) -> list[dict[str, Any]]:
        return [dict(r) for r in self.issues if r["ean"] == ean and r["run_id"] == run_id]

    def enrichment_row(self, run_id: str, ean: str) -> dict[str, Any] | None:
        rows = [r for r in self.enrichments if r["ean"] == ean and r["run_id"] == run_id]
        return dict(max(rows, key=lambda r: (r["created_at"], r.get("revision") or 0))) if rows else None

    def append_images(self, images: list[dict[str, Any]]) -> None:
        self.images.extend(dict(r) for r in images)

    def append_issues(self, issues: list[dict[str, Any]]) -> None:
        self.issues.extend(dict(r) for r in issues)

    def append_enrichment(self, row: dict[str, Any]) -> None:
        self.enrichments.append(dict(row))

    def append_set(self, image_set: dict[str, Any]) -> None:
        self.sets.append(dict(image_set))


def _struct(columns: Mapping[str, str]):
    from pyspark.sql.types import (  # imported late: the row builders above are used without Spark
        ArrayType,
        BooleanType,
        IntegerType,
        LongType,
        StringType,
        StructField,
        StructType,
        TimestampType,
    )

    kinds = {
        "STRING": StringType(),
        "INT": IntegerType(),
        "BIGINT": LongType(),
        "BOOLEAN": BooleanType(),
        "TIMESTAMP": TimestampType(),
        "ARRAY<STRING>": ArrayType(StringType()),
    }
    return StructType([StructField(name, kinds[kind], True) for name, kind in columns.items()])


def image_schema():
    return _struct(DELTA_IMAGE_COLUMNS)


def set_schema():
    return _struct(DELTA_SET_COLUMNS)


def issue_schema():
    return _struct(DELTA_ISSUE_COLUMNS)


def _naive(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Spark timestamps without a zone (the enrich task writes them that way)."""
    fixed = []
    for row in rows:
        fixed.append(
            {k: (v.replace(tzinfo=None) if isinstance(v, datetime) and v.tzinfo else v) for k, v in row.items()}
        )
    return fixed


def table_ddl(namespace: str, table: str, columns: Mapping[str, str]) -> str:
    body = ", ".join(f"{name} {kind}" for name, kind in columns.items())
    return f"CREATE TABLE IF NOT EXISTS {namespace}.{table} ({body})"


class DeltaImageStore:
    """The Delta tables ``product_image`` and ``product_image_set`` of the working schema, through a SparkSession."""

    CHUNK = 500

    def __init__(self, spark: Any, namespace: str) -> None:
        self.spark = spark
        self.namespace = namespace

    def ensure_tables(self) -> None:
        self.spark.sql(table_ddl(self.namespace, "product_image", DELTA_IMAGE_COLUMNS))
        self.spark.sql(table_ddl(self.namespace, "product_image_set", DELTA_SET_COLUMNS))

    def _exists(self, table: str) -> bool:
        return bool(self.spark.catalog.tableExists(f"{self.namespace}.{table}"))

    def pending(self, run_id: str, eans: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
        wanted = list(dict.fromkeys(eans))
        done: set[str] = set()
        candidates: dict[str, list[dict[str, Any]]] = {}
        for start in range(0, len(wanted), self.CHUNK):
            chunk = wanted[start : start + self.CHUNK]
            markers = ", ".join(f":ean_{i}" for i in range(len(chunk)))
            args = {f"ean_{i}": ean for i, ean in enumerate(chunk)} | {"run_id": run_id}
            if self._exists("product_image_set"):
                rows = self.spark.sql(
                    f"SELECT ean FROM {self.namespace}.product_image_set WHERE run_id = :run_id AND ean IN ({markers})",
                    args=args,
                ).collect()
                done.update(str(row["ean"]) for row in rows)
            if self._exists("product_image"):
                rows = self.spark.sql(
                    f"SELECT * FROM {self.namespace}.product_image "
                    f"WHERE run_id = :run_id AND status = 'CANDIDATE' AND ean IN ({markers}) ORDER BY ean, created_at",
                    args=args,
                ).collect()
                for row in rows:
                    candidates.setdefault(str(row["ean"]), []).append(row.asDict())
        return {ean: candidates.get(ean, []) for ean in wanted if ean not in done}

    def has_image(self, ean: str, image_id: str, origin: str) -> bool:
        if not self._exists("product_image"):
            return False
        rows = self.spark.sql(
            f"SELECT 1 FROM {self.namespace}.product_image "
            "WHERE ean = :ean AND image_id = :image_id AND origin = :origin AND status <> 'FAILED' LIMIT 1",
            args={"ean": ean, "image_id": image_id, "origin": origin},
        ).collect()
        return bool(rows)

    def _append(self, rows: list[dict[str, Any]], schema: Any, table: str) -> None:
        if rows:
            self.spark.createDataFrame(_naive(rows), schema=schema).write.mode("append").saveAsTable(
                f"{self.namespace}.{table}"
            )

    def has_outcome(self, run_id: str, ean: str) -> bool:
        if not self._exists("product_image"):
            return False
        rows = self.spark.sql(
            f"SELECT 1 FROM {self.namespace}.product_image "
            "WHERE run_id = :run_id AND ean = :ean AND status <> 'CANDIDATE' LIMIT 1",
            args={"run_id": run_id, "ean": ean},
        ).collect()
        return bool(rows)

    def issue_rows(self, run_id: str, ean: str) -> list[dict[str, Any]]:
        if not self._exists("validation_issue"):
            return []
        rows = self.spark.sql(
            f"SELECT * FROM {self.namespace}.validation_issue WHERE run_id = :run_id AND ean = :ean",
            args={"run_id": run_id, "ean": ean},
        ).collect()
        return [row.asDict() for row in rows]

    def enrichment_row(self, run_id: str, ean: str) -> dict[str, Any] | None:
        rows = self.spark.sql(
            f"SELECT * FROM {self.namespace}.product_enrichment WHERE run_id = :run_id AND ean = :ean "
            "ORDER BY created_at DESC, COALESCE(revision, 0) DESC LIMIT 1",
            args={"run_id": run_id, "ean": ean},
        ).collect()
        return rows[0].asDict() if rows else None

    def append_images(self, images: list[dict[str, Any]]) -> None:
        self._append(images, image_schema(), "product_image")

    def append_issues(self, issues: list[dict[str, Any]]) -> None:
        self._append(issues, issue_schema(), "validation_issue")

    def append_enrichment(self, row: dict[str, Any]) -> None:
        table = f"{self.namespace}.product_enrichment"
        self._append([row], self.spark.table(table).schema, "product_enrichment")

    def append_set(self, image_set: dict[str, Any]) -> None:
        self._append([image_set], set_schema(), "product_image_set")
