# Schema migrations

The app owns the `brickfill_app` Postgres schema (`LAKEBASE_APP_SCHEMA`). Its tables are created and changed by the
numbered files in this directory, applied by `server/db/migrate.ts` at start-up, before any route is registered.

## Writing one

- Name: `NNN_short_name.sql` (three digits, then lowercase letters, digits, underscores). Files run in numeric order;
  two files may not share a number. Anything that is not `.sql` (this README) is ignored.
- Schemas: write `{{app}}`, `{{results}}` and `{{serving}}`, the same placeholders as `config/lakebase-queries/*.sql`.
  They become quoted identifiers. Any other `{{name}}` fails the start, so a typo never reaches the database.
- Each file runs in **one transaction**: it applies fully or not at all. So no `CREATE INDEX CONCURRENTLY`, no
  `VACUUM`, no other statement Postgres refuses inside a transaction.
- **Expand only**: add tables, columns (nullable or with a default), indexes, views. Never drop or rename in the same
  release that stops using the old shape. There is no `down`: rolling back means deploying the previous version, which
  ignores what was added.
- Make it idempotent where it is cheap (`IF NOT EXISTS`), because existing databases already hold the tables of
  `000_baseline`.

## Immutability

The runner records each applied file and its SHA-256 (line endings normalized) in `{{app}}.schema_migration`. If an
applied file is edited, the app **refuses to start** and names the file. Fix a mistake with a new numbered migration,
not by editing an old one.

## Concurrency

The runner holds `pg_advisory_lock(hashtextextended('<app schema>.migrate', 0))` for the whole run. Two instances
starting together take turns; the second finds everything applied and does nothing.

## `000_baseline.sql`

The six `ddl()` blocks the route files used to run on every start (`catalog`, `settings`, `category-templates`,
`attribute-requirements`, `agent-instructions`, `enrichment`), copied verbatim with `{{app}}` for the former `${S}`.
Existing and fresh databases converge on it. The route files still run their own idempotent `ddl()` for now; they are
removed in a later clean-up, not in 1.0. `migrate.test.ts` fails if the baseline and those blocks drift apart.

## Local development

`NODE_ENV=development` alone has no database and skips migrations. With `BRICKFILL_FIXTURE=1` they run against the
local fixture Postgres, after the fixture seed.
