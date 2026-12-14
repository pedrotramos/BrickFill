# Roadmap

What we plan to improve next, roughly by impact. Each item comes from a measured run or a code review; pick one up by
opening an issue first, so the approach can be agreed before the work starts.

## Enrichment quality

- **Collapsed specification sections.** Most of the evidence crops still missing are values inside a section the page
  only shows after a click that `capture_scripts/reveal.js` does not recognize (status `NOT_VISIBLE`, "no page
  control"). Use `scripts/replay_capture.py` on a past run to collect the controls it misses.
- **Variant guard.** Discovery can return the official page of a sibling variant (another color or model code of the
  same family). Rank pages that state the GTIN or the exact model code first, and treat variant-specific attributes
  (color, voltage, model) from a sibling page as conflicts.
- **FAQ coverage.** FAQs require official sources, so products whose manufacturer page was not extracted get few or
  none. Options: look for the manufacturer page explicitly before writing FAQs, or let the profile accept authorized
  distributors.

- **Turn `dismiss_overlays` on by default** once measured captures show notices covering values often enough; the
  flag is off until then, because the cookie-only script is the safer default.
- **Accent-insensitive product search**: the catalog search box matches with `LIKE` (case-insensitive, accent
  sensitive); the category pickers already ignore accents.

## Cost and latency

- **Re-measure cost per product** with the moving cache breakpoint and the cached evidence follow-up, and update
  [FinOps](finops.md) section 2 (the current table predates both).
- **Per-product budget.** Stop a product early when its tokens or Firecrawl credits pass a configurable ceiling, and
  report it apart.
- **Agent settings as job parameters**: `max_steps`, `max_prefetch_urls` and `max_output_tokens` are constructor
  arguments today.
- **Discovery per category.** Products of the same subcategory and brand often share sources; reuse their discovery
  instead of searching for each one.

## Review app

- **Split the largest components**: `SettingsPage.tsx` is the largest screen file left.
- **Faster browser tests in CI**: the suite takes about 21 minutes (eight resident dev servers on a 4-core runner). The
  projects run one after another with one worker on purpose (each has its own server, schemas and read budget).
  Sharding the projects into parallel CI jobs, each with its own Postgres, would cut the time without removing a spec;
  serving the built app instead of eight Vite dev servers would cut the contention. The job names would change, so do
  it before the job becomes a required check.
- **Large catalogs**: `product_list` counts every match (`COUNT(*) OVER ()`) and searches with `LIKE`; add a trigram
  index on the search text or an estimated count past a threshold.

## After 1.0

Items the 1.0 design planned or deferred, so nobody has to rediscover them:

- **Least-privilege Postgres role for the jobs** (threat model T-02). The production jobs still use the Postgres role
  `databricks_superuser`; first verify that bundles can create a narrower role and its grants.
- **Tamper-evident audit.** A hash chain per stream with a verify endpoint (the append-only trigger ships in 1.0; the table
  owner can still drop it).
- **Vision probe of other endpoints.** It ran on `databricks-claude-sonnet-5-5` (decision `TOLERANT`,
  [images-probe.md](images-probe.md)); a cheaper vision endpoint for `images_model_endpoint` needs its own run, and a
  `STRUCTURED` result would allow switching `parse_mode` to `strict`.
- **Image retention and rights policy**, with legal input; no deletion code exists.
- **Impact metric as a setting.** The metric of the percentile is the first informed column; a setting to choose it is not
  read yet.
- **Rate limits shared between app instances** (they are per process today).
- **Existing images of the retailer** (`v_product_images`), "compare with current" and a skip reason for products that have
  images: dropped from contract v2.
- **Phase 3 of the plan:** channel readiness, source re-verification and rollback, supplier return, an impact report beyond
  the basics. `stale_source` exists as a flag and is always false.

## Done recently

See [CHANGELOG.md](../CHANGELOG.md).
