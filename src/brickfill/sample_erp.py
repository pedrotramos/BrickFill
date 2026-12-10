"""A fictional retailer's ERP tables filled with **real** consumer-electronics and appliance products.

``sample_catalog/electronics_br.json`` holds the factual identity of real products published in a public retail
catalog: GTIN, title, brand, manufacturer part number and category path, plus the page address as provenance. It holds
no description, image or price (see ``sample_catalog/README.md``). The product pages that explain the items are public
and the GTINs are real, so a demo enrichment finds actual manufacturer and retailer pages instead of nothing.

The output has exactly the shape of :func:`brickfill.mock_data.generate` (the same ERP tables), so the ``mock`` adapter
maps it unchanged. Attribute names and vocabularies are in Brazilian Portuguese, like the titles: run the demo with
``content_language: pt-BR``, ``catalog_language: pt-BR`` and ``market: BR``.

Everything is derived from the file, with no randomness, so two runs produce identical tables.
"""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from brickfill.mock_data import TABLES, Columns

SAMPLE_FILE = Path(__file__).parent / "sample_catalog" / "electronics_br.json"

# The catalog sample is cut to what an electronics retailer sells: other departments of the source are dropped.
DEPARTMENTS = frozenset(
    {
        "Eletrodomésticos",
        "Eletroportáteis",
        "TVs e Vídeo",
        "Informática",
        "Celulares, Smartphones e Smartwatches",
        "Áudio",
        "Ar Condicionado e Ventilação",
    }
)
# Consumables and third-party "compatible" parts are not products a catalog team would enrich as such.
EXCLUDED_SUBCATEGORIES = frozenset({"Cartucho", "Toner", "Tinta"})
UNKNOWN_BRAND = "Não Informado"
MIN_TITLE_LENGTH = 12


@dataclass(frozen=True)
class _Attribute:
    code: int
    name: str
    unit: str
    value_type: str
    role: str
    options: tuple[str, ...]  # empty: free text


def _numbers(values: list[float | int]) -> tuple[str, ...]:
    return tuple(f"{value:g}" for value in values)


def _attribute_specs(brands: list[str]) -> list[tuple[str, str, str, str, tuple[str, ...]]]:
    """(name, unit, value_type, role, options) of every attribute; those without options are free text."""
    return [
        ("Marca", "", "text", "brand", tuple(brands)),
        ("Modelo", "", "text", "model", ()),
        (
            "Cor",
            "",
            "text",
            "color",
            ("Preto", "Branco", "Cinza", "Prata", "Azul", "Vermelho", "Verde", "Rosa", "Dourado", "Inox", "Grafite"),
        ),
        ("Garantia", "", "text", "other", ("90 dias", "6 meses", "1 ano", "2 anos", "3 anos")),
        ("País de origem", "", "text", "other", ("Nacional", "Importado")),
        ("Tipo de produto", "", "text", "other", ()),
        ("Voltagem", "", "text", "other", ("110 V", "127 V", "220 V", "Bivolt", "Bateria")),
        ("Potência", "W", "number", "other", _numbers([20, 60, 100, 300, 500, 750, 900, 1000, 1200, 1500, 2000])),
        ("Capacidade", "L", "number", "other", _numbers([0.5, 1, 1.5, 2, 3, 5, 10, 20, 30, 50, 100, 300, 500])),
        ("Peso", "g", "number", "other", _numbers([50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000])),
        ("Tamanho da tela", "pol", "number", "other", _numbers([24, 32, 40, 43, 50, 55, 58, 65, 75, 85])),
        ("Armazenamento", "", "text", "other", ("64 GB", "128 GB", "256 GB", "512 GB", "1 TB")),
        (
            "Conectividade",
            "",
            "text",
            "other",
            ("Bluetooth", "Wi-Fi", "USB", "Wi-Fi e Bluetooth", "Com fio", "HDMI"),
        ),
        ("Material", "", "text", "other", ("Aço inox", "Alumínio", "Plástico", "Vidro", "Cerâmica")),
        ("Dimensões (AxLxP)", "", "text", "other", ()),
    ]


_COMMON = ("Marca", "Modelo", "Cor", "Garantia", "País de origem", "Tipo de produto")
_BY_DEPARTMENT: dict[str, tuple[str, ...]] = {
    "Eletrodomésticos": ("Voltagem", "Potência", "Capacidade", "Material", "Dimensões (AxLxP)", "Peso"),
    "Eletroportáteis": ("Voltagem", "Potência", "Capacidade", "Material", "Peso"),
    "TVs e Vídeo": ("Tamanho da tela", "Conectividade", "Voltagem", "Potência", "Dimensões (AxLxP)"),
    "Informática": ("Armazenamento", "Conectividade", "Voltagem", "Dimensões (AxLxP)"),
    "Celulares, Smartphones e Smartwatches": ("Armazenamento", "Conectividade", "Peso"),
    "Áudio": ("Conectividade", "Potência", "Voltagem"),
    "Ar Condicionado e Ventilação": ("Voltagem", "Potência", "Dimensões (AxLxP)"),
}
# Required for every product of a subcategory that has them; the others are required for about a third of them.
_ALWAYS_REQUIRED = ("Marca", "Modelo", "Cor", "Voltagem")


def load_items(path: Path = SAMPLE_FILE) -> list[dict[str, Any]]:
    return json.loads(path.read_text(encoding="utf-8"))


def _taxonomy(item: dict[str, Any]) -> tuple[str, str, str]:
    """(department, category, subcategory) from the source category path, which has one to four levels."""
    path = [part.strip() for part in item["category_path"] if part.strip()]
    if len(path) == 1:
        return path[0], path[0], path[0]
    if len(path) == 2:
        return path[0], path[1], path[1]
    return path[0], path[1], path[2]


def _fold(text: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().casefold())


def curate(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The items an electronics catalog keeps: its departments, a usable title, one row per GTIN and per title."""
    kept: list[dict[str, Any]] = []
    seen_gtins: set[str] = set()
    seen_titles: set[tuple[str, str]] = set()
    for item in sorted(items, key=lambda entry: entry["gtin"]):
        department, _category, subcategory = _taxonomy(item)
        title = " ".join(item["title"].split())
        key = (_fold(item["brand"]), _fold(title))
        if (
            department not in DEPARTMENTS
            or subcategory in EXCLUDED_SUBCATEGORIES
            or len(title) < MIN_TITLE_LENGTH
            or "compativel" in _fold(title)
            or item["gtin"] in seen_gtins
            or key in seen_titles
        ):
            continue
        seen_gtins.add(item["gtin"])
        seen_titles.add(key)
        kept.append({**item, "title": title})
    return kept


def generate_sample(items: list[dict[str, Any]] | None = None) -> dict[str, tuple[Columns, list[tuple]]]:
    """Return ``{table_name: (columns, rows)}`` for the ERP tables, like :func:`brickfill.mock_data.generate`."""
    catalog = curate(load_items() if items is None else items)
    if not catalog:
        raise ValueError("The sample catalog has no item left after curation")

    brands = sorted({item["brand"] for item in catalog if item["brand"] != UNKNOWN_BRAND}, key=_fold)
    attributes = {spec[0]: _Attribute(code, *spec) for code, spec in enumerate(_attribute_specs(brands), start=1)}

    departments: dict[str, int] = {}
    categories: dict[tuple[str, str], int] = {}
    subcategories: dict[tuple[str, str, str], int] = {}
    for item in catalog:
        department, category, subcategory = _taxonomy(item)
        departments.setdefault(department, 10 * (len(departments) + 1))
        categories.setdefault((department, category), 100 + len(categories) + 1)
        subcategories.setdefault((department, category, subcategory), 1000 + len(subcategories) + 1)

    scope_rows: list[tuple] = []
    for (department, _category, subcategory), code in subcategories.items():
        for name in dict.fromkeys(_COMMON + _BY_DEPARTMENT.get(department, ("Voltagem", "Peso"))):
            required = name in _ALWAYS_REQUIRED or (sum(map(ord, f"{name}|{subcategory}")) % 3 == 0)
            scope_rows.append((attributes[name].code, code, "Y" if required else "N"))

    option_rows: list[tuple] = []
    option_code = 1
    for attribute in attributes.values():
        for text in attribute.options:
            option_rows.append((attribute.code, option_code, text))
            option_code += 1

    items_rows: list[tuple] = []
    text_rows: list[tuple] = []
    for index, item in enumerate(catalog):
        department, category, subcategory = _taxonomy(item)
        item_code = 500_000 + index + 1
        brand = None if item["brand"] == UNKNOWN_BRAND else item["brand"]  # the agent discovers it, with evidence
        items_rows.append(
            (item_code, item["gtin"], subcategories[(department, category, subcategory)], brand, None, "ACTIVE")
        )
        text_rows.append((item_code, None, item["title"]))

    return {
        "erp_department": (TABLES["erp_department"], [(code, name) for name, code in departments.items()]),
        "erp_category": (
            TABLES["erp_category"],
            [(code, category, departments[department]) for (department, category), code in categories.items()],
        ),
        "erp_subcategory": (
            TABLES["erp_subcategory"],
            [
                (code, subcategory, categories[(department, category)])
                for (department, category, subcategory), code in subcategories.items()
            ],
        ),
        "erp_item": (TABLES["erp_item"], items_rows),
        "erp_item_text": (TABLES["erp_item_text"], text_rows),
        "erp_attribute": (
            TABLES["erp_attribute"],
            [(a.code, a.name, a.unit or None, a.value_type, a.role) for a in attributes.values()],
        ),
        "erp_attribute_scope": (TABLES["erp_attribute_scope"], scope_rows),
        "erp_attribute_option": (TABLES["erp_attribute_option"], option_rows),
    }
