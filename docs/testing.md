# Testing

BrickFill has three layers of tests. This page is about the browser layer; the other two are in
[CONTRIBUTING.md](../CONTRIBUTING.md).

| Layer | Where | Command |
|---|---|---|
| Python (pipeline, adapters) | `tests/` | `uv run pytest` |
| Review app: server and client units, Postgres-backed route tests | `app/brickfill` | `npm test` (also `npm run typecheck`, `npm run lint`) |
| **Browser (Playwright + axe)** | `app/brickfill/e2e` | `npm test` inside `app/brickfill/e2e` |

## Running the browser tests

They run the real app in offline fixture mode: a local Postgres, a synthetic catalog, three people chosen by the
`X-Dev-User` header, no Databricks workspace, token or Firecrawl key.

```bash
docker compose -f docker-compose.dev.yml up -d        # Postgres on 127.0.0.1:54329 (any local Postgres works)
cd app/brickfill && npm ci                            # the app the tests start
cd e2e && npm ci
npx playwright install chromium                       # Playwright's own download, not the npm mirror
npm test                                              # starts three dev servers, re-seeded every run
```

With another Postgres, set the discrete variables (never a URL): `BRICKFILL_FIXTURE_PG_HOST`, `_PORT`, `_DATABASE`,
`_USER`, `_PASSWORD`. If port 8000 is taken, set `E2E_PORT` (the next two ports are used as well).

| What | How |
|---|---|
| One spec | `npx playwright test specs/routes.spec.ts` |
| One test | `npx playwright test -g "reject needs one of five reasons"` |
| One project | `--project=chromium`, `--project=workstation` or `--project=enrichment` |
| Reuse servers already running | `E2E_REUSE_SERVER=1` (their data is whatever they hold: restart them to start clean) |
| Look at a failure | `npx playwright show-trace ../build/e2e/test-results/<test>/trace.zip` |
| The full report (CI also uploads it as `playwright-report`) | `CI=1 npm test`, then `npx playwright show-report ../build/e2e/playwright-report` |

### Why three servers

The server limits reads to 300 a minute per person (`X-Dev-User` in fixture mode). The specs that read the most
(`workstation*.spec.ts`, `enrichment.spec.ts`) each get a server, schemas and so a budget of their own; the rest share the
first. The projects run one after another with one worker, and specs use disjoint products (`e2e/support/fixture.ts`)
so none depends on another's writes. A new spec takes a product no one else uses, or only reads.

A full run takes about 7 minutes on a laptop and about 10 on the CI runner (the three servers start together, about 1.5 minutes of it).

## What is covered

| Path | Spec |
|---|---|
| Review with evidence, edit, approve | `smoke.spec.ts`, `workstation.spec.ts` |
| Edit a **CRITICAL** value: needs its source and excerpt, saved with both | `critical-paths.spec.ts` |
| Reject with a reason, undo | `workstation.spec.ts` |
| **409 in two tabs keeps the typed draft** (Cancel, reload, "Keep mine") | `critical-paths.spec.ts` |
| A refused approval and its dialog | `smoke.spec.ts` |
| Enrichment confirmation: what runs, the cost, skipped products, reopened reviews, the daily limit | `enrichment.spec.ts` |
| Images: reorder by keyboard, reject with a reason, confirm, the `A` key, 409 draft | `images.spec.ts` |
| Catalog URL reproduces a view | `catalog-url.spec.ts` |
| CSP: no violation, no console message, on **every route** | `csp.spec.ts` |
| axe, WCAG 2.2 AA, zero serious or critical, **every route** in light and dark, English and Brazilian Portuguese | `routes.spec.ts` |
| 44 px touch targets, every visible interactive element, **every route** | `routes.spec.ts` (and the phone blocks of `catalog`, `rules`, `team-audit`, `images`, `enrichment`, `workstation-polish`) |
| Confirmation dialogs and the evidence panel of an edited value (pane and bottom sheet) | `surfaces.spec.ts` |

The list of routes is `e2e/support/routes.ts`: every route the router declares (`client/src/App.tsx`), the old 0.4.x
addresses that redirect (`/catalog/:ean`, `/settings`, `/templates`, `/templates/:id`, `/attributes`, `/instructions`),
`/runs/:requestId` and the not-found page, each with a concrete address of the fixture. The CSP, axe and touch gates
walk it. `route-registry.spec.ts` reads the declared paths from the source and fails when one is missing from the list
(or the list has one the router no longer has), so a new route cannot be forgotten.
`support/touch.ts` is the touch audit, `support/a11y.ts` the axe scan (a failure prints the rule, the element and why).

### Visual checks are structural, not screenshots

`surfaces.spec.ts` asserts the structure and the computed style of the dialogs and the evidence sheet: role, the order of
the buttons, centred in the window, opaque, a dimmed page behind, inside the window on a phone, anchored to the bottom and
85% high as a sheet. It attaches the pictures to the report for a person to look at, but commits no `toHaveScreenshot`
baseline. A baseline is only useful if it is the one the CI renders (Linux, its fonts and antialiasing), and one made on
a developer's machine fails there. If a Linux baseline is wanted, generate it in the CI container (`npx playwright test
--update-snapshots` in the E2E workflow's image) and commit that one.

## Rules for specs

- **Conditions, not time.** No `waitForTimeout`, no `setTimeout`, no cool-down. Wait for a response, a URL, a test id, a
  count, `networkidle`; for what must *not* happen, move the page's own clock (`page.clock.install()` then
  `page.clock.runFor(ms)`) instead of waiting. `grep -rn "waitForTimeout\|setTimeout" e2e/specs e2e/support` must find
  nothing.
- A read that is answered "too many requests" is the limiter working: `waitForScreen` and `openRoute` wait for it to refill
  and ask again, bounded.
- Under the enforcing CSP no spec adds an inline script or style; a CSP message in the console fails `csp.spec.ts`.
- A spec passes three times in a row with the default config before it is merged.

## Known gaps and TODO

- **Guarded batch approval** (`/review/batch`, PR #67) is not on `main`: the route is a placeholder, and only that is
  covered (it opens, it has no axe or CSP violation, it is a 44 px target). When #67 merges, add to
  `critical-paths.spec.ts`: the batch lock (a reviewer cannot approve a batch whose guard fails), the sample mode, the
  defect product of the fixture (`Showcase.batch.defect`) stopping the batch, a refused batch (409) keeping the selection,
  and the audit rows it writes; then give `/review/batch` a populated state in `support/routes.ts`.
- **Catalog tab clicks push two history entries** (one press of Back does not restore the previous tab). Recorded as
  `test.fixme` in `catalog-url.spec.ts`; remove `fixme` when `CatalogPage.goTo` ignores a target that is already the
  address.
- **The edit form never reaches a 409.** The client's `POST /attribute-overrides` sends no `expectedEventId`, so two tabs
  editing one value both save and the second silently replaces the first. The 409 specs use the rejection, which does send
  it.
- **Rules > Attributes in dark mode** (`/rules?section=attributes`, reached by the old `/attributes` address): the placeholder
  of the category combobox has 4.32:1 contrast, under the 4.5:1 AA needs. Recorded as `KNOWN_AXE_DEFECTS` (a `test.fixme`
  for dark, both languages) in `routes.spec.ts`; delete the entry when it is fixed.
- `/runs/:requestId` is checked as `/runs/1` on the shared server (the page, its CSP, axe and targets); the runs of the
  enrichment server and their tracker are in `enrichment.spec.ts`.
