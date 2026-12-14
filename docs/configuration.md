# Configuration

Everything that changes from one retailer to another is configuration, not code.

| What | Where | Who changes it |
| --- | --- | --- |
| Which tables feed the catalog | Adapter SQL (`adapters/<retailer>/`) | Data engineer, once ([data contract](data-contract.md)) |
| Enrichment language, profile, market | Bundle variables (defaults) + the app's **Settings** screen | Catalog lead, any time |
| Editorial rules | Content profiles (`src/brickfill/content/profiles/`) + overrides on the Settings screen | Catalog lead / solution team |
| Language-specific vocabulary | Locale packs (`src/brickfill/content/locales/`) | Solution team |
| Country-specific rules | Market packs (`src/brickfill/content/markets/`) | Solution team |
| UI language, co-branding | App bundle variables | Whoever deploys the app |
| Who may do what in the app | `app_admins`, `settings_editors`, `agent_instructions_editors` seed the team (they add people at each start and never change a member); the **Team** screen manages it | Administrators |
| Daily product limits, monthly credit budget | **Team** screen | Administrators |
| Guarded batch approval | Global setting `batch_enabled` and `BATCH_*` environment variables | Catalog lead / administrators |
| Picture uploads in the app | App bundle variable `images_job_id` (job id of "BrickFill · Product images (uploads)"; `none` = uploads off; `grant_access` gives the app CAN_MANAGE_RUN on it) | Whoever deploys the app |

## Languages

Two languages drive the enrichment:

- **Content language** (`content_language`):
  - the language the model writes in;
  - covers titles, descriptions, fact-sheet sections, labels and values, FAQ and observations.
- **Catalog language** (`catalog_language`):
  - the language of the retailer's attribute names and vocabularies;
  - vocabulary values are copied exactly and never translated;
  - empty means the same as the content language.

Evidence excerpts are always **verbatim, in the language of the source page**. This is required, not a style choice:
the visual evidence step locates the excerpt on the page to crop the screenshot. A Spanish catalog can therefore be
enriched from English manufacturer pages, with English excerpts as evidence and Spanish content.

The shipped languages are `en`, `pt-BR` and `es`.
- **Matching** (aliases, generic values, packaging terms, unit names) uses the locale packs of both languages.
- **Promotional-term checks and fact-sheet section names** use the content language.

## Editorial profiles

A profile (`content/profiles/<id>.json`) holds the editorial policy. The shipped `default` profile is deliberately
neutral:

| Rule | `default` |
| --- | --- |
| Title | ≤ 150 characters, must contain the verified brand, order: product type, brand, model, key feature, secondary feature, color, variant, quantity |
| Short description | 120–300 characters, third person, no links, truncated at a word boundary |
| Meta description | 70–160 characters, **no required ending** (`required_suffixes: []`) |
| Fact sheet | Key features, additional features, dimensions and weight, package contents; must include the GTIN, brand and supplier |
| FAQ | 5–8 questions, official sources only |
| Images | One to five per product, short side ≥ 1000 px (rejected below 600), normalized to a 2000 × 2000 white square; not required (`images_required` off). See [Images](images.md) |
| Units | metric |
| Other | No emojis; no promotional terms from the locale pack |

Profiles can also declare:

- **`category_rules`:** facts that must appear for some categories, matched by id, name or synonym (names and synonyms
  are compared without accents or case; a synonym matches whichever level's name it equals). Labels are semantic keys
  translated by the locale packs:

  ```json
  "category_rules": [
    {"match": {"category_names": ["Appliances"], "synonyms": ["Home appliances"]}, "required_fact_labels": ["warranty", "height", "width", "depth", "weight"]}
  ]
  ```
- **`required_fact_labels` / `optional_fact_labels`:** facts every product of the profile must show, or shows when the
  sources state them.
- **`fact_sheet.layout`:** an exact fact-sheet structure (`[{"section": "key_features", "fields": ["Power"]}]`). With a
  layout, the fact sheet has only those sections (`FACT_SHEET_EXTRA_SECTION` flags any other).

- **`meta_description.required_suffixes`:** a call to action the meta description must end with, e.g.
  `["Shop now!"]`. When set, it is enforced by the `META_SUFFIX` rule and added to the prompt.
- **`severity_overrides` / `disabled_rules`:** turn a validation rule into a warning, or off, by issue code.

To add a profile, create `content/profiles/<id>.json`, regenerate the app manifest
(`uv run python scripts/export_content_manifest.py`), run `uv run pytest` and redeploy both bundles.

## Markets

A market pack (`content/markets/<code>.json`) holds what depends on the country rather than the language. The
shipped markets are `BR`, `ES`, `MX` and `US`; `market` empty disables all market rules.

| Field | Effect |
| --- | --- |
| `regulatory_bodies` | Certifications the fact sheet should include when they apply (e.g. ANVISA/INMETRO/MAPA for `BR`). Added to the prompt only when present |
| `search_location`, `country`, `languages` | Passed to Firecrawl search/scrape when the tool exposes `location`/`country`, so results come from the retailer's market |
| `deprioritized_domains` | Marketplaces ranked lower when choosing pages to extract (they rarely carry citable specs) |
| `preferred_domains` | Domains ranked higher |
| `value_equivalences` | Groups of values that mean the same in this market, e.g. `[["110V", "127V"]]` in `BR` (nominal and measured voltage). A candidate then matches a vocabulary option or a fact of an equivalent value |

## The Settings screen

The **Rules** screen (`/rules`; the old addresses `/settings`, `/templates`, `/attributes` and `/instructions` redirect to its
sections) lets the catalog team change the enrichment without a deploy. This page describes the settings section; the
others follow below. Values are
stored in Lakebase (`brickfill_app.app_settings`, `brickfill_app.category_settings`), and every change is audited in
`brickfill_app.settings_event`.

- **Global:** content language, catalog language, profile, market, and overrides of the main profile rules: title and
  description lengths, meta-description suffixes, FAQ on/off, units, minimum image size.
- **Per category:** content language, profile and overrides for one category.

The enrichment job reads the settings once per batch and resolves each product field by field:

```
subcategory > category > department > global settings > profile file
```

The app creates the global settings from the deployment defaults the first time it starts, so they live in Lakebase
from then on. The job parameters (`content_language`, `catalog_language`, `content_profile`, `market`) apply only
while there is no global settings row, which means before the app has ever started. Once the row exists, changing a
job parameter has no effect: change the setting in the app.

`market` and `catalog_language` are global only. A global setting left empty (no market, or a catalog language that
follows the content language) stays empty; the job parameter does not fill it in. What each product was enriched with is recorded:
- in `product_enrichment`: `content_language`, `content_profile` and `settings_hash`;
- in `enrichment_run.settings_json`: the snapshot and the provenance of every field.

The app shows the content language of each product as a badge.

- **Failure safety:**
  - If the Lakebase endpoint is configured but the settings cannot be read, the run fails rather than generate
    content in the wrong language.
  - If the global settings row doesn't exist yet (the app was never started), the job parameters apply.
- **Existing products:** changing the language does **not** re-enrich products already enriched. Reprocess them
  explicitly with the `ean` job parameter.
- **Who can edit:** people with the *Rules editor* or *Administrator* role (see [Roles and the team](#roles-and-the-team)).
  Until one exists nobody can edit, and the screen says so. Each change is audited with the user's identity.

## Category templates

The **Category templates** page (`/templates`) holds the content model of each product type, so the content team can
adjust, for example, the model of a hair dryer without a pull request. Each template opens in its own editor
(`/templates/<id>`, or `/templates/new`), with a preview of the title built from example values and of the fact-sheet
outline:

- the product type's name and the departments, categories and subcategories of the source it covers, plus
  **synonyms** (other names the sources use), compared without accents or case;
- the **title formula**: parts in order, such as `Product type + Brand + Model + Speed + Temperature + Power + Color +
  Voltage`, with a live example. Parts are the profile's keys or any name; the agent fills each part only with a
  verified value and leaves out the others;
- the **fact-sheet structure**: sections and fields in order, and no other section;
- the facts always shown, required and optional; and whether the template is active.

A template is one more settings layer, saved as override keys (`title_order`, `fact_sheet_layout`,
`fact_sheet_must_include`, `required_fact_labels`, `optional_fact_labels`). Each product gets the most specific
active template (subcategory, then category, then department; ties by id):

```
subcategory > category > department > category template > global settings > profile file
```

The template applied is in each product's provenance (`template:<id>@r<revision>`) and in `settings_hash`, so the
audit shows which version of the template produced each result. Every save sends the revision it read; a save over
someone else's change answers 409. The history keeps the revision, author, date and every field before and after.

**Initial load.** To bring templates from another tool, put a JSON list of templates
(`[{"id", "name", "match", "overrides", "active"}]`) in `app/brickfill/config/` and set `category_templates_seed` to
its file name. At start the app inserts the templates whose id does not exist yet; restarts insert nothing again,
and templates edited in the app are never overwritten.

Every title, whatever the template, separates its parts with spaces: a hyphen or dash between words
(`Deep Repair for - Damaged Hair`) is flagged by `TITLE_HYPHEN_SEPARATOR`.

## Attribute requirements

The **Attributes** page (`/attributes`) shows the attributes of each subcategory (found by name, id or synonym, with
its department and category) and lets the team mark each one **Required** or **Optional**, or follow the source:

- the source's `is_required` is synced to Lakebase by the load job (`enrichment.attribute_requirement_source`,
  replaced at every load: new pairs appear, pairs that left the source disappear);
- the team's choice is kept apart (`brickfill_app.attribute_requirement_override`), so a sync never overwrites it; a
  choice whose attribute left the source stays listed until it is cleared;
- **effective requirement = team choice → source `is_required` → `attributes_required_default`.** The enrichment job
  reads the choices at the start of every batch and uses the effective value in the attribute definitions the agent
  receives and in `MISSING_REQUIRED_ATTRIBUTE`. `product_attribute.required_origin` records where each value came
  from (`override`, `source` or `default`).

Every change is versioned (409 on a concurrent change) and recorded in the history.

## Agent instructions

The **Agent instructions** page (`/instructions`) holds additional instructions about style and emphasis ("always
mention the warranty", "avoid the term X"), up to 4,000 characters:

- every save creates a version, and "restore" creates a new version with an older text: history is never rewritten;
- the prompt places them in a delimited section **after** the fixed rules, stating that they cannot change the
  language, source, evidence, editorial, format or safety rules, and that page content stays untrusted; the text
  cannot close its own section;
- each result records `instructions_version` (and `prompt_version`) in `product_enrichment`, and the instruction hash
  is part of the rules identity, so the prompt cache follows the version;
- the same people who edit rules may edit them (the *Rules editor* and *Administrator* roles). `agent_instructions_editors`
  only seeds the Rules editor role (`none` falls back to `settings_editors`).

## Bundle variables

**Platform bundle** (`databricks.yml`): `content_language` (`en`), `catalog_language` (empty), `content_profile`
(`default`), `market` (empty) and `timezone_id` (`UTC`, used by the schedules). They are job parameters of
**BrickFill · Enrichment**. The four content settings are only a fallback for runs before the app has started: once the
app has created its global settings, the Settings screen decides and these parameters are ignored.

**App bundle** (`app/brickfill/databricks.yml`). Databricks Apps rejects an environment variable with an empty value, so
optional values use `none` for "not set":

| Variable | Env | Default | Effect |
| --- | --- | --- | --- |
| `content_language`, `catalog_language`, `content_profile`, `market` | `CONTENT_LANGUAGE_DEFAULT`, `CATALOG_LANGUAGE_DEFAULT`, `CONTENT_PROFILE_DEFAULT`, `MARKET_DEFAULT` | same as the platform bundle (`none` where the platform bundle is empty) | Seed the global settings on the app's first start; later changes are made on Settings |
| `app_admins` | `APP_ADMINS` | `none` | E-mails that become administrators (added at each start if not yet in the team). Needed to edit rules in a new deployment |
| `settings_editors` | `SETTINGS_EDITORS` | `none` | E-mails that become Rules editors, added at each start if not yet in the team (settings, category templates, attribute requirements) |
| `agent_instructions_editors` | `AGENT_INSTRUCTIONS_EDITORS` | `none` | E-mails that become Rules editors, added at each start if not yet in the team (`none`: the `settings_editors` list) |
| `timezone_id` | `TIMEZONE_ID` | `UTC` | Time zone of the app's "today" (the daily product limit) and of the monthly credit budget |
| `images_job_id` | `IMAGES_JOB_ID` | `none` | Job id of "BrickFill · Product images (uploads)"; `none` turns picture uploads off |
| `category_templates_seed` | `CATEGORY_TEMPLATES_SEED` | `none` | JSON file in `config/` with templates inserted once at start (initial load) |
| `ui_default_language` | `UI_DEFAULT_LANGUAGE` | `en` | UI language when the browser matches none of the shipped languages |
| `brand_customer_name` | `BRAND_CUSTOMER_NAME` | `none` | Co-branding: the header reads "BrickFill · for &lt;name&gt;" |
| `brand_customer_logo_url` | `BRAND_CUSTOMER_LOGO_URL` | `none` | Customer logo next to the BrickFill mark (https or same-origin only) |
| `brand_accent_color` | `BRAND_ACCENT_COLOR` | `none` | `#RRGGBB` accent that replaces the BrickFill primary color, with readable text chosen automatically |

## Roles and the team

Four roles decide what a person may do. A person may hold several; the server checks the capability on every write and on
the reads that expose people or money (a missing role is `403 FORBIDDEN`).

| Capability | Reviewer | Requester | Rules editor | Administrator |
| --- | :-: | :-: | :-: | :-: |
| Read the catalog, the audit and the runs | ✓ | ✓ | ✓ | ✓ |
| Review: check, edit with evidence, evidence, images | ✓ | | | ✓ |
| Approve or reject | ✓ | | | ✓ |
| Guarded batch approval (when `batch_enabled` is on) | ✓ | | | ✓ |
| Request an enrichment, cancel one's own | | ✓ | | ✓ |
| Edit rules: settings, templates, requirements, instructions, criticality, image rules | | | ✓ | ✓ |
| Manage the team, the limits and the budget, export the audit, cancel any request | | | | ✓ |

- **Seeding.** At every start, `app_admins`, `settings_editors` and `agent_instructions_editors` add the people they name
  who are not in the team yet (source `ENV_SEED`). They never change or remove an existing member, so removing an
  e-mail from a variable removes nobody. Manage the team on the **Team** screen.
- **People not in the team** get the workspace *default roles*, reviewer and requester at first, so an upgrade does not
  lock reviewers out. An administrator can narrow them (even to none) for a closed team.
- **Identity.** Every request must carry the e-mail Databricks Apps forwards (`X-Forwarded-Email`); it is lower-cased and an
  invalid one is refused. The app is meant to be reachable only through the Apps proxy.

## Limits and budget

Administrators set them on the **Team** screen; the enrichment confirmation applies them, and the request applies them
again, atomically.

- **Daily products per person.** The number of distinct products a person queued today (in `timezone_id`) against their own
  limit, or the workspace default. Products over the limit are listed as skipped in the plan (`USER_LIMIT`).
- **Monthly credit budget.** Credits used by finished items plus the reservation of open items (the median credits of the
  last finished items, 8 until there are some) against the budget. Products that would pass it are skipped (`BUDGET`), an
  alert shows at the alert percent (80 by default), and the enrichment job itself stops with `BUDGET_EXHAUSTED` before a paid
  call when the budget is spent.
- **Per run.** `enrichment_max_products` (app bundle, 50 by default) caps the products of one request; `job_max_products` (job parameter)
  caps what an operator can pass to the job by hand (500 by default).
- **Rate limits** are in [Web security](#web-security).

## Rules per category

The **Rules** screen shows, for a category, the effective value of every rule and where it comes from (`explain`): the
profile and market (`BASE`), the global settings, a category template, or a department, category or subcategory override.
Saving an override that a template already sets for that category is refused with `409 RULE_CONFLICT`, so the order of layers
never hides a rule. Saves are versioned and checked against the revision they were read from.

**Criticality** decides what an edit needs. The default comes from the contract, never from attribute names: an attribute with
a unit, or the roles `size` and `model`, is *critical*; the roles `color`, `brand`, `manufacturer`, `supplier`, `taxonomy`
and `other`, and an attribute with no signal, are *standard*; generated text is *editorial*. A rules editor may override it
per subcategory and attribute.

| Criticality | An edit needs |
| --- | --- |
| Critical | A source URL with an excerpt, or a screenshot |
| Standard | A source URL, or a reason of at least 10 characters |
| Editorial | No evidence, but the deterministic validators must pass (length, forbidden terms, emojis, links) |

The review step also needs one of five reasons to reject (`SOURCE_OUTDATED`, `WRONG_VARIANT`, `VALUE_CONTRADICTS_SOURCE`,
`OUT_OF_EDITORIAL_STANDARD`, `OTHER` with a note); a rejection may suggest a rule, which appears on the Rules screen.

## Image rules

The `images_*` rules sit in the content profile and are edited per category like any other rule. Defaults:

| Rule | Default | Effect |
| --- | --- | --- |
| `images_enabled` | on | Collect and score images |
| `images_required` | **off** | On: a product without a confirmed image set cannot be approved |
| `images_min_images`, `images_max_images`, `images_recommended_min` | 1, 5, 3 | Size of the set |
| `images_max_candidates` | 12 | Candidates kept per product |
| `images_reject_below`, `images_min_side` | 600, 1000 px | Short side: rejected below the first, flagged below the second |
| `images_min_sharpness` | 20 | Below it the image is flagged |
| `images_canvas`, `images_aspect`, `images_background`, `images_fill_percent`, `images_format` | 2000, `1:1`, `#FFFFFF`, 85, `jpeg` | The normalized output |
| `images_allow_non_white` | off | Accept a background that cannot be flattened |
| `images_allowed_roles` | front, back, side, angle, detail, in use | Roles that may enter the set |
| `images_min_consistency` | 80 | The set's consistency score the proposal tries to keep |
| `images_require_rights_cleared` | off | On: usage rights must be marked *cleared* before the product can be approved. The **Publish approved** job has a parameter of the same name (default `false`) that holds back images that are not cleared; set both to enforce it end to end |

The old keys `image_min_width` and `image_min_height` still work. [Images](images.md) explains the pipeline.

## Guarded batch approval

Approving many products at once is off until a rules editor or administrator sets the global setting `batch_enabled`
(`PUT /api/settings`, key `batch_enabled`). While it is off every batch route answers `403 BATCH_DISABLED`, administrators
included. The server picks the products that qualify (untouched since their result, no validation issue, evidence on every
required attribute, every critical attribute verified by rule, no image problem, no blocker a single approval would
raise), draws a sample for a person to judge, and releases the batch only when the sample has no more defects than allowed.
Environment variables of the app tighten it (not bundle variables: add them to `resources.apps.*.config.env` in
`app/brickfill/databricks.yml`); each is clamped to a safe range, so a typo never widens it:

| Env | Range | Default | Effect |
| --- | --- | --- | --- |
| `BATCH_SAMPLE_RATE` | 0.05 to 0.10 | 0.10 | Share of the batch a person judges (at least 5, at most 25 products) |
| `BATCH_MAX_DEFECTS` | 0 to 25 | 0 | Sample products judged defective that still allow the release |
| `BATCH_MAX_SIZE` | 1 to 200 | 200 | Products in one batch |
| `BATCH_MIN_IMAGE_CONSISTENCY` | 0 to 100 | 80 | Stored with the batch; not applied, because a batch never takes a product its single approval would block |

## Enrichment queue

Requests to enrich products from the app are queued first and started later: a dispatcher in the app starts the one
`source=queue` run of **BrickFill · Enrichment** every 30 seconds when items are waiting and no run is open, and a
reconciler closes the open items of every Jobs run that is over (failed, cancelled, or succeeded without finishing them). Three optional app bundle variables tune it (`none` counts as the default):

| Variable | Env | Default | Effect |
| --- | --- | --- | --- |
| `enrichment_dispatch` | `ENRICHMENT_DISPATCH` | `on` | `off` keeps accepting requests but starts no run (an operator pause); the items wait as `QUEUED` |
| `enrichment_concurrency` | `ENRICHMENT_CONCURRENCY` | `2` | Products the job works at once; only used to estimate the minutes shown in the plan |
| `enrichment_stale_after_minutes` | `ENRICHMENT_STALE_AFTER_MINUTES` | `45` | An item of an open run whose stage has not changed for this long is flagged Stalled in Runs (never failed automatically) |

`DATABRICKS_HOST` (set by Databricks Apps, not a bundle variable) is read to link each product of a run to its Jobs run.

## Web security

The app sets a Content-Security-Policy, `X-Content-Type-Options: nosniff`, a referrer policy and a permissions policy on
every response; refuses writes from another site (a foreign `Origin` or `Sec-Fetch-Site: cross-site` gets
`403 CROSS_ORIGIN_FORBIDDEN`); and limits each signed-in user per minute to 300 reads, 60 writes, 10 enrichment requests
and 20 screenshot uploads (`429 RATE_LIMITED` with `Retry-After`). Two environment variables of the app (not bundle
variables; add them to `resources.apps.*.config.env` in `app/brickfill/databricks.yml` only when needed) adjust this:

| Env | Default | Effect |
| --- | --- | --- |
| `CSP_MODE` | `enforce` | `report-only` sends the policy as `Content-Security-Policy-Report-Only`, so the browser reports violations in its console without blocking anything. Any other value enforces |
| `SECURITY_ALLOWED_ORIGINS` | unset | Comma-separated extra origins whose writes are accepted, for a proxy or alias that changes the `Host` the app sees. Each entry is a bare origin, `https://host[:port]` (no path, no trailing slash), compared exactly with the browser's `Origin`, scheme and port included; an entry in any other form is ignored. The app's own origin never needs to be listed |

The customer logo of `BRAND_CUSTOMER_LOGO_URL` is allowed as an image source only when it is an `https` URL; a
same-origin path needs nothing.

## UI languages

The app picks, in order:
1. the language the user chose in the header (remembered in the browser);
2. the browser language (`pt-PT` maps to `pt-BR`);
3. `ui_default_language`;
4. English.

Validation issues and server errors are stored as codes with parameters, so they are shown in the reader's language
whatever the language of the run.

To add a UI language:
1. Create `app/brickfill/client/src/i18n/locales/<code>/*.json` with the same files and keys as `en/`.
2. Register it in `resources.ts` and `languages.ts`.
3. Run `npm test`: the parity test fails until every key and placeholder exists.

To also enrich in that language:
1. Add `src/brickfill/content/locales/<code>.json`.
2. Regenerate the manifest.
3. Run `uv run pytest`.
