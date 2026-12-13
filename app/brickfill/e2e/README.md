# BrickFill end-to-end tests

Playwright and axe-core against the real app in offline fixture mode (no Databricks, no token, no Firecrawl).
Kept in its own package so the app's `package.json` and lock, which Databricks Apps installs, do not change.

```bash
docker compose -f ../../../docker-compose.dev.yml up -d   # Postgres on 127.0.0.1:54329 (any local Postgres works)
cd app/brickfill && npm ci && cd e2e
npm ci
npx playwright install chromium                           # from Playwright's download, not the npm mirror
npm test                                                  # starts `npm run dev` in fixture mode, re-seeded every run
```

- `E2E_REUSE_SERVER=1` uses a fixture-mode dev server that is already running (its data is whatever it holds).
- Database settings: `BRICKFILL_FIXTURE_PG_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_PASSWORD` (never a URL).
- `security/` holds the security regressions (QA-3: origin check, role matrix, rate limit, file routes, headers and CSP in a real browser, `javascript:` links). They run as the `security` project on a server of their own, because they burst the rate limiter on purpose; `npx playwright test --project=security` runs only them.
- `specs/` holds the specs, `support/` the helpers (`review.ts` flows, `a11y.ts` axe scan, `fixture.ts` which fixture
  product each spec uses; specs use disjoint products). Screenshots and the axe reports are attached to the HTML report
  (`app/brickfill/build/e2e/playwright-report/`, next to `test-results/`, ignored like every build output), which CI uploads as the `playwright-report` artifact.
- Lock file: after a local `npm install`, `grep -c npm-proxy package-lock.json` must be 0.
