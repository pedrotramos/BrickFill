# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). `CONTRACT_VERSION` in `src/brickfill/contract.py`
versions the canonical data contract separately.

## [Unreleased]

## [1.0.0] - 2026-12-13

BrickFill 1.0 turns the review app into a workstation for a team and adds product images. Read **Breaking changes and
migration** below before upgrading an existing deployment: two of them (rules editing, the destination table) need an
action, the rest are additive.

### Breaking changes and migration

Rolling back is possible for every item: deploy the 0.4.1 app and bundles again. The database changes are expand-only
(tables, columns and indexes are added, nothing is dropped or renamed), so 0.4.1 ignores them. Where an item needs more
than that, it says so.

1. **Rules editing is closed until an administrator exists** (fail closed, finding S3).
   - *Who:* every deployment. Before, an empty `settings_editors` meant every app user could change Settings, templates,
     required attributes and the agent instructions.
   - *What to do:* set the new bundle variable `app_admins` (comma-separated e-mails) before the first start of 1.0. Set
     `settings_editors` and `agent_instructions_editors` as before if you want Rules editors who are not administrators.
     On the first start these variables seed the team (`team_member`, source `ENV_SEED`); afterwards manage the team on
     the **Team** screen. With neither an administrator nor a Rules editor, the Rules screens are read-only and say how to
     fix it. People who are not in the team keep the default roles (reviewer and requester), so nobody is locked out of
     reviewing by the upgrade.
   - *Rollback:* 0.4.1 reads `settings_editors` again and ignores the team.
2. **`settings_editors` and `agent_instructions_editors` mean "Rules editors", not "everyone when empty".**
   - *Who:* deployments that relied on the empty value. The variable now only seeds the Rules editor role on the first
     start; changing it later does not change an existing team.
   - *What to do:* review the team after the first start (**Team** screen, administrators only).
   - *Rollback:* as item 1.
3. **Roles and capabilities on every write.** Four roles (reviewer, requester, rules editor, administrator) decide who
   may review, request enrichment, edit rules, manage the team, the daily limits, the monthly credit budget and export
   the audit. Every non-read route and the reads that expose people or money check the capability on the server; an
   API client that wrote with any signed-in identity now needs one of those roles (403 `FORBIDDEN`). A user with no
   team row gets the workspace default roles (reviewer and requester), which an administrator can empty.
   - *What to do:* list the integrations that call the app's API and give their users a role.
4. **Destination columns and publish contract v2.** The publish job adds four columns to the approved-products table:
   `images_json`, `image_count`, `primary_image_path` and `images_version`, and stamps the table with the property
   `brickfill.publish_contract_version = 2`. It adds them with `ALTER TABLE` to an existing destination on its first run.
   - *Who:* every consumer of the destination table (the retailer's integration). Existing columns keep their meaning.
     Products without images publish with `image_count = 0`.
   - *What to do:* let the consumer ignore the new columns, or read them (`images_json` is an ordered array with the
     published path, hash, size, format, source and rights of each image). Grant the consumer `READ VOLUME` on
     `brickfill_published_images`, never on the evidence Volume.
   - *Rollback:* the columns stay in the table and 0.4.1 does not write them (they hold the last values). Dropping them is
     a manual decision of the table's owner.
5. **Contract v2 and the optional view `v_product_signals`.** `CONTRACT_VERSION` is now `2`. The view is optional: an
   adapter without `product_signals.sql` works as before and the catalog is simply not ordered by impact. An adapter
   that wants impact ordering adds one row per product with `visits_30d`, `units_30d`, `revenue_30d`, `margin_30d` and
   `signal_date` (`adapters/_template/product_signals.sql`). An adapter that still ships `product_images.sql` fails with an
   explicit error: `v_product_images` is not part of contract v2.
   - *What to do:* nothing, unless you want impact ordering. Run the **Source contract** job after upgrading.
   - *Rollback:* the view and the `enrichment.product_signal` copy are ignored by 0.4.1.
6. **A new Unity Catalog Volume, `brickfill_published_images`**, created by the platform bundle (`prevent_destroy`). It
   holds the images of approved products, content-named and never deleted.
   - *Who:* whoever deploys the platform bundle (the principal needs `CREATE VOLUME` on the schema, as for the evidence
     Volumes).
   - *Rollback:* the CLI refuses a deploy that would destroy the Volume. Keep `resources/published_images.volume.yml` when
     rolling the bundle back, or remove the Volume by hand once its files are no longer needed.
7. **A new images job and a new task.** `BrickFill · Product images (uploads)` normalizes pictures that reviewers upload; its
   id goes in the app-bundle variable `images_job_id` (`none` = uploads off), and `grant_access` gives the app
   `CAN_MANAGE_RUN` on it. The enrichment job gains an `images` task between `enrich` and `load_lakebase`, and
   `load_lakebase` now has `run_if: AT_LEAST_ONE_SUCCESS`, so a failure of the images task never keeps the text of a
   product from the app. The task spends model tokens (one vision call per product) and no Firecrawl credits. New job
   parameters: `collect_images` (default `true`) and `images_model_endpoint` (default: the enrichment model).
   - *Who:* every deployment of the platform bundle.
   - *What to do:* deploy the platform bundle, deploy the app bundle with `--var images_job_id=<id>` (`databricks bundle
     summary -t <target>`), run `scripts/grant_app_access.py`. To keep image costs at zero, run the job with
     `collect_images=false`.
   - *Rollback:* the 0.4.1 enrichment job has no images task and spends nothing on images.
8. **Images are not required by default** (`images_required` is off). Switch it on per category on the Rules screen to block
   the approval of a product without images. `IMAGES_REQUIRE_RIGHTS_CLEARED` is gone from the app: the rule
   `images_require_rights_cleared` per category (off by default) blocks approval until rights are *cleared*. The publish
   job has its own parameter of the same name (default `false`) that holds back images whose rights are not cleared;
   set both if you need the guarantee end to end. Legal decides; see `docs/images.md`.
9. **Enrichment from the app is a plan, then a confirmation.** The app asks for a plan first (`POST /api/enrichment/plan`:
   what runs, what reopens an approval, what is skipped and why, the estimated credits and tokens, the limits left) and the
   request carries that plan (`POST /api/enrichment/requests` with `planId`, `idempotencyKey` and `collectImages`). A
   request no longer starts a run by itself: it queues work items, and a dispatcher in the app (every 30 s) starts the
   one queue run of the enrichment job (`source=queue`); a reconciler (every 60 s) closes runs that died. The daily
   batch and the `ean` list record their own items, so **Runs** shows all of them.
   - *Who:* API clients that posted the 0.4 request body (a list of GTINs), and operators who paused the app to stop
     spending.
   - *What to do:* call the plan first. To pause spending, set `enrichment_dispatch=off`: requests are accepted and stay
     queued. New app-bundle variables: `enrichment_dispatch`, `enrichment_concurrency` (only used for the minutes
     estimate), `enrichment_stale_after_minutes` (default 45) and `timezone_id` (the app's "today" for the daily limit).
   - *Rollback:* items still queued are not started by 0.4.1; cancel them first on **Runs**.
10. **Guarded batch approval is off in every workspace until an administrator switches it on.** Approving many products
    after a person judged a server-drawn sample is the only code path that approves a list. It needs `batch_enabled` in the
    global settings; while that is off every batch route answers `403 BATCH_DISABLED`, administrators included. Once it is
    on, reviewers and administrators may use it. Thresholds come from environment variables of the
    app, each clamped to a safe range (a typo never widens the guard): `BATCH_SAMPLE_RATE` (0.05 to 0.10, default 0.10),
    `BATCH_MAX_DEFECTS` (0 to 25, default 0), `BATCH_MAX_SIZE` (1 to 200, default 200) and
    `BATCH_MIN_IMAGE_CONSISTENCY` (0 to 100, default 80; stored with each batch but not applied: a batch never takes a
    product the single approval would block).
    - *What to do:* nothing to keep today's behaviour.
    - *Rollback:* products approved by a batch are ordinary approvals for 0.4.1.
11. **A migrations runner for the app's Postgres schema** (`server/migrations`, files `000` to `080`).
    - *What it does on an existing deployment:* at start-up, before any route, it takes a Postgres advisory lock, applies
      every file not yet recorded in `brickfill_app.schema_migration`, each in one transaction, and records its SHA-256.
      `000_baseline` is the old per-route DDL, idempotent, so existing and new databases converge. Later files add the
      workflow columns on `product_review`, the team and limits tables, the work queue, the event-log columns and
      triggers, guarded batch tables, image decisions and review domain tables. Two instances starting together take
      turns. An applied file that was edited makes the app refuse to start and name the file.
    - *Who:* every deployment. The app's service principal must own the `brickfill_app` schema (it does when 0.4.1 created
      it).
    - *What to do:* deploy the app and read its log on the first start: it prints `[migrate] N applied, M already applied`.
      Take a Lakebase branch or backup first if your policy asks for one.
    - *Rollback:* deploy 0.4.1. There is no `down` migration; the old app ignores what was added. Note that `audit_event` and
      `settings_event` now refuse `UPDATE`, `DELETE` and `TRUNCATE` (0.4.1 only inserts into them).
12. **Per-user rate limits in development.** In fixture mode the limiter counts per `X-Dev-User` instead of per address, so
    local and browser tests behave like production. No effect on a deployed app: it counts per signed-in user (300 reads,
    60 writes, 10 enrichment requests and 20 uploads a minute; `429 RATE_LIMITED` with `Retry-After`).

### Added

- **Review workstation (`/review/:ean`).** Attributes grouped by the work they need (*To check* first, *Checked*,
  *Verified by rule*), the evidence beside them (a bottom sheet under 1,024 px), a decision bar with *Undo*, and a
  keyboard path through the queue. Every edit follows the attribute's criticality: **critical** values (a unit, or the roles
  `size` and `model`) need a source and an excerpt, **standard** ones a source or a reason of 10 characters or more, and
  **editorial** text only passes the deterministic validators. Rejecting needs one of five reasons and can suggest a rule.
  Approving returns the list of blockers (`409 BLOCKED`) instead of a generic error.
- **One workflow state for every screen.** `NOT_ENRICHED`, `ENRICHING`, `AWAITING_REVIEW`, `IN_REVIEW`, `REOPENED`,
  `APPROVED`, `PUBLISHED` and `REJECTED` are derived once, in SQL (`src/brickfill/sql/workflow.sql`), and read by the
  catalog, the queue, the publish job and the daily batch; the client no longer derives any state. The flags
  `previously_enriched`, `exception` and `images_to_check` ride along.
- **Overview and Catalog.** State tabs, URL-addressable filters, list and gallery views, scope selection, and ordering by
  impact when `v_product_signals` exists.
- **Enrichment confirmation and Runs.** The plan, its cost and its limits before anything spends; the **Runs** screen with the
  stage of every product, credits, tokens, the failure code and what to do, and *Cancel*. Per-user daily product limits
  and a monthly credit budget with an alert (set by administrators); a failure registry of codes shared by the job and the
  app (`src/brickfill/failures.py`).
- **Product images.** Candidates are extracted from the pages the agent already captured (no extra search or scrape), fetched
  through the SSRF guard, measured, de-duplicated, scored by one tool-less vision call per product, and normalized (crop,
  flat background, square canvas, JPEG) without any generative step. The reviewer sees the proposed set with a consistency
  score, reorders it by keyboard, rejects with a reason, uploads a picture, flags usage rights and confirms the set;
  only a confirmed, non-flagged set is published. See `docs/images.md`.
- **Guarded batch approval screen** (see item 10): eligibility with the reasons for every product left out, the seeded sample,
  a verdict per sample product, and a locked release that revalidates the batch.
- **Team and Audit screens.** The team, roles and limits; a global audit log that merges product, settings, request and run
  events (filters by actor type, action, object and date; cursor paging; CSV and JSONL export for administrators).
- **Rules per category.** Five sections with the origin of every effective value (`explain`), draft and save bar, preview,
  test before saving, `409 RULE_CONFLICT` when a category override clashes with its template, criticality overrides per
  attribute and the `images_*` rules.
- **Schema migrations runner** (item 11), **offline fixture mode** (`BRICKFILL_FIXTURE=1`, a local Postgres and three
  synthetic people, no workspace, token or Firecrawl key), and a **Playwright and axe suite** run in CI (see
  `docs/testing.md`).
- **Image API.** `GET /api/products/:ean/images`, `PUT .../images/set` (one atomic save of selection, order, cover and
  confirmation; `409 IMAGE_SET_STALE`), reject and restore with reason codes, rights (`NOT_CHECKED`, `CLEARED`, `FLAGGED`),
  uploads (magic-byte policy and a 10 MB cap, processed by the images job) and a file route that serves renditions from
  the path stored in the database (fixed content type, `nosniff`, `CSP: sandbox`, immutable cache).
- **`images_*` rules** (minimum and maximum images, thresholds, canvas, background, rights) in the content profile, the
  Settings screens and `explain`.
- **Data contract v2** (item 5), **publish contract v2** (item 4).
- **Security checks in CI.** Dependabot (npm, uv, Actions), `npm audit`, `pip-audit`, CodeQL and dependency review; the
  security regression suites of the web layer and the SSRF guard (`docs/threat-model.md`).
- **Documentation.** `docs/threat-model.md`, `docs/images.md`, `docs/testing.md`, `docs/ui.md`.

### Changed

- **Enrichment from the app queues work** (item 9) and the daily batch records its items.
- **Images are not required by default** (item 8).
- **The Playwright job** may take up to 30 minutes (it takes 16 to 17 minutes on the runner) and caches its Chromium build.
- **Dependencies.** `@databricks/appkit` and `appkit-ui` 0.38.1 to 0.112.1, `react-router` 7.18.7, `typescript-eslint` 8.75.0,
  `orjson` 3.13.0, `pyasn1` 0.6.5 and the pending Python minor and patch updates; the npm and Python audits report no known
  vulnerability. The OpenTelemetry overrides that held AppKit 0.38 back are gone.
- The UI copy was reviewed in English, Brazilian Portuguese (the review step is *Conferência*) and Spanish (*tú*), with a
  longer pseudo-language to catch cut text.

### Fixed

- **Two tabs editing one value no longer overwrite each other.** `POST /api/products/:ean/attribute-overrides` accepts an
  optional `expectedEventId` (additive; API clients that omit it behave as before) and answers `409 REVIEW_STALE` with the
  conflict when the product changed since that event. The edit form sends it, and keeps the typed value and reason through
  Cancel, a reload and "Keep mine", as the review decision does.
- One click on a Catalog tab is one step of Back (it pushed the same address twice).
- The evidence sheet has one heading per attribute (its dialog title is no longer a second `h2`).
- The placeholder of the category combobox meets the contrast minimum in the dark theme.
- The page is no longer blank in development under the enforcing Content-Security-Policy.
- Rule conflicts are listed in numeric order.

### Security

- **SSRF closed** (T-01, S10). One guard (`brickfill.net_guard.fetch_public`) is used by image downloads, PDF evidence and
  screenshot downloads: HTTPS on port 443 only, every resolved address must be public, the connection goes to the validated
  address, redirects are followed by hand (at most 3) and each hop is validated again, with size and time caps and a
  magic-byte allow-list. The DNS-rebinding gap noted for PDFs in 0.4 is closed.
- **Authorization** (S1, S3): roles on every write, fail-closed rules editing, capability checks on reads that expose people or
  money, the roles looked up per request (cached 15 s) and `503 AUTHZ_UNAVAILABLE` when they cannot be read.
- **Web hardening** (S4, S7, S8, S9, S11): a Content-Security-Policy that is enforced (`CSP_MODE=report-only` exists for
  debugging), `nosniff`, `frame-ancestors 'none'`, referrer and permissions headers on every response; `Origin` and
  `Sec-Fetch-Site` checks on every write plus a custom header on uploads; rate limits; `https:`-only links; an allow-list of
  named queries with validated paging.
- **Audit** (S5): `audit_event` and `settings_event` are append-only (a trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`),
  a rejection needs a reason, and the log is exportable. The table owner can still drop the trigger, which is why the
  tamper-evident hash chain stays on the roadmap.
- **Evidence files** (S6): the app reads only the known layout of the evidence Volume (no listing, no preview), and images are
  served by a database-keyed route.
- **Spend** (S2): per-user daily limits, a monthly budget with reservations, one open work item per product (a unique index),
  an idempotency key on requests, and a job-side cap and budget exit.
- **Hostile images** (T-03, T-04, T-05): decoding happens only in the job (Pillow, 50 megapixels, 10 MB, JPEG, PNG and WebP
  only, metadata dropped), the vision call has no tools and a closed output schema, and a score never publishes anything.
- **Supply chain** (S14): GitHub Actions pinned to commit SHAs, Dependabot, `npm audit`, `pip-audit`, CodeQL and dependency
  review. 1.0 clears the advisories open at the time (react-router, ws, dompurify, systeminformation, body-parser,
  cross-spawn, glob and minimatch, `@opentelemetry/instrumentation-http`, orjson, pyasn1).
- See `docs/threat-model.md` for what is accepted: header trust behind the Apps proxy, the audit owner, a hostile vendor
  response, and image rights, which software cannot decide. Two planned items did not ship in 1.0: the least-privilege
  Postgres role of the jobs (F15) and the audit hash chain (F7, stretch).

## [0.4.1] - 2026-12-10

### Fixed

- **Approved and published products were hard to find again.** They stayed in the catalog but sorted after every
  product still in the review queue, with no way to filter by the reviewer's decision, so a product could not be
  found to enrich it again or to reuse it in a demo. The catalog has a new **Review** filter (Ever enriched, Approved,
  Rejected, In review, Awaiting review), also reachable by link (`/catalog?review=APPROVED`).

## [0.4.0] - 2026-12-10

### Added

- **Enrich from the app.** The catalog has a checkbox per product (and one for the page) and an **Enrich N selected**
  action; the product page has an **Enrich** / **Enrich again** button. Both ask for confirmation, then start one run of
  the enrichment job with the `ean` parameter, show that the products are being enriched, and refresh when the run
  finishes. The app records who requested what (`enrichment_request`, audit events) and refuses a product that is
  already in an open request. New app-bundle variables `enrichment_job_id` (off while `none`) and
  `enrichment_max_products`; `grant_access` also gives the app `CAN_MANAGE_RUN` on the job.
- **A real sample catalog for the dev target.** `brickfill_mock_source_data` now writes, by default, 1,296 real
  consumer-electronics and appliance products (real GTINs, brands and titles in Brazilian Portuguese, with
  Portuguese attribute names and vocabularies) instead of a generated fictional retailer, so a demo enrichment finds
  actual pages. The file holds facts only (no descriptions, images or prices) and its provenance is documented in
  `src/brickfill/sample_catalog/README.md`; `scripts/collect_sample_catalog.py` refreshes it. New variable
  `mock_catalog` (`sample` default, `synthetic` for the previous generated retailer).

### Changed

- **`use_native_web_search` now covers every search.** With `"true"`, the agent's own searches also run on
  `system.ai.web_search` (they used Firecrawl search before), and a failure of Managed Web Search is reported instead
  of silently using Firecrawl search. The enrichment job checks `system.ai.web_search` before any paid request and
  fails fast when the workspace cannot serve it. The research trace counts these searches in the new `web_searches`.

## [0.3.1] - 2026-11-09

### Changed

- The default Foundation Model endpoint is now Claude Sonnet 5.5 (`databricks-claude-sonnet-5-5`).

### Fixed

- Review-app locale resources now satisfy their recursive message type directly, so the AppKit lint gate passes
  without double type assertions.

## [0.3.0] - 2026-11-05

### Added

- **One reference capture per attribute.** Each attribute shows a single capture of its value, from its most reputable
  source that can show it (official, authorized distributor, recognized retailer, other; within a tier, a source
  already cropped first). When that source has no crop, the focused capture tries it and then the next source, round
  after round, so an attribute is left without a capture only when no source can show the value. The attribute review
  lists every source that backs the value, in that order, and marks which one the capture comes from; a fallback says
  why the more reputable source could not be captured, in plain words. New evidence columns `is_reference`,
  `source_rank` and `capture_code` (ALTERed into existing tables), and the published evidence lists the reference
  capture first.
- `focus_max_credits` job parameter (6 by default): the focused scrapes (1 credit each) one product may use.

- Searchable category pickers: the catalog filter, the Settings scopes, the category templates and the Attributes
  screen find a category by name, identifier or synonym (from the category templates), ignoring accents and case.
- `dismiss_overlays` job parameter (off by default): before the screenshots, also answer the notices beyond the
  cookie banner (welcome tours, location or region prompts, newsletters, notification requests, stacked dialogs),
  from a closed list of labels and never accepting anything, with safeguards so the page itself is never hidden.
  Checked on synthetic pages at window heights 1080 and 100000 (`tests/test_overlays.py`, with Chrome and
  `BRICKFILL_BROWSER_TESTS=1`). Its passes take room under Firecrawl's limit of 50 actions per scrape, so a focused
  capture shows at most 7 values of a page with it (9 without).
- Every scrape stays within Firecrawl's 50 actions: actions the agent asks for beyond the room the capture leaves are
  dropped instead of failing the scrape with HTTP 400.

- **Category templates** screen: the content model of each product type (title formula with a live example,
  fact-sheet sections and fields, facts always shown, required and optional), matched to departments, categories and
  subcategories by id, name or synonym. Templates are one more settings layer (between the global settings and the
  per-category overrides), appear in each product's provenance with their revision and change `settings_hash`. Saves
  are versioned (409 on a concurrent change), the history keeps every field before and after, and an optional JSON
  file loads templates once at the first start (`category_templates_seed`).
- **Attributes** screen: mark each attribute of a subcategory as required or optional. The load job syncs the source's
  `is_required` to Lakebase; the team's choice lives in the app's own table, so syncs never overwrite it. Effective
  requirement = choice, then source, then `attributes_required_default`, used in the agent's definitions and in
  `MISSING_REQUIRED_ATTRIBUTE`; `product_attribute.required_origin` records where it came from.
- **Agent instructions** screen: additional style and emphasis instructions (up to 4,000 characters), versioned with
  restore, editable only by `agent_instructions_editors`. The prompt places them after the fixed rules, which they
  cannot change; each result records `instructions_version` and `prompt_version`.
- Profiles and templates accept `synonyms` in category matches, `required_fact_labels`, `optional_fact_labels` and an
  exact `fact_sheet.layout`; the validator flags a hyphen used between words of the title (`TITLE_HYPHEN_SEPARATOR`)
  and fact-sheet sections outside a template (`FACT_SHEET_EXTRA_SECTION`).

- PDF sources are visual evidence. PDFs cited by the agent are downloaded directly (HTTPS only, public hosts only,
  redirects checked at every hop, 30 MB and 250 pages at most, encrypted files refused), without Firecrawl credits.
  PDFium (`pypdfium2`) gives the agent the text and each page a text map, so values are cropped from the right page,
  with table rows as one piece. Without a match the rendered page stays as the capture, and the app labels PDF crop
  failures apart. PDFs are no longer excluded from the credit-limited recapture.
- `pdf_ocr` and `pdf_ocr_max_pages` job parameters: scanned PDFs (no text layer) can be read with `ai_parse_document`
  (billed per page). Off by default.

### Fixed

- Full-page crops work again with Firecrawl's tall rendering window (1920×100000). The crop used to require the image
  height to match the document height, so every web crop failed and every page paid for a focused capture. One scale
  from the width is used now, and only blocks inside the part of the layout that the image shows are cropped.
- The focused capture takes a full-page screenshot. In the tall window the page never scrolls and a screenshot of the
  visible window came back cut to its first 1080 px, so values below them were left as `SCREENSHOT_ONLY`.
- A blank (single-color) screenshot is no longer shown as the page capture: the page fails with "blank screenshot",
  the image stays archived for the audit, and the app shows its own label.
- A page whose text map is missing after the screenshot now fails (`FAILED`, with the reason) instead of being labeled
  `SCREENSHOT_ONLY`.
- Pages that add a fragment, a variant or tracking parameters to their address during the capture are no longer
  rejected as "changed address"; a change of path still is.
- Error messages are no longer garbled when no secret is configured.
- Review app: an unknown address shows the app's own "Page not found" instead of the router's developer error page.
- Agent instructions: the character counter showed "{{length}}" instead of the count; read-only text is no longer
  dimmed as if disabled.
- Settings history listed category template and attribute requirement changes (with "[object Object]" values); it
  now shows only the settings scopes, and each screen keeps its own history.
- Saving a category template no longer records empty fields or a reordering of the same object as changes.

### Changed

- A focused capture shows up to 9 values of a page per scrape (7 with `dismiss_overlays`), and a page with more values
  takes more scrapes instead of leaving the rest without a crop. The value is no longer scrolled to: in Firecrawl's
  1920×100000 window the page never scrolls.
- The person responsible for a curation decision is the signed-in user (Databricks Apps), recorded by the server; the
  review form shows it read-only, with who made the last decision when it was someone else, instead of a free-text
  field.
- The capture never clicks a control that opens a popup (`aria-haspopup`): a "see more" that opened the product
  sheet in a modal covered the description it had just expanded, so its values were never cropped. A focused capture
  now also opens what a visitor can open (a clipped description, accordions) before locating the values, as the
  full-page capture does.
- A refused Firecrawl request keeps Firecrawl's own explanation in `capture_error`. Timeouts and server errors are
  tried once more, and a 402 (no credits left) stops every further paid request of the run.
- Category templates are edited on their own page (`/templates/<id>`) instead of a modal: the sections in panels, a
  sticky live preview (the title built from example values, with its length against the profile limit, and the
  fact-sheet outline), tag fields for synonyms, fields and facts, one search for departments, categories and
  subcategories, and a sticky save bar that says what is unsaved or missing. Leaving with unsaved changes asks first.
- The template, attribute, instruction and settings histories show one row per save, with lists as added and removed
  tags and ids by name. Active, inactive and required are tone tags with an icon instead of the action blue.
- Product review: attributes are no longer edited inside their table row. Each row shows the published value, how it
  is backed ("On the page", "Check capture", "No reference") and the checks it failed, and opens one side sheet that
  audits and edits the attribute (‹ › walks through the list). Evidence is attached through a drop area (drop, paste
  or choose a screenshot) instead of the browser's file input. Validations are grouped by rule, with the affected
  attributes one click away; the decision is four described options under a readiness line; the evidence and history
  are divided lists.
- Attributes opens on an overview of the subcategories (attributes, required, team choices); the sidebar groups its
  items under Review and Configure; Agent instructions puts the editor and its versions side by side.
- Titles separate their parts with spaces: the prompt no longer asks for a hyphen as separator, and leaves out
  the parts of the title formula without a verified value.
- `scripts/replay_capture.py` also crops the archived screenshot with the current code and prints the window height
  of the text map, so crop regressions are caught without spending credits.

## [0.2.1] - 2026-10-27

### Changed

- Python 3.11 is the minimum version (3.11–3.12). Pillow 13 no longer supports Python 3.10, which reaches end of life
  in October 2026. The serverless jobs already run Python 3.12.

### Security

- Review app dependencies upgraded past known vulnerabilities: react-router 7.18.4, zod 4.6.7, and in development
  sharp 0.35.5 and vitest 4.1.12. Transitive packages that AppKit pins (OpenTelemetry, dompurify, echarts, js-yaml,
  qs, uuid, ws) are lifted to patched versions with npm `overrides`.
- Pillow 13.0.0 (also in the jobs' `job_dependencies`) and certifi 2026.10.23, past known vulnerabilities; pytest 9
  for development.

## [0.2.0] - 2026-10-23

### Changed

- Review app redesigned in the Databricks workspace's own product language, so it reads as part of the workspace it
  runs in: white and cool-gray surfaces, the action blue only for the primary action, selection and focus, a left
  sidebar, 32px controls with a mouse (44px on touch), 4px status tags, underline tabs and gray table headers. The
  overview shows one summary panel, the catalog filters are a toolbar above the table, the product name is the row's
  link, numbers are right-aligned and products never enriched show "—" instead of 0%.
- The product page shows the same status as the catalog (the enrichment status, plus the review decision once there is
  one).
- A plain `vX.Y.Z` tag is published as the latest release; only a suffixed tag (`v1.0.0-rc.1`) is a pre-release.

## [0.1.0] - 2026-10-23

First public release.

### Added

- Canonical data contract (`v_products`, `v_attributes`, `v_attribute_options`) with adapters, documented views and
  contract checks.
- Enrichment job on serverless Lakeflow Jobs: Firecrawl search and scrape, full-page screenshots and evidence crops,
  a Foundation Model agent, deterministic validation and a quality score.
- Configurable content: editorial profiles, locale packs (en, pt-BR, es) and market packs (BR, ES, MX, US), set in the
  bundle or per category on the app's Settings screen.
- Review app on Databricks Apps, served from Lakebase: overview, catalog with filters and the review queue, product
  review with evidence, edits with evidence, approval and audit trail.
- Review app for keyboards, screen readers, phones and tablets: labeled controls, page headings and a skip link,
  errors shown next to the action that failed, field outlines at 3:1, card layouts below 1024px and 44px touch
  targets; each review and enrichment status has its own tone and icon, and the brand color is kept for actions. The
  first load sends about 185 KB (Brotli, cached for a year) instead of 2.2 MB: unused AppKit chart libraries are left out of the bundle.
- Publish job for approved products and an evidence recapture job.
- Lakebase compute that autoscales between 0.5 and 16 CU (`lakebase_min_cu`, `lakebase_max_cu`) and suspends after
  30 minutes without connections.
- Decisions bound to the result they were made on: an approval or rejection records its enrichment run and is
  refused when the product changed meanwhile; edits and evidence reopen an approval; a product enriched again or
  changed after its approval returns to the review queue and keeps its last published version until approved again;
  manual evidence of an AI value stays with its run. The review queue and the batch capacity count every result
  without a decision.
- Evidence linking: a candidate value is matched to the facts that state it up to spelling, unit or a market
  equivalence, and a candidate its own source contradicts goes to review (`EVIDENCE_VALUE_MISMATCH`).
- Evidence follow-up: one cached model turn, without Firecrawl, asks for the facts behind candidates left without
  evidence.
- Agent cost controls: a moving prompt-cache breakpoint, schema-constrained repairs where the endpoint supports
  them, and no second scrape of a page already extracted.
- `scripts/replay_capture.py`: replays the evidence crops of a past run from its archived text maps, without credits.
- CI on GitHub Actions (Python, app, bundles, secret scanning) and a tag-driven release workflow.

[Unreleased]: https://github.com/pedrotramos/BrickFill/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/pedrotramos/BrickFill/compare/v0.4.1...v1.0.0
[0.4.1]: https://github.com/pedrotramos/BrickFill/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/pedrotramos/BrickFill/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/pedrotramos/BrickFill/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/pedrotramos/BrickFill/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/pedrotramos/BrickFill/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/pedrotramos/BrickFill/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/pedrotramos/BrickFill/releases/tag/v0.1.0
