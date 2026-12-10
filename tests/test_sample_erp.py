from __future__ import annotations

import json

from brickfill.mock_data import TABLES
from brickfill.quality import validate_gtin
from brickfill.sample_erp import DEPARTMENTS, SAMPLE_FILE, UNKNOWN_BRAND, curate, generate_sample, load_items

# What a catalog entry may carry. Descriptions, images and prices are copyrighted or volatile: never stored.
ALLOWED_FIELDS = {"gtin", "title", "brand", "mpn", "category_path", "source_url"}


def test_the_shipped_sample_has_at_least_a_thousand_real_skus():
    tables = generate_sample()
    assert len(tables["erp_item"][1]) >= 1000


def test_the_shipped_file_holds_facts_only():
    items = load_items()
    assert items and all(set(item) <= ALLOWED_FIELDS for item in items)
    assert all(item["source_url"].startswith("https://") for item in items)


def test_every_gtin_is_real_and_valid():
    items = generate_sample()["erp_item"][1]
    gtins = [row[1] for row in items]
    assert len(set(gtins)) == len(gtins)
    # a restricted-circulation prefix (2) never belongs to a real trade item: those are the synthetic catalog's
    assert all(validate_gtin(gtin) and not gtin.lstrip("0").startswith("2") for gtin in gtins)


def test_tables_have_the_shape_the_mock_adapter_reads():
    tables = generate_sample()
    assert set(tables) == set(TABLES)
    for name, (columns, rows) in tables.items():
        assert columns == TABLES[name]
        assert all(len(row) == len(columns) for row in rows)
    items = tables["erp_item"][1]
    subcategories = {row[0] for row in tables["erp_subcategory"][1]}
    assert {row[2] for row in items} <= subcategories
    assert {row[0] for row in tables["erp_item_text"][1]} == {row[0] for row in items}
    attributes = {row[0] for row in tables["erp_attribute"][1]}
    assert {row[0] for row in tables["erp_attribute_scope"][1]} <= attributes
    assert {row[0] for row in tables["erp_attribute_option"][1]} <= attributes
    assert {row[1] for row in tables["erp_attribute_scope"][1]} == subcategories
    assert {row[2] for row in tables["erp_attribute_scope"][1]} <= {"Y", "N"}


def test_brand_vocabulary_is_the_real_brands_of_the_catalog():
    tables = generate_sample()
    brand_attribute = next(row[0] for row in tables["erp_attribute"][1] if row[4] == "brand")
    options = {row[2] for row in tables["erp_attribute_option"][1] if row[0] == brand_attribute}
    brands = {row[3] for row in tables["erp_item"][1] if row[3]}
    assert brands <= options and UNKNOWN_BRAND not in options


def test_items_without_a_known_brand_keep_it_empty_for_the_agent_to_discover():
    tables = generate_sample()
    brands = [row[3] for row in tables["erp_item"][1]]
    assert any(brand is None for brand in brands) and UNKNOWN_BRAND not in brands


def test_only_the_departments_of_an_electronics_retailer_are_kept():
    tables = generate_sample()
    assert {row[1] for row in tables["erp_department"][1]} <= DEPARTMENTS


def test_curation_drops_duplicates_and_noise():
    base = {
        "brand": "Acme",
        "mpn": "",
        "source_url": "https://example.com/p",
        "category_path": ["Informática", "Notebook"],
    }
    items = [
        {**base, "gtin": "7891129194137", "title": "Notebook Acme X1 15.6 8GB"},
        {**base, "gtin": "7898357410015", "title": "notebook  acme x1 15.6 8gb"},  # same title: duplicate
        {**base, "gtin": "7891000100103", "title": "Fonte Compatível Acme X1"},  # third-party part
        {**base, "gtin": "7891000315507", "title": "Curto"},
        {
            **base,
            "gtin": "7891000053006",
            "title": "Cartucho Acme 61 Preto Original",
            "category_path": ["Informática", "Cartucho"],
        },
        {**base, "gtin": "7891000053013", "title": "Sofá Acme 3 Lugares Retrátil", "category_path": ["Móveis", "Sala"]},
    ]
    assert [item["gtin"] for item in curate(items)] == ["7891129194137"]


def test_the_sample_is_deterministic():
    assert generate_sample() == generate_sample()
    assert json.loads(SAMPLE_FILE.read_text(encoding="utf-8")) == load_items()
