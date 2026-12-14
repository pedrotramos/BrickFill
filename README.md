<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/brickfill/client/public/brickfill-logo-dark.svg">
    <img src="app/brickfill/client/public/brickfill-logo.svg" alt="BrickFill" height="56">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/pedrotramos/BrickFill/actions/workflows/ci.yml"><img src="https://github.com/pedrotramos/BrickFill/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/python-3.11%E2%80%933.12-blue.svg" alt="Python 3.11–3.12">
  <img src="https://img.shields.io/badge/node-22-green.svg" alt="Node.js 22">
  <img src="https://img.shields.io/badge/release-1.0-green.svg" alt="Release 1.0">
</p>

# BrickFill — evidence-first catalog enrichment on Databricks

BrickFill fills the gaps in a retailer's product catalog — titles, descriptions, fact sheets, FAQs, images and
structured attributes — with content that is **traceable to a source page**. It is a solution accelerator: a
retailer maps its own product tables to a documented contract, chooses the language and editorial rules, and gets a
governed pipeline plus a review app on its own Databricks workspace.

- **Evidence or nothing.** Every published value cites a page that was actually extracted, with a screenshot and a
  crop of where the value appears. A value without evidence stays empty and is flagged for review.
- **Web research powered by [Firecrawl](https://firecrawl.dev).** Search discovers the manufacturer and retailer
  pages, scrape extracts them, and browser actions dismiss cookie banners, open accordions and tabs, take full-page
  screenshots and return the page's text map so the evidence crop is exact.
- **Deterministic guardrails.** GTIN check digits, packaging-level GTINs, exact vocabularies, source ranking,
  editorial lengths and banned terms are enforced by code, not by the model.
- **Human in the loop.** Reviewers approve, edit (what an edit needs depends on how critical the attribute is) and publish
  from a Databricks App, with roles, limits and a global audit log. Only approved products reach the destination table.
- **Product images, selected and normalized, never generated.** Candidates come from the pages already read; one vision call
  per product scores them; the reviewer confirms the set. See [Images](docs/images.md).
- **Global by design.** The UI ships in English, Portuguese (Brazil) and Spanish. The enrichment language, editorial
  profile and market (regulators, search location, marketplaces to deprioritize) are configurable in the bundle and
  on the app's **Settings** screen, globally or per category.

## How it works

```
Retailer tables ──adapter──► v_products / v_attributes / v_attribute_options  (+ optional v_product_signals; contract v2)
                                   │                          │
                                   │                          └─► Lakebase synced table ──────────────┐
                                   ▼                                                                  │
            BrickFill · Enrichment (Lakeflow Jobs, serverless; a queue the app fills, plus a daily batch)│
              prepare ─► enrich: Firecrawl search + scrape + screenshots ─► Foundation Model ─► rules  │
                         │                  └─► images: fetch, score, normalize (no Firecrawl)        │
                         ├─► Delta (immutable history) + UC Volumes (screenshots, crops, images)      │
                         └─► load_lakebase ──────────────────────────────────────────────────► Lakebase Postgres
                                                                                                      │
            BrickFill app (Databricks Apps): plan and confirm, review with evidence, images, ◄────────┘
              Rules, Runs, Team, Audit                                                                │
                                                                                                      │
            Approved products Delta table + published images Volume ◄── BrickFill · Publish approved ◄┘
```

The app's **How it works** dialog shows the same flow, with the Databricks SKU behind every step and the Firecrawl
capabilities used.

### Databricks SKUs in the solution

| SKU (`billing_origin_product`) | Used for | Cost driver |
| --- | --- | --- |
| Serverless Jobs (`JOBS`) | Source contract, prepare, enrich, images, load, publish, recapture | Runs and products per run |
| Foundation Model APIs, pay-per-token (`MODEL_SERVING`) | Structuring facts and writing the content; one vision call per product for images | Model choice × tokens per product (the main variable cost) |
| Lakebase Postgres (`LAKEBASE`) | App serving layer, reviews, edits, settings, audit | Hours the compute is awake (scales to zero after 30 min idle) |
| Lakebase synced tables (`LAKEFLOW_CONNECT` / `DLT`) | Canonical products in Postgres | Snapshot refreshes |
| Databricks Apps (`APPS`) | Review app | Hours the app is running |
| Unity Catalog + Volumes | Governance, lineage, the Firecrawl secret, evidence files, product images | Storage (~3–5 GB of evidence per 1,000 products; images not measured yet) |

Firecrawl is billed separately in credits (5–10 per product, median 8). See [FinOps](docs/finops.md).

## Quickstart (development workspace)

Requirements: Databricks CLI ≥ 1.19, [`uv`](https://docs.astral.sh/uv/), a workspace with Unity Catalog, serverless,
Databricks Apps and Lakebase, a Foundation Model endpoint and a Firecrawl API key.

```bash
uv sync
# 1. Platform and jobs (creates the schema, Volumes, Lakebase project and jobs)
databricks bundle deploy -t dev --profile <PROFILE> --var catalog=<catalog>
# 2. Store the Firecrawl key as the Unity Catalog secret <catalog>.<schema>.firecrawl_api_key (setup guide)
# 3. Sample ERP (1,296 real electronics products) + mock adapter + contract checks
databricks bundle run brickfill_mock_source_data -t dev --profile <PROFILE> --var catalog=<catalog>
# 4. Review app
cd app/brickfill
databricks bundle deploy -t dev --profile <PROFILE> \
  --var catalog=<catalog> --var lakebase_project_id=brickfill-dev
databricks bundle run app -t dev --profile <PROFILE>
```

The dev data is a **sample catalog of 1,296 real consumer-electronics and appliance products** (real GTINs,
brands and titles, in Brazilian Portuguese; see [`src/brickfill/sample_catalog`](src/brickfill/sample_catalog/README.md)),
so a demo enrichment finds actual manufacturer and retailer pages. Use `--var content_language=pt-BR --var
catalog_language=pt-BR --var market=BR` with it. Every enrichment spends model tokens and Firecrawl credits, so start
with one product: pick it in the app and press **Enrich**, or
`databricks bundle run brickfill_enrichment --params 'ean=<GTIN>'`. For a generated fictional retailer (fictional
brands and GS1 test GTINs; nothing to find on the web) use `--var mock_catalog=synthetic`.

![Enriching a product from the app: select it in the catalog, confirm, follow the run, review the content with evidence](docs/media/enrichment-from-the-app.gif)

*A real run on the sample catalog: one JBL headphone, enriched from the catalog's **Enrich** action, with every search on `system.ai.web_search` (~14 minutes end to end).*

For production, follow the [setup guide](docs/setup-guide.md).

## Development

Every check runs locally and in CI without a workspace:

```bash
uv sync && uv run ruff check . && uv run ruff format --check . && uv run pytest
cd app/brickfill && npm ci && npm run typecheck && npm run lint && npm run format && npm test && npm run build
```

The browser and accessibility suite (Playwright and axe, about 13 minutes on a laptop) needs a local Postgres and no
workspace; see [Testing](docs/testing.md).

[CONTRIBUTING.md](CONTRIBUTING.md) has the project rules, the files to regenerate after common changes and how
releases work. To change evidence capture without spending credits, replay a past run with
`scripts/replay_capture.py`.

## FAQ

- **Does it need a paid Firecrawl plan?** No. The free plan works for trials. Set `firecrawl_concurrency` to the
  plan's limit; the job never exceeds it.
- **Can I use another model?** Yes, any Foundation Model endpoint with tool calling (`model_endpoint`).
  [FinOps](docs/finops.md) compares the measured cost and quality of several.
- **Does the app read Delta tables or a SQL warehouse?** No. It reads only from Lakebase. The job loads its results
  there, and the products table is synced from the canonical view.
- **What happens to a value the agent could not prove?** It is not published. The candidate stays visible to the
  reviewer with the reason, and the reviewer can publish it with their own evidence.
- **Where does my catalog data go?** Product titles and GTINs go to Firecrawl searches and to the model endpoint you
  choose. Everything else stays in your workspace.

## Documentation

| Document | What for |
| --- | --- |
| [Setup guide](docs/setup-guide.md) | Provision production step by step and operate it (daily batches, reprocessing, recapture, troubleshooting) |
| [Data contract](docs/data-contract.md) | The three canonical views and how to write an adapter for your tables |
| [Configuration](docs/configuration.md) | Languages, editorial profiles, markets, roles and the team, limits, rules and criticality, images and batch settings, co-branding |
| [Architecture](docs/architecture.md) | Flow, tables, workflow state, the work queue, source policy and visual evidence |
| [Images](docs/images.md) | How product images are collected, scored, normalized, reviewed and published |
| [Threat model](docs/threat-model.md) | What is protected, the threats found and what 1.0 does about each |
| [FinOps](docs/finops.md) | Consumption per SKU, cost formulas and the queries that check real spend |
| [Testing](docs/testing.md) | Python, app and browser tests, and how to run them |
| [UI](docs/ui.md) | Screens, keyboard map, states, accessibility and the contrast table |
| [Roadmap](docs/roadmap.md) | What is planned next |
| [Changelog](CHANGELOG.md) | What changed in each release, with the migration notes of 1.0 |

## Repository layout

| Path | Contents |
| --- | --- |
| `databricks.yml`, `resources/` | Platform bundle: schema, Volumes (evidence, uploads, published images), Lakebase project, jobs. `dev_only.yml` holds the mock-data job |
| `adapters/` | `_template/` to start an adapter, `mock/` as a complete example, and the generated contract reference |
| `notebooks/` | One notebook per job task (`01_source_contract`, `10_prepare`, `11_enrich`, `12_load_lakebase`, `13_images`, `20_publish_approved`, `30_evidence_recapture`; `00_mock_source_data` in dev only) |
| `src/brickfill/` | Library used by the notebooks; `content/` holds the editorial profiles, locale packs and market packs |
| `app/brickfill/` | AppKit/React review app (its own bundle) |
| `scripts/` | App grants, contract doc and content manifest generators, offline replay of evidence crops |
| `tests/` | Unit tests that run without Spark (`uv run pytest`) |

## Project rules

- No secrets in the repository: the Firecrawl key lives in a Unity Catalog secret and only travels in the
  `Authorization` header.
- Every generated fact has evidence or is marked as missing; evidence excerpts are verbatim, in the page's language.
- The retailer's tables are read only through the canonical views; the bundle never creates catalogs.

## Contributing, security and license

- Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
- BrickFill is licensed under the [Apache License 2.0](LICENSE). Databricks and Firecrawl are trademarks of their
  owners, and this project is not endorsed by them.

[Leia em português](README.pt-BR.md)
