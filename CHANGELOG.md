# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). `CONTRACT_VERSION` in `src/brickfill/contract.py`
versions the canonical data contract separately.

## [Unreleased]

### Added

- **Data contract v2 (BE-12).** The optional `v_product_signals` view (visits, units, revenue, margin of the last 30 days)
  ranks the catalog by impact; adapters without it are unaffected. `CONTRACT_VERSION` is now `2`.
- **Image API (IMG-5).** `GET /api/products/:ean/images`, `PUT .../images/set` (one atomic save of selection, order, cover and
  confirmation; `409 IMAGE_SET_STALE`), reject/restore with reason codes, rights (`NOT_CHECKED`/`CLEARED`/`FLAGGED`), uploads
  (same magic-byte policy and 10 MB cap as evidence; processed by the new `images_job_id` job) and a file route that serves
  renditions from the path stored in the database (fixed content type, `nosniff`, `CSP: sandbox`, immutable cache). Migration
  `060_images`. The four image blockers now feed the approval.
- **`images_*` rules** (min images, max images, thresholds, canvas, rights, ...) in the content profile, the settings screens
  and `explain`; the images task reads them per product. `IMAGES_REQUIRE_RIGHTS_CLEARED` is gone: set the rule
  `images_require_rights_cleared` per category instead. New bundle variable `images_job_id` (default `none`: uploads off).

### Changed

- **Images: required images are off by default**; turn on `images_required` per category on the Rules screen to block approval of products without images.
- **Breaking: rules editing is closed until an administrator is configured.** Roles (reviewer, requester, rules
  editor, administrator) now decide who may do what. An empty `settings_editors` no longer means every app user: set
  the new bundle variable `app_admins` (and `settings_editors` / `agent_instructions_editors` for rules editors),
  which seed the team on the first start; people not in the team keep reviewing and requesting enrichment.

### Fixed

- **Two tabs editing one value no longer overwrite each other.** `POST /api/products/:ean/attribute-overrides` accepts an
  optional `expectedEventId` (additive; API clients that omit it behave as before) and answers `409 REVIEW_STALE` with the
  conflict when the product changed since that event. The edit form sends it, and keeps the typed value and reason through
  Cancel, a reload and "Keep mine", as the review decision does.
- One click on a Catalog tab is one step of Back (it pushed the same address twice).
- The evidence sheet has one heading per attribute (its dialog title is no longer a second `h2`).
- Dark mode: the placeholder of the Rules > Attributes category combobox reaches 4.5:1 (new `--placeholder` token).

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

[Unreleased]: https://github.com/pedrotramos/BrickFill/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/pedrotramos/BrickFill/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/pedrotramos/BrickFill/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/pedrotramos/BrickFill/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/pedrotramos/BrickFill/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/pedrotramos/BrickFill/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/pedrotramos/BrickFill/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/pedrotramos/BrickFill/releases/tag/v0.1.0
