"""Copy the impact signals of the optional ``v_product_signals`` view to ``enrichment.product_signal`` (design 4.9).

One more loader of ``lakebase_load.LOADERS``. The app reads only Lakebase, so the signals travel with the results: the
table is **replaced at each load** (a full copy, never a merge), safe to repeat, and ``impact_pct`` is computed here, once
per load, not per request: the ``percent_rank`` of the chosen metric times 100 over the products that have it.

The metric is the first of ``margin``, ``revenue``, ``units``, ``visits`` the retailer informs. A preferred metric can be
passed as ``impact_metric`` on the load context (reading the ``impact.metric`` setting is post-1.0: nothing sets it yet). A product
with no value of the metric keeps a row without ``impact_pct`` (the catalog lists it after the ranked ones). An adapter
without the view empties the table: the app then hides the impact column.

``brickfill.lakebase_load`` imports this module, so nothing here may import it at module level (``context`` is duck typed:
``namespace``, ``schema`` (quoted), and optionally ``impact_metric``).
"""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Callable, Iterable, Sequence
from datetime import date
from decimal import Decimal
from typing import Any

# The metrics in preference order (the default is the first one with data) and the view column each one reads.
METRICS = ("margin", "revenue", "units", "visits")
_COLUMN = {"margin": "margin_30d", "revenue": "revenue_30d", "units": "units_30d", "visits": "visits_30d"}

SIGNAL_COLUMNS: dict[str, str] = {
    "product_id": "TEXT NOT NULL",
    "ean": "TEXT PRIMARY KEY",
    "impact_pct": "SMALLINT",
    "metric": "TEXT",
    "signal_date": "DATE",
}

SignalRow = dict[str, Any]
Reader = Callable[[str], "list[SignalRow] | None"]


def ddl_statements(schema: str) -> list[str]:
    """Idempotent DDL; ``schema`` is the quoted results schema (``lakebase_load.results_schema``)."""
    body = ", ".join(f"{name} {kind}" for name, kind in SIGNAL_COLUMNS.items())
    return [f"CREATE TABLE IF NOT EXISTS {schema}.product_signal ({body})"]


def _text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _number(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = Decimal(str(value))
    except ArithmeticError:
        return None
    return number if number.is_finite() else None


def _half_up(numerator: int, denominator: int) -> int:
    return (2 * numerator + denominator) // (2 * denominator)


def pick_metric(rows: Iterable[SignalRow], preferred: str | None = None) -> str | None:
    """The metric to rank by: ``preferred`` when it is valid and some row has it, else the first informed one, else None."""
    materialized = list(rows)

    def informed(metric: str) -> bool:
        return any(_number(row.get(_COLUMN[metric])) is not None for row in materialized)

    wanted = (preferred or "").strip().lower()
    if wanted in METRICS and informed(wanted):
        return wanted
    return next((metric for metric in METRICS if informed(metric)), None)


def impact_rows(
    rows: Iterable[SignalRow], metric: str | None
) -> list[tuple[str, str, int | None, str | None, date | None]]:
    """``(product_id, ean, impact_pct, metric, signal_date)`` per product, ready to insert.

    Rows without a product id or an ean are dropped; a product that appears twice keeps its newest signal. Ties share
    the rank, as ``percent_rank`` does, and one product alone ranks 0.
    """
    newest: dict[str, SignalRow] = {}
    for row in rows:
        ean, product_id = _text(row.get("ean")), _text(row.get("product_id"))
        if not ean or not product_id:
            continue
        old = newest.get(ean)
        if old is None or (row.get("signal_date") or date.min) >= (old.get("signal_date") or date.min):
            newest[ean] = row
    values = {ean: _number(row.get(_COLUMN[metric])) if metric else None for ean, row in newest.items()}
    ranked = sorted(value for value in values.values() if value is not None)
    result = []
    for ean, row in sorted(newest.items()):
        value = values[ean]
        pct = None
        if value is not None:
            pct = _half_up(bisect_left(ranked, value) * 100, len(ranked) - 1) if len(ranked) > 1 else 0
        result.append((_text(row.get("product_id")), ean, pct, metric, row.get("signal_date")))
    return result


def spark_reader(namespace: str) -> list[SignalRow] | None:
    """The signals of the optional view joined to the catalog (``gtin`` is the ean the app keys on); None when the
    adapter has no ``v_product_signals``."""
    from databricks.sdk.runtime import spark  # imported late: the logic above is tested without Spark

    if not spark.catalog.tableExists(f"{namespace}.`v_product_signals`"):
        return None
    query = (
        "SELECT s.product_id, p.gtin AS ean, s.visits_30d, s.units_30d, s.revenue_30d, s.margin_30d, s.signal_date "
        f"FROM {namespace}.`v_product_signals` s JOIN {namespace}.`v_products` p ON p.product_id = s.product_id"
    )
    return [row.asDict() for row in spark.sql(query).toLocalIterator()]


def _insert(connection: Any, schema: str, rows: Sequence[tuple]) -> None:
    from brickfill.lakebase_load import batches  # imported late: that module imports this one

    columns = list(SIGNAL_COLUMNS)
    statement = (
        f"INSERT INTO {schema}.product_signal ({', '.join(columns)}) VALUES ({', '.join(['%s'] * len(columns))})"
    )
    for batch in batches(rows):
        with connection.cursor() as cursor:
            cursor.executemany(statement, batch)


def load_signals(connection: Any, context: Any, *, reader: Reader | None = None) -> dict[str, int]:
    """Loader of ``lakebase_load.LOADERS``: replace ``product_signal`` with the current ranking, in one transaction."""
    schema = context.schema
    for statement in ddl_statements(schema):
        connection.execute(statement)
    connection.commit()
    source = (reader or spark_reader)(context.namespace)
    rows = [] if source is None else source
    metric = pick_metric(rows, getattr(context, "impact_metric", None))
    ranked = impact_rows(rows, metric)
    try:
        connection.execute(f"DELETE FROM {schema}.product_signal")
        _insert(connection, schema, ranked)
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    return {"product_signal": len(ranked)}
