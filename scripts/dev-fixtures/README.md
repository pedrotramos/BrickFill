# Fixture dataset (offline mode)

Synthetic data for `BRICKFILL_FIXTURE=1 npm run dev` (see `app/brickfill/README.md`, "Offline fixture mode"). Nothing here
is real: no customer data, no third-party photo, e-mails on `fixture.example`, URLs on `example.com`. The data is built in
code (`app/brickfill/server/dev/seed/`) so tests can check its shape without a database; this folder holds what is not code.

| Path | What |
| --- | --- |
| `sql/serving_baseline.sql`, `results_baseline.sql`, `app_baseline.sql` | The three schemas as the deployed system creates them (synced products table, the job's results tables, the app's tables). `baseline-drift.test.ts` fails when the code that owns those tables changes and these files do not. `app_baseline.sql` goes away when the migration runner (BE-2) lands. |
| `images.json` | The five image candidates (clean cover, back, watermark, below 800 px, busy background) of one product: the single source for the generator and for the seed rows. |
| `generate_images.py` | Draws those images with Pillow, deterministically (`uv run python scripts/dev-fixtures/generate_images.py [OUT_DIR]`). Tested by `tests/test_dev_fixtures.py`. |

## The dataset

Core layer (works on this release's tables):

- 59 products in 3 categories. **43 smartphones** pass every automatic check with no decision yet (the batch category);
  one of them (`showcase.batch.defect`) has a value its own evidence contradicts (128 GB on record, 256 GB on the page).
- 10 headphones in the states a reviewer meets: in review (2, one with an edit and an audit trail: the 409 pair),
  approved, rejected with a reason, awaiting review, and one approved on an earlier run then re-enriched (REOPENED).
- 6 blenders: 3 never enriched, 1 for the run in progress, 2 enriched.
- Three users (`X-Dev-User`): `reviewer` (limit 50/day), `requester` (20/day, 18 used), `admin` (unlimited).

Extension layers, each waiting for the table of the task that creates it (the seed never creates them):

| Layer | Waits for | Adds |
| --- | --- | --- |
| `workflow` | `product_review.ever_approved_at`, `enrichment.publication` | PUBLISHED, and the published version of the REOPENED product |
| `team` | `team_member`, `app_limit` | the three users with roles and limits |
| `runs` | `work_item` | a run with a product at stage 3 of 4 (WRITE, state ENRICHING) and a finished run with failures `BLANK_SCREENSHOT` and `NO_SOURCES_FOUND` |
| `images` | `enrichment.product_image`, `product_image_set` (created by the load step, `lakebase_load_images.py`) | 5 candidates for one headphones product (clean, back, watermark, small, outlier), none for another; the image API (`/api/products/:ean/images/:id/file/:variant`) serves the pictures `generate_images.py` drew into `BRICKFILL_FIXTURE_IMAGES_DIR` (default: `<tmp>/brickfill-fixture-images`), the same file for every rendition |
| `signals` | `enrichment.product_signal` | impact on every third product; the `no-signals` profile skips it |

**Task owners:** when your migration creates one of those tables, start the app in fixture mode, check the layer's
log line says `applied`, and fix `server/dev/seed/extensions/<layer>.ts` if your real columns differ from design.md.
`seed.pg.test.ts` creates the design's tables (test-only, `test-future-ddl.ts`) to prove the layer SQL: point that
file at your real DDL when you land.
