"""Write app/brickfill/config/resolver-vectors.json: golden vectors of the settings resolver.

The app explains the rules of a category in TypeScript (``server/rules/explain.ts``) because it cannot call Python. The
job resolves with ``brickfill.settings.resolve``. This script runs that resolver over a matrix of products, templates,
scope overrides and global settings and records, for every override key, the value and the layer it came from. The
app's vitest suite and tests/test_resolver_vectors.py assert against the same file, and the pytest run fails while it
is stale. Run it after changing the resolver, a content profile or the override specs:

    uv run python scripts/export_resolver_vectors.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from brickfill.content.loader import OVERRIDE_SPECS, load_profile, profile_defaults
from brickfill.content.models import CategoryMatch
from brickfill.models import ProductSeed
from brickfill.settings import EffectiveSettings, JobDefaults, SettingsSnapshot, resolve

VECTORS_PATH = ROOT / "app" / "brickfill" / "config" / "resolver-vectors.json"

# department id, department, category id, category, subcategory id, subcategory
CATALOG = [
    ("D1", "Casa", "C1", "Lavanderia", "100", "Secadoras"),
    ("D1", "Casa", "C1", "Lavanderia", "101", "Lavadoras"),
    ("D1", "Casa", "C2", "Cozinha", "110", "Liquidificadores"),
    ("D1", "Casa", "C2", "Cozinha", "111", "Cafeteiras"),
    ("D1", "Casa", "C3", "Móveis", "120", "Cadeiras"),
    ("D1", "Casa", "C3", "Móveis", "121", "Mesas"),
    ("D2", "Eletrônicos", "C4", "Áudio", "200", "Fones de Ouvido"),
    ("D2", "Eletrônicos", "C4", "Áudio", "201", "Caixas de Som"),
    ("D2", "Eletrônicos", "C5", "Computadores", "210", "Notebooks"),
    ("D2", "Eletrônicos", "C5", "Computadores", "211", "Monitores"),
    ("D3", "Beleza", "C6", "Cabelo", "300", "Secadores de Cabelo"),
    ("D3", "Beleza", "C6", "Cabelo", "301", "Chapinhas"),
]

APP = {
    "content_language": "pt-BR",
    "catalog_language": None,
    "content_profile": "default",
    "market": "BR",
    "overrides": {"title_max_length": 120, "faq_enabled": False},
    "version": 3,
}


def _match(**fields: list[str]) -> dict[str, list[str]]:
    return CategoryMatch(**fields).model_dump()


def _template(identifier: str, revision: int, match: dict[str, list[str]], overrides: dict[str, Any]) -> dict[str, Any]:
    return {"id": identifier, "name": identifier.title(), "revision": revision, "match": match, "overrides": overrides}


TEMPLATES = [
    _template(
        "dryer",
        2,
        _match(subcategory_ids=["100", "300"]),
        {"title_order": ["product_type", "brand", "model", "power"], "required_fact_labels": ["Potência", "Voltagem"]},
    ),
    _template(
        "notebook",
        1,
        _match(subcategory_names=["NOTEBOOKS"]),
        {"title_order": ["brand", "model", "key_feature"], "title_max_length": 140},
    ),
    _template("audio", 4, _match(category_ids=["C4"]), {"title_order": ["brand", "product_type", "color"]}),
    _template("home", 1, _match(department_names=["casa"]), {"fact_sheet_must_include": ["brand", "color"]}),
    _template("coffee", 3, _match(synonyms=["cafeteiras"]), {"faq_enabled": True, "units": "imperial"}),
]
# Two templates at the same level for "Liquidificadores": the smallest id wins.
TIE = [
    _template("b-blender", 1, _match(subcategory_ids=["110"]), {"title_order": ["brand"]}),
    _template("a-blender", 5, _match(subcategory_ids=["110"]), {"title_order": ["model"]}),
]


def _scope(scope: str, scope_id: str, overrides: dict[str, Any], version: int) -> dict[str, Any]:
    return {
        "scope": scope,
        "scope_id": scope_id,
        "content_language": None,
        "content_profile": None,
        "overrides": overrides,
        "version": version,
    }


SCOPES = [
    _scope("department", "D2", {"title_max_length": 100}, 1),
    _scope("category", "C5", {"title_max_length": 90, "image_min_width": 1200}, 2),
    # a legacy key set by both a template and a scope: the scope wins and the template value is shadowed
    _scope("subcategory", "210", {"title_max_length": 80, "title_order": ["model", "brand"]}, 7),
    _scope("subcategory", "100", {"units": "imperial"}, 1),
    _scope("category", "C1", {"image_min_width": 1500}, 4),
]

SCENARIOS: list[tuple[str, dict[str, Any]]] = [
    ("job-parameters-only", {"app": None, "scopes": [], "templates": [], "instructions_version": None}),
    ("global-only", {"app": APP, "scopes": [], "templates": [], "instructions_version": None}),
    ("global-and-templates", {"app": APP, "scopes": [], "templates": TEMPLATES, "instructions_version": 2}),
    ("full-stack", {"app": APP, "scopes": SCOPES, "templates": TEMPLATES, "instructions_version": 2}),
    ("template-tie", {"app": APP, "scopes": [], "templates": TIE + TEMPLATES[:1], "instructions_version": None}),
]

JOB_DEFAULTS = {"content_language": "pt-BR", "catalog_language": "", "content_profile": "default", "market": "br"}


def snapshot_from(data: dict[str, Any]) -> SettingsSnapshot:
    instructions = data.get("instructions_version")
    return SettingsSnapshot(
        app=data["app"],
        scopes={
            (item["scope"], item["scope_id"]): {key: item[key] for key in item if key not in ("scope", "scope_id")}
            for item in data["scopes"]
        },
        source="lakebase" if data["app"] else "job_parameters",
        read_at="2026-01-01T00:00:00+00:00",
        templates=[dict(item) for item in data["templates"]],
        instructions={"version": instructions, "body": "-", "sha256": "-"} if instructions else None,
    )


_LAYERS = {
    "app": "GLOBAL",
    "template": "TEMPLATE",
    "department": "DEPARTMENT",
    "category": "CATEGORY",
    "subcategory": "SUBCATEGORY",
}


def expectation(settings: EffectiveSettings, seed: dict[str, Any]) -> dict[str, Any]:
    """The resolver's answer in the vocabulary of the app's ``explain``: layer and record of every override key."""
    base = profile_defaults(load_profile(settings.content_profile))
    effective: dict[str, Any] = {}
    for key in OVERRIDE_SPECS:
        origin = settings.provenance.get(f"overrides.{key}")
        if origin is None:
            effective[key] = {"value": base[key], "layer": "BASE", "record_id": settings.content_profile}
            continue
        kind, _, record = origin.partition(":")
        record_id = record.split("@r")[0] if kind == "template" else record or "app_settings"
        effective[key] = {"value": settings.overrides[key], "layer": _LAYERS[kind], "record_id": record_id}
    return {
        "content_profile": settings.content_profile,
        "content_language": settings.content_language,
        "catalog_language": settings.catalog_language,
        "market": settings.market,
        "template": settings.template,
        "effective": effective,
    }


def vectors() -> list[dict[str, Any]]:
    result = []
    for scenario, snapshot in SCENARIOS:
        for department_id, department, category_id, category, subcategory_id, subcategory in CATALOG:
            seed = {
                "source_title": f"{subcategory} sample",
                "ean": f"789{subcategory_id:0>10}",
                "category": category,
                "subcategory": subcategory,
                "department_id": department_id,
                "department": department,
                "category_id": category_id,
                "subcategory_id": subcategory_id,
            }
            settings = resolve(snapshot_from(snapshot), JobDefaults(**JOB_DEFAULTS), ProductSeed(**seed))
            result.append(
                {
                    "name": f"{scenario} / {department} > {category} > {subcategory}",
                    "snapshot": snapshot,
                    "defaults": JOB_DEFAULTS,
                    "seed": seed,
                    "expected": expectation(settings, seed),
                }
            )
    return result


def render() -> str:
    document = {
        "comment": "Generated by scripts/export_resolver_vectors.py from brickfill.settings.resolve. Do not edit.",
        "vectors": vectors(),
    }
    return json.dumps(document, ensure_ascii=False, indent=2) + "\n"


def main() -> None:
    VECTORS_PATH.write_text(render(), encoding="utf-8")
    print(f"Wrote {VECTORS_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
