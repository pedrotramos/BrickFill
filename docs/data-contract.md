# Data contract

BrickFill never reads a retailer's ERP, PIM or e-commerce tables directly. Everything downstream (the enrichment
job, the Lakebase synced table, the review app and the publication) reads three **canonical views** in Unity
Catalog:

| View | One row per | Primary key | Used for |
| --- | --- | --- | --- |
| `v_products` | sellable item | `product_id` (`gtin` unique) | What to enrich; the catalog the app lists |
| `v_attributes` | attribute × subcategory where it applies | `attribute_id, subcategory_id` | Which attributes to research for a product, required flag, unit, role |
| `v_attribute_options` | allowed value of an attribute | `attribute_id, option_id` | Controlled vocabularies: a published value must match one option |

Contract v2 adds one **optional** view. An adapter that does not define it stays valid, and the job neither creates
nor checks it:

| View | One row per | Primary key | Used for |
| --- | --- | --- | --- |
| `v_product_signals` | product | `product_id` | Impact: `visits_30d`, `units_30d`, `revenue_30d`, `margin_30d` (all nullable) order the catalog and pick what to enrich first |

A retailer onboards by writing an **adapter**: three `SELECT` statements over its own tables that return the
canonical column names (plus the optional one). The **BrickFill · Source contract** job wraps them in documented
views and validates the data.

**Reference.** The full column reference, adapter instructions and contract checks are generated from
`src/brickfill/contract.py` into [`adapters/README.md`](../adapters/README.md). It covers every column, type,
nullability and meaning, plus the allowed values of `value_type` and `attribute_role`. Every column also carries its
comment in Catalog Explorer.

## Design choices

- **Ids and names are separate.**
  - Attributes apply to a `subcategory_id`, not a name, so two subcategories with the same name in different
    categories never collide.
  - Department and category names are kept for display and for profile rules that match by name.
- **GTIN is the enrichment key.** `gtin` must be a valid GTIN-8/12/13/14 and unique across active products.
  `product_id` is the retailer's own key, carried to the destination table for the join back.
- **Brand is optional.**
  - When `brand` is NULL, the agent discovers the brand with evidence.
  - When `brand` is present, it is sent to the agent as a hint and helps rank search results. The published
    `verified_brand` still comes from the extracted sources.
- **Vocabularies are opt-in.**
  - An attribute with at least one active option is a controlled vocabulary.
  - `allows_free_text = TRUE` turns its options into suggestions.
- **Required flags are explicit booleans.** The adapter converts the retailer's own flags (`'Y'/'N'`, `'S'/'N'`,
  `1/0`). NULL falls back to the `attributes_required_default` job parameter.
- **Units and roles are data, not heuristics.**
  - `unit` tells the matcher that `16.4` and `16.4 cm` are the same value.
  - `attribute_role` (brand, manufacturer, supplier, model, color, size, taxonomy, other) drives brand aliases and the
    taxonomy guard.
- **Impact is optional and ranked at load.**
  - The Lakebase load copies `v_product_signals` into `enrichment.product_signal`, replacing the table every time.
  - `impact_pct` is the percentile (0 to 100) of one metric. The default is the first informed column in the order
    `margin`, `revenue`, `units`, `visits`. Reading the `impact.metric` setting is a known gap (post-1.0).
  - A product without a value for the metric has no impact and is listed after the ranked ones. Without the view the
    app hides the impact column.
- **Inactive items are skipped.** `is_active = FALSE` excludes an item from enrichment and from the app, and NULL
  counts as active.

## Onboarding a retailer

1. Copy `adapters/_template/` to `adapters/<retailer>/`. Fill the three `SELECT`s, using `{{source}}` and
   `adapter_params` placeholders instead of hard-coded names. [`adapters/mock/`](../adapters/mock) is a complete
   example over a deliberately non-canonical ERP.
2. Grant the jobs' service principal `USE CATALOG`, `USE SCHEMA` and `SELECT` on the retailer's source schema.
   Delete `product_signals.sql` if you have no such data; it is optional. An adapter that still ships
   `product_images.sql` is rejected: `v_product_images` is not part of contract v2.
3. Set `adapter`, `adapter_source_catalog` and `adapter_source_schema` (and `adapter_params`, if used) in the
   platform bundle and deploy.
4. Run `databricks bundle run brickfill_source_contract -t <target>`. Read the results in
   `<catalog>.<schema>.contract_check` and fix the adapter until no `ERROR` remains.
5. Deploy the app bundle; its synced table copies `v_products` to `brickfill_serving.products` in Lakebase.

Teams that already build curated tables with dbt or a pipeline can produce the views themselves. They then run
the job with `adapter=none`, which only validates the views.

## Changing the contract

The contract is versioned (`CONTRACT_VERSION` in `contract.py`, stamped in each view's `TBLPROPERTIES`). After
editing `contract.py`, regenerate the reference and the app manifest, then run the tests:

```bash
uv run python scripts/export_contract_doc.py
uv run python scripts/export_content_manifest.py  # its contract_version follows CONTRACT_VERSION
uv run pytest
```

## Publication (destination table)

The **BrickFill · Publish approved** job writes what reviewers approved to the destination Delta table
(`destination_table`). That table is the second contract, the one the retailer's integration reads. It is versioned
on its own: `PUBLISH_CONTRACT_VERSION` in `src/brickfill/publish.py`, stamped on every run in the table property
`brickfill.publish_contract_version`.

| Version | Change |
| --- | --- |
| 1 | One row per approved product: content, `attributes_json` with the source and evidence of every value, approval. |
| 2 | Images: `images_json`, `image_count`, `primary_image_path`, `images_version`. |

**Upgrades in place.** `CREATE TABLE IF NOT EXISTS` keeps a table it finds, so the job ALTERs into an existing
destination the columns added after the first release (`ensure_destination_columns`, idempotent). A table created by
version 1 gains the four image columns on the first run of version 2. The MERGE rewrites every product it publishes, so the
next run fills the image columns of every approved product; a reopened product keeps `NULL` image columns until it is
approved again.

### Image columns

| Column | Type | Meaning |
| --- | --- | --- |
| `images_json` | `STRING` | JSON array ordered by `position`, cover first; `[]` without images |
| `image_count` | `INT` | Number of published images; `0` without images |
| `primary_image_path` | `STRING` | Path of the cover (position 1); `NULL` without images |
| `images_version` | `STRING` | Hash of the ordered set (paths and content hashes): it changes exactly when the images change |

Each element of `images_json`:

| Field | Meaning |
| --- | --- |
| `position` | 1..n; 1 is the cover |
| `role` | `COVER` for position 1, else `null` |
| `angle` | What the photo shows (`FRONT`, `BACK`, `SIDE`, `ANGLE`, `DETAIL`, `IN_USE`, ...), `null` for an upload |
| `path` | File in the published images Volume: `/Volumes/<catalog>/<schema>/brickfill_published_images/<gtin>/<NN>-<sha8>.<ext>` |
| `sha256` | Content hash of the source image (its first 8 characters name the file) |
| `width`, `height`, `format` | Of the published file (`jpeg` by default, `webp` when `images.format` says so) |
| `source_url`, `source_page_url`, `source_tier` | Where the image was found; `null` for an upload |
| `origin` | `SCRAPED` or `UPLOADED` |
| `rights` | `CLEARED` or `NOT_CHECKED` (a `FLAGGED` image is never published) |
| `alt` | `"<title> - <angle label>"` in the product's content language, a fixed template (no model) |

### Which images publish

- Only products published from their approved result get images. A product that was **reopened** (changed or
  enriched again after its approval) keeps its whole published row, images included, until it is approved again.
- The set is the one a reviewer **confirmed** for that result in the app: each image's decision (selected, order,
  rejection, rights) wins over the agent's proposal. An unconfirmed set publishes no image: the agent's proposal alone
  never publishes anything.
- An image publishes when it is selected, not rejected and has a normalized rendition. `FLAGGED` rights never publish.
  With the job parameter `images_require_rights_cleared=true`, `NOT_CHECKED` images are held back too.
- Files are copied before the MERGE and are write-once and content-named. A crash between the copy and the MERGE
  leaves unreferenced files, never a row pointing to a missing file. Re-running the job copies nothing. A file name
  carries only 8 characters of the hash: when a path already holds another image's file (the destination lists another
  full `sha256` for it, or its bytes differ), the job stops with a `collision` error before copying or publishing
  anything. Consumers get
  `READ` on the published images Volume only, never on the evidence Volume.
