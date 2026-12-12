"""The impact signals loader (design 4.9, BE-12): enrichment.product_signal, replaced at each load."""

from __future__ import annotations

import re
from datetime import date
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pg_support
import pytest

from brickfill import lakebase, lakebase_load, lakebase_load_signals
from brickfill.lakebase_load_signals import (
    METRICS,
    SIGNAL_COLUMNS,
    ddl_statements,
    impact_rows,
    load_signals,
    pick_metric,
)

QUERIES = Path(__file__).parents[1] / "app/brickfill/config/lakebase-queries"
DAY = date(2026, 11, 30)


def sig(ean, *, visits=None, units=None, revenue=None, margin=None, product_id=None, day=DAY):
    return {
        "product_id": product_id or f"p-{ean}",
        "ean": ean,
        "visits_30d": visits,
        "units_30d": units,
        "revenue_30d": revenue,
        "margin_30d": margin,
        "signal_date": day,
    }


def test_the_loader_is_registered_once():
    assert lakebase_load.LOADERS.count(lakebase_load_signals.load_signals) == 1
    assert METRICS == ("margin", "revenue", "units", "visits")


def test_the_table_has_the_columns_the_catalog_reads():
    """The app's stand-in (_pending_product_signal.sql) names exactly the columns the loader creates."""
    sql = (QUERIES / "_pending_product_signal.sql").read_text()
    stand_in = {name: kind for kind, name in re.findall(r"NULL::([a-z ]+?) AS (\w+)", sql)}
    created = {name: re.sub(r"\s+(PRIMARY KEY|NOT NULL).*", "", kind).lower() for name, kind in SIGNAL_COLUMNS.items()}
    assert stand_in == created
    assert "ean TEXT PRIMARY KEY" in ", ".join(f"{k} {v}" for k, v in SIGNAL_COLUMNS.items())
    assert any("CREATE TABLE IF NOT EXISTS" in s for s in ddl_statements('"enrichment"'))


def test_pick_metric_prefers_the_setting_then_the_first_informed_column():
    rows = [sig("1", units=5, visits=9), sig("2", units=7)]
    assert pick_metric(rows, "visits") == "visits"
    assert pick_metric(rows, None) == "units"  # margin, revenue and units order; margin and revenue are all NULL
    assert pick_metric([sig("1", margin=Decimal("1.50"), units=2)], "") == "margin"
    # a preferred metric nobody has, or one that is not a metric, falls back instead of failing the load
    assert pick_metric(rows, "revenue") == "units"
    assert pick_metric(rows, "'; DROP TABLE x") == "units"
    assert pick_metric([sig("1")], "margin") is None
    assert pick_metric([], "margin") is None


def test_impact_is_the_percent_rank_of_the_metric_times_100():
    rows = [sig(str(n), margin=Decimal(n)) for n in (10, 20, 30, 40, 50)]
    result = {r[1]: r for r in impact_rows(rows, "margin")}
    assert [result[e][2] for e in ("10", "20", "30", "40", "50")] == [0, 25, 50, 75, 100]
    assert all(r[3] == "margin" and r[4] == DAY for r in result.values())


def test_ties_share_the_rank_and_missing_values_have_no_impact():
    rows = [sig("a", units=1), sig("b", units=5), sig("c", units=5), sig("d", units=9), sig("e")]
    result = {r[1]: r[2] for r in impact_rows(rows, "units")}
    assert result == {"a": 0, "b": 33, "c": 33, "d": 100, "e": None}
    assert {r[1]: r[3] for r in impact_rows(rows, "units")}["e"] == "units"


def test_one_product_alone_and_empty_input():
    assert [r[2] for r in impact_rows([sig("a", units=3)], "units")] == [0]
    assert impact_rows([], "units") == []
    assert impact_rows([sig("a")], None) == [("p-a", "a", None, None, DAY)]


def test_hostile_rows_are_skipped_or_collapsed():
    rows = [
        sig("a", units=1),
        sig("a", units=100, day=date(2026, 12, 1)),  # the same product twice: the newest signal wins
        sig("", units=7),  # no ean
        sig("  ", units=7),
        {**sig("z", units=3), "product_id": ""},  # no product id
        {**sig("n", units=3), "ean": None},
        sig("b", units=2),
    ]
    result = {r[1]: r for r in impact_rows(rows, "units")}
    assert set(result) == {"a", "b"}
    assert result["a"][2] == 100 and result["a"][4] == date(2026, 12, 1)
    assert result["b"][2] == 0


def test_negative_and_huge_values_stay_in_range():
    rows = [
        sig("a", margin=Decimal("-5.00")),
        sig("b", margin=Decimal(0)),
        sig("c", margin=Decimal("9" * 16 + ".99")),
    ]
    pcts = {r[1]: r[2] for r in impact_rows(rows, "margin")}
    assert pcts == {"a": 0, "b": 50, "c": 100}
    assert all(0 <= p <= 100 for p in pcts.values())


class FakeConnection:
    def __init__(self, fail_on: str | None = None):
        self.executed: list[tuple[str, Any]] = []
        self.batches: list[list[tuple]] = []
        self.commits = 0
        self.rollbacks = 0
        self.fail_on = fail_on

    def execute(self, statement, params=None):
        self.executed.append((statement, params))
        if self.fail_on and self.fail_on in statement:
            raise RuntimeError("boom")

    def cursor(self):
        outer = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def executemany(self, statement, rows):
                outer.executed.append((statement, None))
                if outer.fail_on and outer.fail_on in statement:
                    raise RuntimeError("boom")
                outer.batches.append(list(rows))

        return Cursor()

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


CONTEXT = SimpleNamespace(namespace="`c`.`s`", schema='"enrichment"', run_id="", scope="all")


def test_loader_replaces_the_table_in_one_transaction():
    connection = FakeConnection()
    counts = load_signals(
        connection, CONTEXT, reader=lambda ns: [sig("1", margin=Decimal(1)), sig("2", margin=Decimal(2))]
    )
    assert counts == {"product_signal": 2}
    statements = [s for s, _ in connection.executed]
    delete = next(i for i, s in enumerate(statements) if s.startswith('DELETE FROM "enrichment".product_signal'))
    insert = next(i for i, s in enumerate(statements) if s.startswith('INSERT INTO "enrichment".product_signal'))
    assert delete < insert
    assert [r[1] for r in connection.batches[0]] == ["1", "2"]


def test_without_the_view_the_table_is_emptied_not_dropped():
    connection = FakeConnection()
    counts = load_signals(connection, CONTEXT, reader=lambda ns: None)
    assert counts == {"product_signal": 0}
    statements = [s for s, _ in connection.executed]
    assert any(s.startswith("CREATE TABLE IF NOT EXISTS") for s in statements)
    assert any(s.startswith('DELETE FROM "enrichment".product_signal') for s in statements)
    assert not any("DROP" in s.upper() for s in statements)
    assert connection.batches == []


def test_a_failure_rolls_back_and_raises():
    connection = FakeConnection(fail_on="INSERT INTO")
    with pytest.raises(RuntimeError, match="boom"):
        load_signals(connection, CONTEXT, reader=lambda ns: [sig("1", units=1)])
    assert connection.rollbacks == 1


def test_the_setting_reaches_the_loader_through_the_context():
    connection = FakeConnection()
    context = SimpleNamespace(**{**CONTEXT.__dict__, "impact_metric": "visits"})
    rows = [sig("1", visits=1, margin=Decimal(9)), sig("2", visits=5, margin=Decimal(1))]
    load_signals(connection, context, reader=lambda ns: rows)
    assert {r[1]: (r[2], r[3]) for r in connection.batches[0]} == {"1": (0, "visits"), "2": (100, "visits")}


def test_the_reader_reads_the_views_of_the_namespace(monkeypatch):
    seen = []

    def reader(namespace):
        seen.append(namespace)
        return []

    load_signals(FakeConnection(), CONTEXT, reader=reader)
    assert seen == ["`c`.`s`"]


# --- Postgres (a real database) ----------------------------------------------------------------------------------


def _catalog_order(connection, schemas) -> list[str]:
    """The eans of the catalog in ``sort=impact`` order: the app's own fragments, compiled for this database."""

    def body(name: str) -> str:
        return re.sub(r"^--.*\n", "", (QUERIES / name).read_text(encoding="utf-8"), flags=re.MULTILINE).strip()

    workflow = lakebase.workflow_fragment(
        schemas.app, schemas.results, schemas.serving, work_item=False, publication=False
    )
    products_base = body("_products_base.sql").replace("{{serving}}", f'"{schemas.serving}"')
    base = (
        body("_catalog_base.sql")
        .replace("{{workflow}}", workflow)
        .replace("{{products_base}}", products_base)
        .replace("{{results}}", f'"{schemas.results}"')
    )
    keys = body("_catalog_keys.sql").replace(":sort::text", "'impact'::text")
    query = f"SELECT k.ean FROM (SELECT b.*, {keys} FROM ({base}) b) k ORDER BY k.k1, k.k2, k.k3, k.k4"
    return [row[0] for row in connection.execute(query).fetchall()]


def _context(schemas, **extra):
    return SimpleNamespace(namespace="`c`.`s`", schema=f'"{schemas.results}"', run_id="", scope="all", **extra)


def test_the_catalog_orders_by_impact_once_signals_are_loaded():
    with pg_support.database() as (connection, schemas):
        eans = {
            name: pg_support.add_product(connection, schemas, enriched=("run-1", 1))
            for name in ("low", "mid", "high", "none", "tie_a", "tie_b")
        }
        for name, ean in eans.items():  # a known title makes the last tiebreak readable
            connection.execute(f'UPDATE "{schemas.serving}".products SET title = %s WHERE gtin = %s', (name, ean))
        rows = [
            sig(eans["low"], margin=Decimal("1.00")),
            sig(eans["mid"], margin=Decimal("50.00")),
            sig(eans["high"], margin=Decimal("99.00")),
            sig(eans["tie_a"], margin=Decimal("50.00")),
            sig(eans["tie_b"], margin=Decimal("50.00")),
            sig(eans["none"]),  # the view has the product, but no number to rank by
        ]
        counts = load_signals(connection, _context(schemas), reader=lambda ns: rows)
        assert counts == {"product_signal": 6}
        order = _catalog_order(connection, schemas)
        names = {ean: name for name, ean in eans.items()}
        assert [names[e] for e in order] == ["high", "mid", "tie_a", "tie_b", "low", "none"]
        stored = connection.execute(
            f'SELECT impact_pct, metric FROM "{schemas.results}".product_signal WHERE ean = %s', (eans["high"],)
        ).fetchone()
        assert stored == (100, "margin")


def test_the_next_load_replaces_the_signals_and_is_idempotent():
    with pg_support.database() as (connection, schemas):
        first = pg_support.add_product(connection, schemas, enriched=("run-1", 1))
        second = pg_support.add_product(connection, schemas, enriched=("run-1", 1))
        context = _context(schemas)
        load_signals(connection, context, reader=lambda ns: [sig(first, units=1), sig(second, units=9)])
        again = lambda ns: [sig(first, units=9), sig(second, units=1)]
        load_signals(connection, context, reader=again)
        load_signals(connection, context, reader=again)  # repeating changes nothing
        pcts = dict(connection.execute(f'SELECT ean, impact_pct FROM "{schemas.results}".product_signal').fetchall())
        assert pcts == {first: 100, second: 0}
        load_signals(connection, context, reader=lambda ns: None)  # the adapter dropped the view
        assert connection.execute(f'SELECT count(*) FROM "{schemas.results}".product_signal').fetchone() == (0,)
        assert _catalog_order(connection, schemas) is not None  # the catalog still compiles against the empty table
