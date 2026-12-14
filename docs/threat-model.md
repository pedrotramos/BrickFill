# Threat model

What BrickFill protects, who could attack it, where the trust boundaries are, which threats were found and what 1.0 does
about each. It was written for the 1.0 hardening pass (a read-only audit of 0.4.1 plus the new surface of images, the work
queue and roles) and is updated with what shipped. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

**Method.** An asset, trust-boundary and STRIDE walk over the [architecture](architecture.md). Severity is impact times
likelihood for a single-tenant retailer deployment behind the Databricks Apps proxy. IDs `S1` to `S14` come from the audit
of 0.4.1; `T-01` to `T-10` come from the new surface. Each fix has an ID (`F1` to `F24`) that tests and the
[CHANGELOG](../CHANGELOG.md) refer to.

## Assets

| ID | Asset |
| --- | --- |
| A1 | Integrity of the published catalog: approval publishes to the retailer's table |
| A2 | Spend: Firecrawl credits and model tokens |
| A3 | The audit trail |
| A4 | Evidence and image files: third-party page screenshots, source PDFs, scraped photos |
| A5 | Secrets: the Firecrawl key (a Unity Catalog secret) and the workspace credentials of the app and job principals |
| A6 | Availability of the review app and the queue |
| A7 | Reviewer identities (e-mails in logs and the audit) |

## Actors

- A signed-in reviewer, requester, rules editor or administrator: an insider, some of them careless, phished or malicious.
- A compromised reviewer account.
- **The author of any web page the agent reads.** Everything on a page is attacker-controlled: HTML, text, image URLs, image
  pixels and PDFs.
- The research vendor (Firecrawl) or an image CDN returning hostile responses.
- A supply-chain attacker (npm, PyPI, a GitHub Action).
- Someone who can reach the app container without the Apps proxy. Assumed impossible; the repository cannot verify it.

## Trust boundaries

| ID | Boundary |
| --- | --- |
| TB1 | Browser, Apps proxy, Express (identity headers) |
| TB2 | Express and Lakebase (the app principal owns `brickfill_app`) |
| TB3 | Express and the Jobs API and Volumes (the app principal holds `CAN_MANAGE_RUN` and writes the manual-evidence Volume) |
| TB4 | The job and the internet (Firecrawl, image CDNs, PDF hosts) |
| TB5 | The job and Foundation Model APIs (images and untrusted text go there) |
| TB6 | The job and Delta, Lakebase and the Volumes (the job principal) |
| TB7 | CI and the package registries |

## Threats and how 1.0 answers them

Status: **Shipped** (in 1.0 and covered by a test), **Partly** (what is missing is stated) or **Not in 1.0**.

| ID | Boundary | Threat (STRIDE) | Control | Fix | Severity | Status |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | TB1, TB2 | **E**: any signed-in user approved, edited, uploaded and started spend | Four roles; `requireCapability` on every write and on reads that expose people or money; a route-table test fails for a route with neither a capability nor an entry in the public list; optional second-person rule (`APPROVAL_REQUIRE_SECOND_PERSON=true`: the person who edited a product cannot approve it) | F1 | High | Shipped |
| S2, T-09 | TB3 | **D, EoP**: unbounded spend; duplicate or phantom runs from retries, double submits, two instances or a crash between "record" and "start" | Per-user daily limit and monthly budget with reservations; a durable work item first and the run second (a dispatcher under an advisory lock); one open item per product (partial unique index); idempotency key with a payload hash; job-side cap and budget exit (`BUDGET_EXHAUSTED`) | F2 | High | Shipped |
| T-01, S10 | TB4 | **SSRF**: a page names `http://169.254.169.254/...` or an internal host as an image; DNS rebinding; redirects to private addresses | `net_guard.fetch_public`: HTTPS on 443 only, no credentials in the URL, every A and AAAA answer must be public (IPv4-mapped, NAT64 and 6to4 judged by the IPv4 inside, Teredo refused), the connection goes to the validated address with Host and SNI kept, redirects by hand (at most 3) and re-validated, size and time caps, magic-byte content check. Used for images, PDFs and screenshots; environment proxies are never honored | F3 | High | Shipped |
| S3 | TB1 | **T, E**: settings, templates and requirements editable by everyone when the editors list was empty | Fail closed: only the Rules editor and Administrator roles edit; an empty list means nobody until `app_admins` is set | F4 | Medium | Shipped (breaking change) |
| S4 | TB1 | **T, I**: no CSP, nosniff, framing or referrer policy | Headers on every response, CSP enforced (`default-src 'self'`; scripts by hash, no `unsafe-inline`; `frame-ancestors 'none'`); a Playwright test asserts no violation on every route | F5 | Medium | Shipped |
| S4b | TB1 | **D**: no rate limiting | Token buckets per user: 300 reads, 60 writes, 10 enrichment requests and 20 evidence uploads a minute, `429 RATE_LIMITED` with `Retry-After`. In memory, one instance | F6 | Medium | Partly: per process, not shared between app instances |
| S5 | TB2 | **R, T**: audit not append-only, capped at 100 per product, no global view, optional reject reason | A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on `audit_event` and `settings_event`; unified log with filters and export; a rejection needs a reason | F7 | Medium | Partly: no hash chain (see residual risks) |
| S6 | TB3 | **I**: any user could list and read the whole evidence Volume | The read policy allows only the known layout by pattern with absolute canonical paths; no `list`, no `preview`; images are served by a database-keyed route | F8 | Medium to Low | Shipped |
| S7 | TB1 | **T** (CSRF): the raw upload accepted any content type | `Origin` and `Sec-Fetch-Site` checked on every non-GET (`403 CROSS_ORIGIN_FORBIDDEN`); uploads need the `X-BrickFill-Upload` header; `SECURITY_ALLOWED_ORIGINS` for a proxy alias | F9 | Low to Medium | Shipped |
| S8 | TB1 | **S**: identity is a forwarded header | The header must hold one `@` and at most 254 characters, no spaces or separators, and is lower-cased everywhere; a request without identity cannot write. Reachability only through the Apps proxy is assumed | F10 | Low to Medium | Partly: no warning for an unexpected `Host` |
| S9 | TB1 | **T** (XSS through a URL): links built from model or evidence output without a scheme check | `safeUrl` allows `https:` only and every external link uses it (a test scans the client); image sources are shown as host and path | F11 | Low | Shipped |
| S11 | TB1 | **I**: any user could run any named query; paging parameters reached SQL unchecked | Named-query allow-list per capability, validated paging, escaped `LIKE` | F12 | Low | Shipped |
| S12 | TB2 | **T**: stale-state check only for approve and reject | The stale check (`runId`, last event) applies to every status change, and a value edit that sends `expectedEventId` is checked too (`409 REVIEW_STALE`) | F13 | Low | Shipped |
| S14 | TB7 | **T**: no dependency scanning | Dependabot (npm, uv, Actions), `npm audit`, `pip-audit`, CodeQL, dependency review, gitleaks, Actions pinned to commit SHAs. See [SECURITY.md](../SECURITY.md) | F14 | Low to Medium | Shipped |
| T-02 | TB6 | **E**: the job principal has the Postgres role `databricks_superuser` in production | A least-privilege role (CREATE on `enrichment`, SELECT on `brickfill_app`, column-level UPDATE on `work_item`, INSERT on `publication`) was designed, but support for it in bundles was not verified | F15 | Medium | **Not in 1.0** |
| T-03 | TB4, TB6 | **D, T**: hostile image (decompression bomb, polyglot, malformed header aimed at a decoder, SVG with script, EXIF payload) | Decoding only in the job; 50 megapixels, 10 MB, JPEG, PNG and WebP by magic bytes, no SVG, AVIF or animation, one frame, `verify()` then reopen, all metadata dropped; Pillow is in the dependency scans and pinned in `uv.lock` | F16 | Medium | Shipped |
| T-04 | TB5 | **T**: prompt injection through image pixels or page text ("score 100") | The vision call has no tools and a closed output schema; the rubric tells the model to ignore text in images; the verdict reads only enums, booleans and numbers; a score never publishes anything, a person confirms the set | F17 | Medium | Shipped |
| T-05 | TB1 | **I, T**: a stored hostile image served inline | Database-keyed route, content type from the stored format, `nosniff`, `Content-Security-Policy: sandbox`, immutable cache by hash, no client-supplied path | F18 | Medium | Shipped |
| T-06 | TB4 | **I**: signed image URLs (CDN tokens) leak into logs or the UI | Logs carry a reference (host and path); the UI shows the host; the full URL stays in the job table and is returned only to people who can act on reviews | F19 | Low | Shipped |
| T-07 | TB2 | **T, D**: unversioned, unlocked DDL races at start-up; a changed baseline went unnoticed | Migration runner under an advisory lock, each file in a transaction, SHA-256 recorded; an edited applied file stops the start | F20 | Medium | Shipped |
| T-08 | TB1, TB6 | **T**: a reviewer approves images they cannot lawfully publish | A rights flag per image; flagged images never publish; `images_require_rights_cleared` makes *cleared* a condition. Software cannot decide rights; see open questions | F24 | Medium (legal) | Shipped as a flag; the policy is the retailer's |
| T-10 | TB3 | **E**: the app holds `CAN_MANAGE_RUN` on two jobs, so a bug in a route could start arbitrary runs | Only the dispatcher and the image upload route are handed a job runner, both behind capabilities and limits. No test asserts that no other code calls `runNow`; a code review has to keep it that way | F1 | Low | Partly: by construction, not enforced by a test |

## Fixes, in order

| Fix | Severity | What |
| --- | --- | --- |
| F1 | High | Roles, `requireCapability`, route-table test |
| F2 | High | Limits, budget, queue, partial unique index, job-side cap and budget exit |
| F3 | High | `net_guard`: pinned-address connect, redirect re-validation, applied to images, PDFs and screenshots |
| F4 | Medium | Fail-closed rules editing (a breaking change, see the CHANGELOG) |
| F5 | Medium | Security headers and CSP |
| F6 | Medium | Rate limiting |
| F7 | Medium | Append-only trigger, unified log and export, required reject reason. Hash chain: not built |
| F8 | Medium to Low | Evidence policy: no list or preview, layout pattern, canonical paths |
| F9 | Low to Medium | Origin and Fetch-Metadata check, upload header |
| F10 | Low to Medium | Identity header validation and lower-casing |
| F11 | Low | `safeUrl` and a usage test |
| F12 | Low | Named-query allow-list, validated paging, escaped `LIKE` |
| F13 | Low | Stale check on every status change |
| F14 | Low to Medium | Dependabot, audits, CodeQL, pinned Actions |
| F15 | Medium | Least-privilege job Postgres role: **not built** |
| F16 | Medium | Decoder limits and format allow-list |
| F17 | Medium | Tool-less vision call, closed schema, human gate |
| F18 | Medium | Database-keyed image route and headers |
| F19 | Low | URL log hygiene |
| F20 | Medium | Migration runner |
| F24 | Medium (legal) | Rights flag, retention note, open question |

## Residual risks accepted

- **Header trust (S8).** Identity comes from headers the Apps proxy sets. If the container were reachable without the proxy,
  anyone could claim any identity. The repository cannot verify reachability.
- **The audit owner.** The app's principal owns the audit tables and could drop the append-only trigger. The trigger stops
  bugs and SQL injection, not a malicious owner. A per-stream hash chain with a verify endpoint was designed as a stretch
  goal and is **not in 1.0**; export the log periodically if you need an independent copy.
- **A hostile vendor response.** Firecrawl or a CDN could return hostile HTML or bytes. The guards, the decoder limits and the
  human gate reduce the harm; they do not remove it.
- **Rights and copyright** cannot be decided by software. The flag records a person's judgement.
- **The job principal's Postgres role (T-02)** stays broad in production until the least-privilege role is built.
- **Rate limits are per process.** With several app instances each has its own buckets.

## Open questions for the retailer

- **Rights (Q2).** Must images be marked *cleared* before approval? The code supports both; the default is off.
- **Retention (Q3).** Evidence screenshots, downloaded PDFs and scraped photos are kept without limit. 1.0 has no deletion code
  and no retention setting. The right period depends on legal advice.
