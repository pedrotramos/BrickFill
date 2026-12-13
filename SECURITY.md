# Security policy

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through GitHub:
**Security → Report a vulnerability** on this repository (private vulnerability reporting).

Include what you found, how to reproduce it and the impact you expect. You should get an answer within 7 days. Fixes
are released as soon as they are ready, and the advisory credits you unless you prefer otherwise.

## Supported versions

Only the latest 1.x release receives security fixes. The [threat model](docs/threat-model.md) lists what is protected and what is accepted.

## Scope

In scope: the code in this repository (the enrichment library and notebooks, the review app, the bundles and
scripts). Out of scope: Databricks, Firecrawl and model providers themselves; report those to their vendors.

Areas that deserve special care:
- **Untrusted web content.** Pages, search results and tool output reach the model; they are wrapped as external
  content and the prompt forbids following instructions inside them (`src/brickfill/prompt.py`). Prompt-injection
  findings are in scope.
- **Secrets.** The Firecrawl key lives in a Unity Catalog secret and is only sent in the `Authorization` header;
  error messages are redacted (`src/brickfill/errors.py`).
- **Review app.** Every write is attributed to the Databricks identity forwarded by Databricks Apps and audited;
  manual evidence uploads are type- and size-checked (`app/brickfill/server`).

## Automated checks

| Check | Where | What it does |
| --- | --- | --- |
| gitleaks | `ci.yml` (`Security`, part of `ci-ok`) | Scans the full history for committed secrets. |
| Dependency review | `ci.yml` (`Security`, part of `ci-ok`) | Fails a pull request that adds a dependency with a high-severity advisory. |
| npm audit | `security.yml` | `npm audit --omit=dev --audit-level=high` on `app/brickfill` (production dependencies). |
| pip-audit | `security.yml` | Audits the production set pinned in `uv.lock` (`uv export` piped to `pip-audit`, run with `uvx`, so it is not a project dependency). |
| CodeQL | `security.yml` | Static analysis for JavaScript/TypeScript and Python; results appear under Security → Code scanning. |
| Dependabot | `.github/dependabot.yml` | Weekly update pull requests for npm (`/app/brickfill`), uv (`/`, `pyproject.toml` and `uv.lock`) and GitHub Actions. |
| Pinned actions | every workflow | Third-party actions are pinned to a full commit SHA with the version in a trailing comment; Dependabot bumps them. |

The audit and CodeQL jobs run on pull requests, on pushes to `main` and weekly (new advisories appear without a code
change). They are **not required checks yet**: `ci-ok` is unchanged. `needs` only works within a single workflow, so
`ci-ok` cannot wait for jobs in `security.yml` directly. After the scans have run clean on `main`, promote them in one
of two ways: mark the Security workflow's check contexts (`npm audit`, `pip-audit`, `CodeQL (javascript-typescript)`,
`CodeQL (python)`) as required in branch protection (`.github/rulesets/main.json`), or add a caller job in `ci.yml`
that runs `security.yml` as a reusable workflow (`workflow_call`) and add that job to `ci-ok`'s `needs`.

Lock files: npm resolves from `registry.npmjs.org`; `uv.lock` is regenerated with the `Relock` workflow.

## Known advisories

Nothing is ignored in `npm audit`. `pip-audit` ignores four advisories, with an expiry:

| Advisory | Package | Why it is ignored | Expires |
| --- | --- | --- | --- |
| PYSEC-2026-4403 (hash collisions in `orjson.loads`), PYSEC-2026-4404 (heap overflow in `orjson.dumps`), PYSEC-2026-4405 (use after free in `orjson.loads`), PYSEC-2026-4406 (heap overflow in `orjson.dumps`) | `orjson` 3.13.0 | Every release of `orjson` up to the latest (3.13.0) is affected and no fixed version exists. BrickFill never imports it: it arrives through `langsmith`, `langchain-core` and `langchain-openai`, which `databricks-sdk[openai]` installs and BrickFill does not use (the code only calls `serving_endpoints.get_open_ai_client()`). No file of `src/`, `notebooks/` or `scripts/` imports `langchain`, `langsmith` or `orjson`. | 2027-02-15 |

After that date the `pip-audit` job fails again until the ignore is renewed with a new reason or removed. The way out is a
fixed `orjson` (bump it with the `Relock` workflow) or replacing `databricks-sdk[openai]` with `databricks-sdk` plus
`openai`, which drops `langchain-openai`, `langsmith` and `orjson` from the production set.

