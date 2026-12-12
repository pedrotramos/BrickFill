from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest

from brickfill.contract import ATTRIBUTES, PRODUCTS, VIEWS, sql_string
from brickfill.contract_check import data_checks, gtin_valid_expression, schema_issues, should_fail
from brickfill.mock_data import gtin13, gtin14
from brickfill.quality import validate_gtin
from brickfill.source_views import load_adapter, render, view_statement, view_statements

ROOT = Path(__file__).resolve().parents[1]
ADAPTERS = ROOT / "adapters"


def _script(name: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_view_statement_documents_every_column():
    statement = view_statement(PRODUCTS, "SELECT 1 AS product_id", "`c`.`s`", "mock")
    for column in PRODUCTS.columns:
        assert f"{column.name} COMMENT '" in statement
        assert f"CAST(src.{column.name} AS {column.type}) AS {column.name}" in statement
    assert "'brickfill.contract_version' = '2'" in statement
    assert "'brickfill.adapter' = 'mock'" in statement
    assert statement.startswith("CREATE OR REPLACE VIEW `c`.`s`.`v_products` (")
    assert "[NOT NULL]" in statement


def test_sql_string_escaping():
    assert sql_string("retailer's \\ id") == "'retailer\\'s \\\\ id'"


def test_render_placeholders():
    body = render("SELECT * FROM {{source}}.items JOIN {{pim}}.x", "`c`.`s`", {"pim": "main.pim"})
    assert body == "SELECT * FROM `c`.`s`.items JOIN `main`.`pim`.x"
    with pytest.raises(ValueError, match="Unknown adapter placeholder"):
        render("SELECT * FROM {{other}}.t", "`c`.`s`")
    with pytest.raises(ValueError, match="identifier"):
        render("SELECT * FROM {{pim}}.t", "`c`.`s`", {"pim": "x; DROP TABLE y"})
    with pytest.raises(ValueError, match="single SELECT"):
        render("SELECT 1; SELECT 2", "`c`.`s`")
    assert render("SELECT ';' AS x -- a; b\n", "`c`.`s`") == "SELECT ';' AS x -- a; b"


def test_mock_adapter_renders_and_returns_every_column():
    statements = view_statements(ADAPTERS, "mock", "`dev`.`erp`", "`dev`.`brickfill`")
    assert len(statements) == 4  # the three required views and the optional synthetic signals
    for contract, body in zip(VIEWS, load_adapter(ADAPTERS, "mock").values()):
        selected = {
            match.lower() for match in re.findall(r"\bAS\s+([a-z_]+)\s*(?:,|$)", body, re.IGNORECASE | re.MULTILINE)
        }
        assert set(contract.column_names) <= selected, contract.key


def test_template_adapter_declares_every_column():
    for contract in VIEWS:
        text = (ADAPTERS / "_template" / f"{contract.key}.sql").read_text()
        for column in contract.column_names:
            assert f"AS {column}" in text
    with pytest.raises(ValueError):
        load_adapter(ADAPTERS, "_template")


def test_schema_issues():
    described = [(c.name.upper(), c.type.lower()) for c in ATTRIBUTES.columns if c.name != "unit"]
    described = [(name, "string" if name == "SORT_ORDER" else kind) for name, kind in described]
    issues = {(issue.code, issue.column) for issue in schema_issues(ATTRIBUTES, described)}
    assert issues == {("MISSING_COLUMN", "unit"), ("WRONG_TYPE", "sort_order")}
    assert (
        schema_issues(ATTRIBUTES, [(c.name, "integer" if c.type == "INT" else c.type) for c in ATTRIBUTES.columns])
        == []
    )


def _sql_gtin_twin(g: str) -> bool:
    """Python transcription of gtin_valid_expression, to check the SQL formula against validate_gtin."""
    if not re.fullmatch(r"[0-9]{8}|[0-9]{12,14}", g):
        return False
    total = sum(int(g[len(g) - i - 1]) * (3 if i % 2 == 1 else 1) for i in range(1, len(g)))
    return (10 - total % 10) % 10 == int(g[-1])


def test_gtin_sql_formula_matches_python():
    samples = [gtin13("789123456789"), gtin14(gtin13("200000000001")), "96385074", "036000291452", "7891234567890"]
    for value in samples:
        assert _sql_gtin_twin(value) == validate_gtin(value), value
    assert "aggregate(sequence(1, length(gtin) - 1)" in gtin_valid_expression("gtin")


def test_data_checks_and_failure_policy():
    codes = {(check.view, check.code) for check in data_checks("`c`.`s`")}
    assert ("v_products", "GTIN_INVALID") in codes and ("v_attribute_options", "OPTION_ORPHAN_ATTRIBUTE") in codes
    assert ("v_attributes", "ENUM_INVALID") in codes
    results = [{"severity": "WARNING", "failing_rows": 3}, {"severity": "ERROR", "failing_rows": 0}]
    assert not should_fail(results)
    assert should_fail(results, "warning")
    assert not should_fail([{"severity": "ERROR", "failing_rows": 1}], "never")


def test_data_check_samples_use_no_subquery_alias():
    # The sample keys are read outside the check's subquery, where its aliases (a., p., o.) don't resolve.
    for check in data_checks("`c`.`s`"):
        outer = check.sql.split(" FROM ", 1)[0]
        assert not re.search(r"\b\w+\.\w+", outer), (check.code, outer)


def test_adapters_readme_is_current():
    assert (ADAPTERS / "README.md").read_text() == _script("export_contract_doc").render()


# --- Contract v2: the optional views (design 4.9, BE-12) ----------------------------------------------------------


def _adapter(tmp_path: Path, *, signals: str | None = None, images: str | None = None) -> Path:
    """An adapters directory with a ``demo`` adapter: the three required files and the optional ones given."""
    directory = tmp_path / "demo"
    directory.mkdir()
    for contract in VIEWS:
        (directory / f"{contract.key}.sql").write_text(f"SELECT * FROM {{{{source}}}}.{contract.key}\n")
    if signals is not None:
        (directory / "product_signals.sql").write_text(signals)
    if images is not None:
        (directory / "product_images.sql").write_text(images)
    return tmp_path


def test_contract_version_two_and_the_optional_views():
    from brickfill import contract

    assert contract.CONTRACT_VERSION == "2"
    assert contract.OPTIONAL_VIEWS == ("v_product_signals", "v_product_images")
    assert [item.default_name for item in contract.OPTIONAL_CONTRACTS] == list(contract.OPTIONAL_VIEWS)
    # the three required views stay exactly three: an old adapter must keep working
    assert [item.default_name for item in contract.VIEWS] == ["v_products", "v_attributes", "v_attribute_options"]
    assert all(f"contract v{contract.CONTRACT_VERSION}" in item.comment for item in contract.ALL_VIEWS)


def test_signals_and_images_columns_follow_the_design():
    from brickfill import contract

    signals = {c.name: (c.type, c.nullable) for c in contract.PRODUCT_SIGNALS.columns}
    assert signals == {
        "product_id": ("STRING", False),
        "visits_30d": ("BIGINT", True),
        "units_30d": ("BIGINT", True),
        "revenue_30d": ("DECIMAL(18,2)", True),
        "margin_30d": ("DECIMAL(18,2)", True),
        "signal_date": ("DATE", True),
    }
    assert contract.PRODUCT_SIGNALS.primary_key == ("product_id",)
    images = {c.name: (c.type, c.nullable) for c in contract.PRODUCT_IMAGES.columns}
    assert images == {
        "product_id": ("STRING", False),
        "position": ("INT", False),
        "image_url": ("STRING", False),
        "width": ("INT", True),
        "height": ("INT", True),
    }
    assert contract.PRODUCT_IMAGES.primary_key == ("product_id", "position")


def test_an_adapter_without_the_optional_views_still_loads(tmp_path):
    root = _adapter(tmp_path)
    assert set(load_adapter(root, "demo")) == {"products", "attributes", "attribute_options"}
    statements = view_statements(root, "demo", "`s`.`e`", "`s`.`t`")
    assert len(statements) == 3
    assert not any("v_product_signals" in statement or "v_product_images" in statement for statement in statements)


def test_an_adapter_with_the_optional_views_creates_them_documented(tmp_path):
    root = _adapter(tmp_path, signals="SELECT 1 AS product_id", images="SELECT 1 AS product_id")
    statements = view_statements(root, "demo", "`s`.`e`", "`s`.`t`")
    assert len(statements) == 5
    signals = next(s for s in statements if "`v_product_signals`" in s)
    assert "CAST(src.margin_30d AS DECIMAL(18,2)) AS margin_30d" in signals
    assert "'brickfill.contract_version' = '2'" in signals
    assert "[NOT NULL]" in signals
    images = next(s for s in statements if "`v_product_images`" in s)
    assert "CAST(src.position AS INT) AS position" in images


def test_one_optional_view_alone_is_fine(tmp_path):
    root = _adapter(tmp_path, signals="SELECT 1 AS product_id")
    assert len(view_statements(root, "demo", "`s`.`e`", "`s`.`t`")) == 4


def test_an_empty_optional_file_is_rejected_not_skipped(tmp_path):
    root = _adapter(tmp_path, signals="   \n")
    with pytest.raises(ValueError, match="product_signals.sql"):
        view_statements(root, "demo", "`s`.`e`", "`s`.`t`")


def test_optional_views_an_adapter_does_not_define_are_dropped(tmp_path):
    from brickfill.source_views import stale_optional_view_statements

    none = stale_optional_view_statements(_adapter(tmp_path), "demo", "`s`.`t`")
    assert none == [
        "DROP VIEW IF EXISTS `s`.`t`.`v_product_signals`",
        "DROP VIEW IF EXISTS `s`.`t`.`v_product_images`",
    ]
    other = tmp_path / "other"
    other.mkdir()
    both = _adapter(other, signals="SELECT 1 AS product_id", images="SELECT 1 AS product_id")
    assert stale_optional_view_statements(both, "demo", "`s`.`t`") == []


def test_mock_adapter_returns_signals_and_images_columns():
    from brickfill.contract import PRODUCT_SIGNALS

    bodies = load_adapter(ADAPTERS, "mock")
    assert "product_signals" in bodies
    selected = {
        match.lower()
        for match in re.findall(
            r"\bAS\s+([a-z_0-9]+)\s*(?:,|$)", bodies["product_signals"], re.IGNORECASE | re.MULTILINE
        )
    }
    assert set(PRODUCT_SIGNALS.column_names) <= selected
    assert len(view_statements(ADAPTERS, "mock", "`dev`.`erp`", "`dev`.`brickfill`")) >= 4


def test_template_adapter_declares_the_optional_columns_as_null_casts():
    from brickfill import contract

    for item in contract.OPTIONAL_CONTRACTS:
        text = (ADAPTERS / "_template" / f"{item.key}.sql").read_text()
        for column in item.columns:
            pattern = rf"CAST\(NULL AS {re.escape(column.type)}\)\s+AS {column.name}\b"
            assert re.search(pattern, text), (item.key, column.name)


def test_schema_issues_of_the_optional_views():
    from brickfill import contract

    described = [(c.name, c.type.lower()) for c in contract.PRODUCT_SIGNALS.columns]
    assert schema_issues(contract.PRODUCT_SIGNALS, described) == []
    broken = [(n, "double" if n == "margin_30d" else k) for n, k in described if n != "visits_30d"]
    issues = {(i.code, i.column) for i in schema_issues(contract.PRODUCT_SIGNALS, broken)}
    assert issues == {("MISSING_COLUMN", "visits_30d"), ("WRONG_TYPE", "margin_30d")}


def test_data_checks_skip_the_optional_views_unless_present():
    assert not {c.view for c in data_checks("`c`.`s`")} & {"v_product_signals", "v_product_images"}
    present = data_checks("`c`.`s`", optional_views=("v_product_signals",))
    assert {c.view for c in present} & {"v_product_signals"}
    assert "v_product_images" not in {c.view for c in present}


def test_optional_view_data_checks_cover_keys_nulls_and_values():
    checks = data_checks("`c`.`s`", optional_views=("v_product_signals", "v_product_images"))
    by = {(c.view, c.code): c for c in checks}
    assert ("v_product_signals", "PK_DUPLICATE") in by and ("v_product_images", "PK_DUPLICATE") in by
    assert ("v_product_signals", "NULL_IN_NOT_NULL") in by  # product_id
    assert sum(1 for c in checks if c.view == "v_product_images" and c.code == "NULL_IN_NOT_NULL") == 3
    assert ("v_product_signals", "SIGNAL_PRODUCT_UNKNOWN") in by
    assert ("v_product_images", "IMAGE_PRODUCT_UNKNOWN") in by
    assert ("v_product_signals", "SIGNAL_NEGATIVE") in by
    assert ("v_product_images", "IMAGE_POSITION_INVALID") in by
    assert ("v_product_images", "IMAGE_URL_NOT_HTTPS") in by
    assert by[("v_product_signals", "PK_DUPLICATE")].severity == "ERROR"
    assert by[("v_product_signals", "SIGNAL_PRODUCT_UNKNOWN")].severity == "WARNING"
    assert "`c`.`s`.`v_product_signals`" in by[("v_product_signals", "PK_DUPLICATE")].sql
    for check in checks:
        outer = check.sql.split(" FROM ", 1)[0]
        assert not re.search(r"\b\w+\.\w+", outer), (check.code, outer)


def test_optional_view_failures_follow_the_same_policy():
    # an optional view with an ERROR fails the job like a required one; a WARNING only with contract_fail_on=warning
    assert should_fail([{"view": "v_product_signals", "severity": "ERROR", "failing_rows": 2}])
    assert not should_fail([{"view": "v_product_signals", "severity": "WARNING", "failing_rows": 2}])


def test_the_readme_documents_the_optional_views():
    text = (ADAPTERS / "README.md").read_text()
    assert "contract (v2)" in text
    for name in ("v_product_signals", "v_product_images", "margin_30d", "image_url"):
        assert name in text
    assert "optional" in text.lower()
