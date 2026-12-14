# Databricks notebook source
# MAGIC %md
# MAGIC # Publish approved products
# MAGIC Reads the review decisions and human edits straight from Lakebase and merges the **APPROVED** products
# MAGIC (the approved AI result + active human edits) into the destination Delta table that feeds the e-commerce
# MAGIC channels. An approval holds for the enrichment run the reviewer approved, and edits reopen the review in the app.
# MAGIC Rejecting a product or setting it back to pending removes its row. An approved product without a publishable
# MAGIC result (enriched again after the approval, a failed run, no catalog row) and a reopened one (IN_REVIEW: changed
# MAGIC after the approval) keep their last published version, and the job refuses to empty the destination when it
# MAGIC reads no approval at all.
# MAGIC
# MAGIC Which products are approved, reopened or rejected is the **workflow state** the app derives (one SQL fragment,
# MAGIC `src/brickfill/sql/workflow.sql`), read here from Lakebase. After the MERGE the job records what it published in
# MAGIC `<lakebase_results_schema>.publication` (product, run, decision, time, job run), which is what makes the app
# MAGIC show a product as **Published**, and removes the marker of the products it deleted.
# MAGIC
# MAGIC **Images (publish contract v2).** For each product published from its approved result, the image set a reviewer
# MAGIC confirmed for that result is copied, before the MERGE, from the evidence Volume to the published images Volume
# MAGIC (`<gtin>/<NN>-<sha8>.jpg`, write-once; a re-run copies nothing) and described in `images_json`, `image_count`,
# MAGIC `primary_image_path` and `images_version`. Images flagged for rights never publish; with
# MAGIC `images_require_rights_cleared` only the ones a reviewer cleared do. A product without images publishes with
# MAGIC `image_count = 0`.
# COMMAND ----------

# The job code lives in ../src (synced with the bundle); no wheel is built or installed.
import os
import sys

sys.path.insert(0, os.path.abspath("../src"))

# COMMAND ----------

dbutils.widgets.text("catalog", "")
dbutils.widgets.text("schema", "")
dbutils.widgets.text("lakebase_endpoint", "")
dbutils.widgets.text("lakebase_database", "databricks_postgres")
dbutils.widgets.text("lakebase_schema", "brickfill_app")
dbutils.widgets.text("destination_table", "")
# where the job finds the workflow fragment's inputs and writes the publication marker (defaults of the bundle)
dbutils.widgets.text("lakebase_results_schema", "enrichment")
dbutils.widgets.text("lakebase_serving_schema", "brickfill_serving")
dbutils.widgets.text("job_run_id", "")
# images: where the renditions are read and where the published copies go (Volumes of catalog.schema)
dbutils.widgets.text("evidence_volume", "brickfill_evidence")
dbutils.widgets.text("published_images_volume", "brickfill_published_images")
dbutils.widgets.text("images_require_rights_cleared", "false")

catalog = dbutils.widgets.get("catalog")
schema = dbutils.widgets.get("schema")
endpoint = dbutils.widgets.get("lakebase_endpoint")
database = dbutils.widgets.get("lakebase_database")
lakebase_schema = dbutils.widgets.get("lakebase_schema")
destination_table = dbutils.widgets.get("destination_table")
results_schema = dbutils.widgets.get("lakebase_results_schema")
serving_schema = dbutils.widgets.get("lakebase_serving_schema")
job_run_id = dbutils.widgets.get("job_run_id") or None  # empty: the cluster's own run id, when it reports one
evidence_volume = dbutils.widgets.get("evidence_volume")
published_images_volume = dbutils.widgets.get("published_images_volume")
require_rights_cleared = dbutils.widgets.get("images_require_rights_cleared").strip().lower() == "true"

# COMMAND ----------

# MAGIC %md
# MAGIC ## MERGE statement
# MAGIC `approved_review` (decisions with their workflow state), `active_override` and `active_manual_evidence` are
# MAGIC temporary views over the app's Lakebase tables; `approved_image` holds the images the job copied in this run.

# COMMAND ----------

from brickfill.publish import merge_statement

print(merge_statement(f"`{catalog}`.`{schema}`", destination_table))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Publish

# COMMAND ----------

from brickfill.publish import run

run(
    catalog=catalog,
    schema=schema,
    endpoint=endpoint,
    database=database,
    lakebase_schema=lakebase_schema,
    lakebase_results_schema=results_schema,
    lakebase_serving_schema=serving_schema,
    destination_table=destination_table,
    job_run_id=job_run_id,
    evidence_volume=evidence_volume,
    published_images_volume=published_images_volume,
    require_rights_cleared=require_rights_cleared,
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Result

# COMMAND ----------

from brickfill.prepare import _qualified_table

display(spark.table(_qualified_table(destination_table)).drop("attributes_json", "images_json"))
