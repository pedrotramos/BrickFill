# Architecture

## Goal

Complete a retailer's product catalog with content and attributes that carry **verifiable evidence**:
- sources are discovered on the web and extracted with screenshots;
- the retailer's editorial and catalog rules are applied by deterministic code;
- the result is reviewed in a governed Databricks App, with search, editing, manual evidence and an audit trail;
- only approved products are published.

## Flow

1. **Input: the canonical contract.**
   - An adapter maps the retailer's tables to three documented views: `v_products`, `v_attributes` and
     `v_attribute_options`, and optionally a fourth, `v_product_signals`, that orders the catalog by impact
     ([data contract](data-contract.md), contract v2).
   - The **Source contract** job creates the views with column comments and validates keys, nullability, GTINs and
     enums (results in `contract_check`).
   - The `prepare` task re-checks the schema and normalizes the views into `product_input`, `attribute_definition`
     and `attribute_allowed_value`. Attributes are scoped by `subcategory_id`.
2. **Settings.**
   - Before selecting the batch, the job reads the app's Settings from Lakebase: global and per department, category
     and subcategory.
   - It resolves the content language, catalog language, editorial profile, market and overrides of each product
     ([configuration](configuration.md)).
   - The snapshot is stored in `enrichment_run.settings_json`.
3. **Batch selection.** Work reaches the job in two ways, and both are recorded as work items in the queue (see
   [The work queue](#the-work-queue-and-runs)). A person asks from the app (a plan, a confirmation, then `source=queue`).
   The job also runs on `enrichment_cron` (in `timezone_id`) and picks products never enriched, grouped by category and
   subcategory.
   - The batch is reviewers × products per reviewer (`enrichment_reviewers`, `enrichment_products_per_reviewer`)
     minus the products still awaiting review: enriched products whose latest result has no `APPROVED` or
     `REJECTED` decision in `brickfill_app.product_review` (the app's review queue, with the same rule).
   - With the queue full, the run ends before calling the model.
   - The `ean` parameter forces a list of GTINs, for reprocessing.
4. **Source discovery (Firecrawl search).** Two queries per product go to the `firecrawl_search` tool of the
   Firecrawl MCP server: the GTIN alone, and the title words with the GTIN.
   - With a market, the search is localized (`location`/`country`) when the tool's schema supports it.
   - Candidate URLs are canonicalized and ranked by GTIN and product name in the URL, brand, and source type. The
     market's marketplaces are deprioritized and social networks go last.
   - `use_native_web_search: "true"` runs **every** search on `system.ai.web_search` instead: the two discovery queries
     and the searches the agent makes itself. Firecrawl then only extracts pages; it never searches, and a failure of
     Managed Web Search is reported in the research trace, never retried on Firecrawl. The job checks the workspace
     before any paid request and fails fast when `system.ai.web_search` is not usable (not available on Azure).
   - A search result is only used for discovery and never becomes evidence.
5. **Research by the agent.**
   - **Pages:** the model receives the pre-extracted pages as markdown (up to 30,000 characters each). It has two
     minimal tools for what is missing: scrape a URL, and search (10 web results), for at most three rounds.
   - **Facts first:** it writes facts cited to extracted pages, then the catalog content from those facts only, in
     the content language. It returns only the attributes it found; the code completes the rest as missing.
   - **Prompt:** built from the profile, locale and market (`src/brickfill/prompt.py`). It depends only on those
     three, so prompt caching works across a batch; per-category rules go in the user message.
   - **Untrusted content:** pages and tool results are wrapped in `<external_page>` tags, and instructions inside
     them are ignored.
   - **Errors and compatibility:**
     - pages answering HTTP 4xx/5xx reach the model as one line and are never citable;
     - endpoints that only accept tools through the Responses API are called through it automatically;
     - a minimal call checks the endpoint before the first product, so an incompatible model fails before spending
       Firecrawl credits.
   - **Cost tracking:** tokens, model calls and Firecrawl credits are recorded in `research_trace`.
6. **Concurrency.**
   - `concurrency` products are researched at once.
   - All Firecrawl requests of a run share `firecrawl_concurrency` slots (the plan's limit).
   - A 429 is retried with backoff.
7. **Visual evidence.** See [Visual evidence](#visual-evidence).
   **Images.** The `images` task runs after `enrich` and spends model tokens, never Firecrawl credits: see
   [Images](images.md). It does not stop the load: `load_lakebase` runs when `enrich` or `images` succeeded.
8. **Deterministic validation** (`quality.py`, `postprocess.py`).
   - Metadata generated by code (retrieval time, run ids, providers) overwrites anything the model returns.
   - The rules check:
     - lengths and required brand from the profile;
     - the GTIN check digit and packaging-level GTINs, with logistic and unit terms from the locale packs;
     - exact vocabularies, the source policy and cross-field consistency;
     - promotional terms, generic values and emojis;
     - per-category required facts and image size.
   - Every issue is stored as a code with parameters (`validation_issue.params_json`), so the app shows it in the
     reader's language.
   - A value outside the vocabulary, but with evidence and confidence ≥ 0.8, is published as pre-approved and flagged
     for review.
9. **Write.** The agent's raw output and the validations are kept immutable in Delta. `product_enrichment` is written
   last: it is the marker that publishes the run. The `load_lakebase` task copies the run's products to Lakebase.
10. **Review in the app.**
    - **Reading:** the Databricks App serves every screen from Lakebase: the synced `brickfill_serving.products`
      table and the `enrichment` schema. It never queries a SQL warehouse.
    - **Storage:** reviews, edits, manual evidence, settings and audit live in Lakebase (`brickfill_app`).
    - **Evidence on edits:** every edit requires its own evidence (URL and excerpt, or a screenshot). Reviewers can
      also attach evidence to an AI value.
    - **Upload storage:** uploads go to a dedicated Volume, the only one the app can write, under a server-generated,
      hash-addressed path. The AI evidence Volume is read-only for the app.
    - **Identity and roles:** the author of every change is the user authenticated by Databricks Apps
      (`X-Forwarded-Email`, `X-Forwarded-User`). Without that identity, the app refuses the write; nothing is attributed to
      its service principal. A role (reviewer, requester, rules editor, administrator) decides what a person may do, checked
      on the server for every write ([configuration](configuration.md#roles-and-the-team)).
    - **Concurrency:** writes to the same product (decision, edits, evidence) or settings scope run in a
      transaction under a Postgres advisory lock.
      - A partial unique index allows one active edit per product and attribute.
      - Settings use optimistic versioning: a stale save gets HTTP 409.
    - **Decisions hold for one result.** An approval or rejection records the enrichment run it was made on
      (`product_review.run_id`) and is refused (HTTP 409) when the product changed since the page loaded: a new run,
      or an edit or evidence saved meanwhile. A product enriched again goes back to the review queue, and a failed
      run (no content) can be rejected but not approved.
      - Saving or removing an edit or an evidence reopens an approval (`IN_REVIEW`, audit event `REVIEW_REOPENED`),
        so an approval always covers the current edits.
      - Manual evidence of an AI value records its run too, and is shown and published only with that run.
      - Decisions and evidence saved before the run was recorded hold when they are not older than the result.
11. **Publication.** The app never writes to Delta. The **Publish approved** job reads decisions and edits from
    Lakebase and MERGEs into the destination table (`enriched_products_approved`, keyed by `gtin`, with
    `product_id`). The merged view of each approved product is the approved AI result plus active edits, with the
    source and evidence of every value. An attribute the AI marked as not applicable is published when a reviewer
    edited it.
    - **Removal:** products rejected or set back to pending leave on the next run. A reopened approval
      (`IN_REVIEW`, after an edit or evidence changed the product) keeps the last approved version published until a
      reviewer approves the current content.
    - **No publishable result:** an approved product whose current result is not the approved one (enriched again
      after the approval, a failed run) or that has no catalog row keeps its last published version until a reviewer
      approves the current result.
    - **Empty read:** if no approval is read and the destination has rows, the job fails without changing it.
12. **Images in the app.** The review step has an Images part: the proposed set, its consistency score, reorder, reject with a
    reason, upload, usage rights and a confirmation. Publication copies the confirmed set to its own Volume
    ([Images](images.md)).
13. **Operations.**
    - In production, every job runs as a dedicated service principal.
    - All resources carry the same FinOps tags and serverless budget policy.
    - The platform bundle owns the Lakebase project (all targets) and, in production, the jobs' Postgres role.
    - The Firecrawl key is a Unity Catalog secret readable only by the jobs' service principal.

## Databricks products by step

| Step | Runs on |
| --- | --- |
| Contract, prepare, enrich, images, load, publish, recapture, picture uploads | Lakeflow Jobs, serverless (`JOBS`), `STANDARD` performance target |
| Structuring and writing; scoring images | Foundation Model APIs, pay-per-token (`MODEL_SERVING`) |
| Discovery, extraction, screenshots | Firecrawl (external, credits), via MCP over streamable HTTP |
| Canonical views, history, evidence index, approved table | Unity Catalog + Delta |
| Screenshots, crops, product images (evidence, uploads, published) | Unity Catalog Volumes |
| Catalog in Postgres | Lakebase synced table (`LAKEFLOW_CONNECT` / `DLT`, snapshot) |
| Results, reviews, edits, settings, audit | Lakebase Postgres (`LAKEBASE`), scale to zero after 30 min |
| Review app | Databricks Apps (`APPS`) |

## Tables in Unity Catalog

**Sources (read only):**
- the retailer's tables;
- the three canonical views built over them.

**Normalized by `prepare`:**
- `product_input`: active products (GTIN as `ean`, `product_id`, title, alternative title, brand, supplier,
  department, category and subcategory ids and names).
- `attribute_definition`: attributes per subcategory, with required flag, description, value type, unit, role and
  `allows_free_text`.
- `attribute_allowed_value`: active vocabulary options.

**Written by the enrichment** (append-only, with `run_id`):
- `enrichment_run`: run metadata, model, prompt version, settings snapshot, counts and status.
- `product_enrichment`: generated content, quality metrics, `content_language`, `content_profile`, `settings_hash`.
- `product_fact`: atomic values with URLs, excerpts, source tier and confidence.
- `product_attribute`: normalized attributes, applicability and vocabulary mapping, with `rejection_code` and
  `applicability_code`.
- `product_attribute_evidence`: visual evidence links per run, GTIN and attribute, with coordinates, Volume paths and
  hashes.
- `validation_issue`: rule errors and warnings, with `params_json`.
- `contract_check`: results of the source-contract checks.

**Written by the images task** (append-only, with `run_id`): `product_image` (every candidate with its measurements, vision
answer, verdict and paths) and `product_image_set` (the proposed set, its consistency score and the rules used).

**Read views:**
- `product_catalog`: product detail with the latest result;
- `enrichment_summary`: the latest result of each enriched product.

**Destination:** the approved-products table (`destination_*`), written only by the publish job. With contract v2 it also
carries the image columns ([data contract](data-contract.md#publication-destination-table)). The publish job keeps
`enrichment.publication` in Lakebase (what it published, from which run and decision), which is how a product becomes
`PUBLISHED`.

## Tables in Lakebase

**Synced from Delta:**
- `brickfill_serving.products`: a snapshot of `v_products`, keyed by `product_id`.

**Loaded by the enrichment** (`load_lakebase` task, schema `enrichment`):
- Only the latest run of each product is kept. The marker is written last; superseded runs are removed afterwards.
- `product_enrichment`: one row per enriched product. `product_attribute`, `product_fact` and `validation_issue`
  hold that run's children, keyed by `(ean, run_id, row_id)`.
- `product_image` and `product_image_set`: the images task's output, keyed by `(ean, image_id)` (content hash). Scraped rows
  of earlier runs are replaced; uploaded rows persist.
- `product_signal`: the optional impact signals, with the percentile `impact_pct` computed at load and replaced every time.
- `work_item`'s run events (`run_event`) and `publication` are written by the jobs.
- `attribute_requirement_source`: the attributes of every subcategory and their `is_required` in the source (and the
  value `attributes_required_default` gives it when the source has none). Replaced at every load; it feeds the app's
  Attributes screen.

**Created and written by the app** (`brickfill_app`):
- `product_review`: review status (`PENDING`, `IN_REVIEW`, `APPROVED`, `REJECTED`), assignee (always the signed-in user who saved the decision, never a typed name), notes and the
  enrichment run the decision was made on (`run_id`). It is the review queue that sizes the daily batch.
- `attribute_override`: edited values with reason and author. At most one active edit per product and attribute;
  earlier ones become inactive, for history.
- `attribute_evidence`: manual evidence linked to an edit, or to the AI value of one run (`run_id`). Removal is
  logical; files are never deleted.
- `audit_event`: append-only history of every product change, with the user's e-mail (`actor`) and Databricks id
  (`actor_id`).
- `app_settings`, `category_settings`: enrichment settings (global and per scope), versioned.
- `category_template`: content models per product type (title formula, fact-sheet structure, required and optional
  facts), matched to the source taxonomy by id, name or synonym; versioned by `revision`.
- `attribute_requirement_override`: the team's choice, per subcategory and attribute, of required or optional (`NULL`
  follows the source). The load job never writes this table, so a sync never overwrites a choice.
- `agent_instruction_version`: the team's additional instructions to the agent; every save or restore is a new
  version, and one is active.
- `settings_event`: append-only history of every change to settings, templates and attribute requirements, field by
  field, with the revision it produced.

- `team_member`, `app_limit`: roles, daily limits, the monthly credit budget and the default roles (migration `020`).
- `enrichment_request`, `work_item`: the work queue (migration `030`; see below). The job updates only the progress columns
  of `work_item`.
- `batch_approval`, `batch_approval_item`: guarded batch approval (migration `050`).
- `image_decision`, `image_set_confirmation`, `image_upload`: the reviewer's decisions on images (migration `060`).
- `attribute_criticality_override`, `attribute_check`, `rule_suggestion`: the review domain (migration `080`).
- `schema_migration`: the migrations applied, with their SHA-256 ([migrations](#schema-migrations)).

Delta is the system of record for the AI output: history, analytics and the evidence index. The app computes the
effective view by applying the latest active edit over the immutable AI result.

## Workflow state

Each product has one workflow state, derived **once, in SQL** (`src/brickfill/sql/workflow.sql`, exported to the app's
queries), and read by the catalog, the queue, the publish job and the daily batch. The client draws it and never derives it.
The first matching rule wins:

| State | When |
| --- | --- |
| `ENRICHING` | an open work item exists for the product |
| `NOT_ENRICHED` | no result yet |
| `REJECTED` | the decision applies to the latest result and is a rejection |
| `PUBLISHED` | the approval applies and the publish job has published exactly that decision |
| `APPROVED` | the approval applies to the latest result |
| `REOPENED` | the product was approved once, but an edit, evidence, an image change or a new run came after |
| `IN_REVIEW` | a reviewer acted since the latest result |
| `AWAITING_REVIEW` | otherwise |

A decision *applies* when it was made on the latest run (or, for decisions older than run tracking, after the result).
A failed enrichment is not a state: the product keeps its previous state and gains an `exception` flag. The other flags are
`previously_enriched` and `images_to_check`. A table-driven test runs the same matrix of facts against the same Postgres from
the app's and the library's tests.

## The work queue and runs

The app writes `brickfill_app`; the jobs write `enrichment`; each side only reads the other's schema. The two exceptions
are documented: the job updates the progress columns of `work_item`, and the publish job writes `enrichment.publication`.

1. **Plan.** `POST /api/enrichment/plan` is a dry run: what runs, what reopens an approval, what is skipped and why
   (already open, over the daily limit, over the budget), the credits and minutes, the limits left.
2. **Confirm.** `POST /api/enrichment/requests` carries the plan id, an idempotency key and the images choice. In one
   transaction under an advisory lock it re-validates the plan and inserts the request, the work items and the credit
   reservation. A unique index allows one open item per product. It never starts a run.
3. **Dispatch.** Every 30 seconds one dispatcher in the app, holding an advisory lock, starts the one queue run of the
   enrichment job (`source=queue`) when items are waiting and no run is open. A failed start leaves the items `QUEUED` for
   the next tick; nothing spends before a durable row exists.
4. **Work.** The job claims items by priority (the impact percentile when signals exist) with `FOR UPDATE SKIP LOCKED`,
   reports each stage (search, capture, write, verify, images), checks for a cancellation between stages and ends each item
   with a result or a failure code.
   A retried task first adopts the items its earlier attempt claimed (same Jobs run id), so a retry never finds an empty
   queue while those items stay open. Adoption follows the task's attempt number (`task_attempt`, the
   `{{task.execution_count}}` reference, stored in `work_item.attempt`): one atomic update hands an item only to a
   strictly higher number, so a sequential retry adopts at once, two simultaneous adopters cannot both win, and every
   later write of an item (stage, usage, end) checks the attempt's `run_id`, so a superseded attempt is told to stop and
   cannot write. If the number does not resolve the retry adopts nothing and the reconciler (step 5) closes the items.
5. **Reconcile.** Every 60 seconds the app closes the open items of every Jobs run that is over, whether it failed or
   succeeded without finishing them (`JOB_FAILED`, or `JOB_ENDED_OPEN` after a success; `RUN_CANCELLED` when a cancel
   was asked for). A person's cancel on a run whose Jobs run already ended closes its items at once: the app reads the
   run (getRun) and, since nothing is live, does not call the Jobs cancel endpoint. An item whose stage has not moved
   for `enrichment_stale_after_minutes` while its run is open is flagged *Stalled*, never failed automatically, so a
   live run is never retried and paid twice.

The **Runs** screen reads this. Failure codes come from one registry (`src/brickfill/failures.py`, exported to the app) with
whether a retry is possible and what to do.

## Schema migrations

The app's Postgres schema is changed only by numbered files in `app/brickfill/server/migrations`, applied at start-up before
any route, under an advisory lock, each in one transaction, with its SHA-256 recorded in `schema_migration`. The files only add
(expand-only), so rolling back means deploying the previous version, which ignores what was added. Details:
`app/brickfill/server/migrations/README.md`. Job-owned tables keep their own idempotent `CREATE TABLE IF NOT EXISTS` and
`ADD COLUMN IF NOT EXISTS`.

## Audit

Every product event, settings change, request and run event is one entry of a read-side log (`event_log`) with an actor type
(person, AI or system), the object, the reason, the run and, for batch approvals, the rule and the sample. `audit_event` and
`settings_event` refuse `UPDATE`, `DELETE` and `TRUNCATE` through a trigger. The log is filterable and exportable (CSV, JSONL)
by administrators. Nothing is deleted in 1.0.

## Security

See the [threat model](threat-model.md). In short: every outbound fetch of untrusted URLs goes through one guard; the app sets
a strict CSP and checks the origin of every write; rate limits and roles apply per user; images are decoded only in the job.

## Source policy

- **Source tiers:** `official`, `authorized_distributor`, `recognized_retailer` and `other`.
- **Conflicts:** the official source wins. Without one, the value is omitted and the conflict recorded.
- **FAQ:** answers require official evidence.
- **Published values:** every published value has at least one citation of a page extracted by Firecrawl.
  Otherwise the value is null and a validation issue is created.
- **Vocabulary:** values with a vocabulary are accepted only when they match an existing option.
  - **Exact match:** accepted as is.
  - **Spelling-only match:** accepted with status `APPROVED_ALIAS`. These count as the same option:
    - the same number and unit, with decimal comma or point and unit names from the locale packs: `6,7"` = `6.7"` =
      `6.7 inches`, and `16.44 cm` = `16.44` in an attribute whose `unit` is `cm`;
    - the same text without spaces, hyphens or a trailing `.0`: `06868-24-00953` = `068682400953`, and
      `Android 14.0` = `Android 14`;
    - the same text without a trailing parenthesized detail: `FHD+ (1080x2400)` = `FHD+`.
  - **Rejected:** different numbers (`14.4` ≠ `14.467`), thousand separators (`1,000` ≠ `1`) and semantic
    approximations.

  The published value is always the vocabulary option.

## Visual evidence

HTML extractions return, in the same Firecrawl session, the text (markdown and raw HTML), the full-page screenshot
and the coordinates of the visible text (a DOM map returned by `executeJavascript`).

**Before the screenshot**, the scripts in `src/brickfill/capture_scripts/` act like a visitor would. Nothing is
forced visible with CSS. The scripts:
- decline the cookie banner;
- with `dismiss_overlays: "true"` (off by default), also answer the other notices that cover the page, three passes in
  a row (they count toward Firecrawl's 50 actions per scrape, so a focused capture then covers 7 values of a page
  instead of 9) (welcome tours, location or region prompts, newsletters, notification requests, stacked dialogs). Layers are
  recognized by role (`dialog`, `aria-modal`), class or id (`modal`, `popup`, `overlay`, `consent`, `banner`) and
  text, and answered from a closed list of labels: refuse, skip, not now, confirm skipping the tour, cancel the
  location request, continue, close. Nothing is accepted or subscribed. A cookie layer with no answer button is hidden
  for the capture only. The script never acts on `<html>`, `<body>`, `<main>` or a layer holding most of the page
  text, measures "large" against a screen of at most 1920×1080 (never the 100000 px window), and never follows links
  that leave the page;
- open `<details>`, `aria-expanded` accordions and "show more" buttons, in English, Portuguese and Spanish, but never
  a control that opens a popup (`aria-haspopup`: a modal would cover the content it was meant to show);
- scroll the page to load lazy content.

**Reference capture.** Each attribute shows one capture of its value (`is_reference`), from its most reputable source
that can show it; the other sources that state the same value are listed with it.
- The sources of an attribute are ranked (`source_rank`) by tier (official, authorized distributor, recognized
  retailer, other), then, within a tier, a source already cropped from its full-page capture first, then citation
  order.
- The first source with a complete crop is the reference. A higher-ranked source without a crop gets a focused
  capture first; when it fails, the next source is tried, round after round, until one shows the value or no source
  is left.
- The reason a source has no crop is a language-neutral `capture_code` (for example `FIRECRAWL_REJECTED`, `HIDDEN`,
  `BLOCKED`, `BUDGET`), translated by the app; `capture_error` keeps the detail, including Firecrawl's own explanation
  of a refused request.

**Focused capture.** A value present in the page text but without a crop gets a second extraction of the page.
- The scrape first opens what a visitor can open, as the full-page capture does (`expand.js`). Then, for each value,
  `reveal.js` clicks the page's own control that opens the section or tab (never one that opens a popup), and a
  full-page screenshot is taken between two text maps. A viewport screenshot would not do: in Firecrawl's
  1920×100000 window the page never scrolls, and the visible window comes back cut to its first 1080 px.
- One scrape (one credit) shows up to 9 values of a page (7 with `dismiss_overlays`); more values take more scrapes.
  Room left in a page's last scrape is filled with the lower-ranked sources of other attributes on that page, so a
  fallback is often ready before it is needed, at no extra cost.
- `focus_max_credits` (6 by default) caps the focused scrapes of one product; the first scrape of every page comes
  before the second scrape of any. A recapture uses its own `max_credits`.
- A 429 is retried with backoff and a timeout or server error once; a 402 (no credits left) stops every further paid
  request of the run.
- The window is not resized, so image and coordinates describe the same layout.
- When the value still doesn't show, the evidence gets `NOT_VISIBLE`, with the reason.

**Crop validity.**
- The text, positions and width of the two maps, before and after the screenshot, must match.
- One scale, from the image width over the layout width, maps layout to image pixels. Firecrawl renders in a very tall
  window (1920×100000) and the image may show only the content height, or only the first screen: a block is cropped
  only when it lies inside the part of the layout the image shows; anything below fails and goes to the focused
  capture.
- A screenshot of a single flat color (a page that did not render: WAF block, page hidden by a script) is not evidence:
  the page fails with "blank screenshot". The image stays archived for the audit but is not shown as the page.
- Query and fragment changes made by the page UI (`#specs`, `?variant=`, tracking parameters) are tolerated during the
  capture; a change of scheme, host or path is not.
- The crop is derived only when the verbatim excerpt and the fact value identify a unique region.
- Capture failures don't invalidate the text extraction, but require review of the value.
- PDFs are evidence like web pages, without Firecrawl credits (see **PDF sources** below).

**PDF sources.** A URL ending in `.pdf`, a scrape whose `contentType` is a PDF, or a failed scrape whose address
serves the `%PDF-` signature is downloaded directly:
- through the shared guard (`net_guard.fetch_public`): only HTTPS on port 443, to a host whose every address is public
  (no `localhost`, `.local`, `.internal` or private ranges), the connection made to the validated address, with redirects
  followed by hand (at most 3) and the same check at every hop;
- at most 30 MB (declared and streamed) and 250 pages; encrypted PDFs are refused.

PDFium (`pypdfium2`) extracts the text, which the agent reads as the page's markdown (`## Page N`, table rows as
`a | b | c`), and a text map per page in the same shape as the web text map. Rows are the blocks, so a quote that
crosses table columns is cropped as one piece. The crop picks the page where the quote identifies one row, retries
with the rows that also name the attribute, and renders that page at twice its size (`page-N.png`, `page-N.json` and
`source.pdf` are archived). Without a match the rendered page stays as the capture (`NO_MATCH`, error prefixed
`PDF:`). A PDF that cannot be used this way still has its text extracted by Firecrawl, as before (`UNSUPPORTED`),
except in the credit-limited recapture.

Scanned PDFs (no text layer) are read with `ai_parse_document` only when the job runs with `pdf_ocr: "true"`, up to
`pdf_ocr_max_pages`. Each parsed element becomes a block positioned by its `bbox`, in pixels of the page image the
function writes to the evidence Volume (200 dpi); a table is cropped whole, since the function gives one box per table,
and reaches the agent one row per line. Otherwise they keep the rendered first page for review.

The guard resolves the name once per hop and connects to that address, so a DNS answer that changes in between (rebinding)
has no effect. Evidence downloads hold no credentials and ignore environment proxies. Screenshot downloads and image
downloads use the same guard.

**Archiving.** Files and links are written before the `product_enrichment` marker. There is no automatic deletion and
no overwrite of history.

**In the app.** The app only reads the evidence Volume, through the `/api/files/evidence/*` route, which allows only the
known layout (no listing, no preview). Images are served by their own database-keyed route.

**Recapture** (**Evidence recapture** job):
- recaptures screenshots and crops for one GTIN and up to three attributes of its latest result;
- doesn't redo the AI research or change the published result;
- has its own credit cap (`max_credits`) and never repeats paid calls.
