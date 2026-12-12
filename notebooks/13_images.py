# Databricks notebook source
# MAGIC %md
# MAGIC # 2b. Product images
# MAGIC Two modes (`mode`):
# MAGIC - `run` (the `images` task of the enrichment job): for the products of `run_id`, downloads the image candidates the
# MAGIC   enrich task extracted from the pages it already captured, measures them, scores them with **one** vision call per
# MAGIC   product, proposes a consistent set (cover first) and normalizes the pictures (square canvas, flat background, no
# MAGIC   metadata). Nothing here uses Firecrawl: it spends no credits, only the model tokens of the vision calls. With
# MAGIC   `collect_images = false` the task ends at once. A failure here never stops the load to Lakebase.
# MAGIC - `uploads` (the `brickfill_images` job, started by the app): normalizes the pictures reviewers uploaded. No network,
# MAGIC   no model.
# MAGIC
# MAGIC Delta tables `product_image` and `product_image_set` are append-only; files are content addressed and write-once under
# MAGIC `images/<ean>/<image_id>/` in the evidence Volume, so a re-run writes nothing new.

# COMMAND ----------

# The job code lives in ../src (synced with the bundle); no wheel is built or installed.
import os
import sys

sys.path.insert(0, os.path.abspath("../src"))

# COMMAND ----------

dbutils.widgets.dropdown("mode", "run", ["run", "uploads"])
dbutils.widgets.text("collect_images", "true")
dbutils.widgets.text("run_id", "")
dbutils.widgets.text("ean", "")

mode = dbutils.widgets.get("mode").strip() or "run"
collect_images = dbutils.widgets.get("collect_images").strip().lower() != "false"
if mode == "run" and not collect_images:
    dbutils.notebook.exit("collect_images is false: no image was downloaded, scored or normalized")
run_id = dbutils.widgets.get("run_id").strip()
if mode == "run" and not run_id:
    dbutils.notebook.exit("The enrich task produced no run (nothing was enriched): no images to process")

# COMMAND ----------

dbutils.widgets.text("catalog", "")
dbutils.widgets.text("schema", "")
dbutils.widgets.text("model_endpoint", "")
dbutils.widgets.text("evidence_volume", "brickfill_evidence")
dbutils.widgets.text("manual_evidence_volume", "brickfill_manual_evidence")
dbutils.widgets.text("lakebase_endpoint", "")
dbutils.widgets.text("lakebase_database", "databricks_postgres")
dbutils.widgets.text("lakebase_schema", "brickfill_app")
dbutils.widgets.text("lakebase_results_schema", "enrichment")
dbutils.widgets.text("app_service_principal", "")
dbutils.widgets.text("content_language", "en")
dbutils.widgets.text("catalog_language", "")
dbutils.widgets.text("content_profile", "default")
dbutils.widgets.text("market", "")

catalog = dbutils.widgets.get("catalog")
schema = dbutils.widgets.get("schema")
model_endpoint = dbutils.widgets.get("model_endpoint").strip()
evidence_volume = dbutils.widgets.get("evidence_volume").strip()
manual_evidence_volume = dbutils.widgets.get("manual_evidence_volume").strip()
lakebase_endpoint = dbutils.widgets.get("lakebase_endpoint")
lakebase_database = dbutils.widgets.get("lakebase_database")
lakebase_schema = dbutils.widgets.get("lakebase_schema").strip() or "brickfill_app"
lakebase_results_schema = dbutils.widgets.get("lakebase_results_schema").strip() or "enrichment"
app_service_principal = dbutils.widgets.get("app_service_principal")
ean = dbutils.widgets.get("ean").strip()

namespace = f"`{catalog}`.`{schema}`"

# COMMAND ----------

import uuid
from datetime import UTC, datetime

from databricks.sdk import WorkspaceClient

from brickfill.images.pipeline import ImagePipeline, ImageSettings, ProductInput, Upload
from brickfill.images.store import DeltaImageStore, ImageArchive

workspace = WorkspaceClient()
store = DeltaImageStore(spark, namespace)
store.ensure_tables()
archive = ImageArchive(f"/Volumes/{catalog}/{schema}/{evidence_volume}", workspace)
settings = ImageSettings(enabled=True)


def now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


# COMMAND ----------

# MAGIC %md
# MAGIC ## Mode `uploads`
# MAGIC The app stored each original on the manual Volume (`manual/<ean>/images/<sha256>.<ext>`) and queued an
# MAGIC `image_upload` row. The pictures are decoded and normalized here, never in the app, and the rows are copied to
# MAGIC Lakebase straight away: a row in `enrichment.product_image` is what tells the app the upload is done.

# COMMAND ----------

if mode == "uploads":
    from pathlib import Path

    from brickfill.lakebase import connect
    from brickfill.lakebase_load import LoadContext, results_schema
    from brickfill.lakebase_load_images import load_images, pending_uploads

    MAX_UPLOAD_BYTES = 10 * 1024 * 1024
    manual_root = Path(f"/Volumes/{catalog}/{schema}/{manual_evidence_volume}")

    def read_original(relative: str) -> bytes:
        with (manual_root / relative).open("rb") as source:
            content = source.read(MAX_UPLOAD_BYTES + 1)
        if len(content) > MAX_UPLOAD_BYTES:
            raise ValueError("upload over the size limit")
        return content

    with connect(lakebase_endpoint, lakebase_database) as connection:
        queued = pending_uploads(connection, lakebase_schema, ean)
        uploads = [Upload(*item) for item in queued]
        pipeline = ImagePipeline(store, archive, settings, model=None, now=now)
        upload_run_id = str(uuid.uuid4())
        report = pipeline.run_uploads(upload_run_id, uploads, read_original)
        counts = load_images(
            connection,
            LoadContext(
                namespace=namespace,
                schema=results_schema(lakebase_results_schema),
                run_id=upload_run_id,
                scope="run",
            ),
        )
    print(f"Uploads: {len(uploads)} queued, {report.images} rows written, {report.files} files; loaded {counts}")
    dbutils.notebook.exit(f"UPLOADS_DONE: {report.images} images")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Mode `run`: the products of the enrichment run
# MAGIC Verified facts (title, brand, model, colour, category) go to the model as data, next to the photos. The product's
# MAGIC rules (job parameters and the settings saved in the app) decide the `IMAGE_*` issues measured from the pixels.

# COMMAND ----------

from brickfill.enrich import RulesResolver, load_seeds
from brickfill.images.vision import ProductFacts
from brickfill.lakebase import connect
from brickfill.settings import JobDefaults, SettingsSnapshot, read_settings

rows = spark.sql(
    f"SELECT ean, generated_title, verified_brand, model, category FROM {namespace}.product_catalog WHERE run_id = :run_id",
    args={"run_id": run_id},
).collect()
colours = {}
try:
    colour_rows = spark.sql(
        f"SELECT a.ean, a.attribute_value FROM {namespace}.product_attribute a "
        f"JOIN {namespace}.attribute_definition d ON d.attribute_code = a.attribute_code "
        "WHERE a.run_id = :run_id AND d.attribute_role = 'color' AND a.attribute_value IS NOT NULL",
        args={"run_id": run_id},
    ).collect()
    colours = {row["ean"]: row["attribute_value"] for row in colour_rows}
except Exception as exc:  # noqa: BLE001 - the colour check is optional context for the model
    print(f"WARNING: colours not read: {type(exc).__name__}")

snapshot = SettingsSnapshot()
if lakebase_endpoint:
    with connect(lakebase_endpoint, lakebase_database) as connection:
        snapshot = read_settings(connection, lakebase_schema)
defaults = JobDefaults(
    dbutils.widgets.get("content_language").strip() or "en",
    dbutils.widgets.get("catalog_language").strip(),
    dbutils.widgets.get("content_profile").strip() or "default",
    dbutils.widgets.get("market").strip().upper(),
)
resolver = RulesResolver(snapshot, defaults)
seeds = {seed.ean: seed for seed in load_seeds(namespace, ",".join(row["ean"] for row in rows))}
products = [
    ProductInput(
        row["ean"],
        ProductFacts(
            title=row["generated_title"] or "",
            brand=row["verified_brand"] or "",
            model=row["model"] or "",
            color=colours.get(row["ean"], ""),
            category=row["category"] or "",
        ),
        resolver(seeds[row["ean"]]) if row["ean"] in seeds else None,
    )
    for row in rows
]
print(f"Run {run_id}: {len(products)} products")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Check the vision model, then process
# MAGIC `check_vision_model` is the only way to a scoring request: one tiny call shaped like the real ones. If the endpoint
# MAGIC cannot take images, every picture of the run is still downloaded, measured and normalized, but marked
# MAGIC `IMG_VISION_FAILED` (CHECK, never proposed): the reviewer picks them by hand.

# COMMAND ----------

from brickfill.images.vision import VisionModelError, VisionSettings, check_vision_model
from brickfill.lakebase_load_images import stage_reporter

vision_endpoint = model_endpoint
model = None
try:
    client = workspace.serving_endpoints.get_open_ai_client()
    model = check_vision_model(client, VisionSettings(endpoint=vision_endpoint))
except VisionModelError as exc:
    print(f"WARNING: {exc}; the images are not scored")

progress = (
    stage_reporter(lambda: connect(lakebase_endpoint, lakebase_database), lakebase_schema, run_id)
    if lakebase_endpoint
    else None
)
pipeline = ImagePipeline(store, archive, settings, model=model, now=now, progress=progress)
report = pipeline.run(run_id, products)
print(
    f"{report.products} products processed, {report.images} image rows, {report.files} files written, "
    f"{len(report.no_candidates)} without candidates, {len(report.already_done)} already done; "
    f"vision {report.usage.as_dict()}"
)
dbutils.jobs.taskValues.set(key="images_products", value=report.products)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Result

# COMMAND ----------

display(spark.table(f"{namespace}.product_image_set").where(f"run_id = '{run_id}'"))
