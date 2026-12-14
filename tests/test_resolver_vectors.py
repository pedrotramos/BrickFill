"""Golden vectors of the settings resolver (design 4.3).

``app/brickfill/config/resolver-vectors.json`` is written by ``scripts/export_resolver_vectors.py`` from
``brickfill.settings.resolve``; the app's vitest suite asserts that the TypeScript ``explain`` gives the same value and
the same origin for every override key. Here: the file is current (a stale one fails CI), replaying every vector
through the resolver reproduces it, and the job reads the Lakebase layers first (job parameters only as the fallback).
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

from brickfill.content.models import CategoryMatch
from brickfill.models import ProductSeed
from brickfill.settings import JobDefaults, SettingsSnapshot, read_settings, resolve

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / "app" / "brickfill" / "config" / "resolver-vectors.json"


def _exporter():
    spec = importlib.util.spec_from_file_location(
        "export_resolver_vectors", ROOT / "scripts/export_resolver_vectors.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _vectors() -> list[dict]:
    return json.loads(PATH.read_text(encoding="utf-8"))["vectors"]


def test_vectors_are_current():
    """Regenerate with ``uv run python scripts/export_resolver_vectors.py`` after touching the resolver or a profile."""
    assert PATH.read_text(encoding="utf-8") == _exporter().render()


def test_vectors_cover_ten_categories_and_every_layer():
    vectors = _vectors()
    assert len(vectors) >= 30
    assert len({vector["seed"]["subcategory_id"] for vector in vectors}) >= 10
    layers = {entry["layer"] for vector in vectors for entry in vector["expected"]["effective"].values()}
    assert layers == {"BASE", "GLOBAL", "TEMPLATE", "DEPARTMENT", "CATEGORY", "SUBCATEGORY"}


def test_replaying_every_vector_through_the_resolver_reproduces_it():
    exporter = _exporter()
    for vector in _vectors():
        snapshot = exporter.snapshot_from(vector["snapshot"])
        settings = resolve(snapshot, JobDefaults(**vector["defaults"]), ProductSeed(**vector["seed"]))
        assert exporter.expectation(settings, vector["seed"]) == vector["expected"], vector["name"]


APP = {
    "content_language": "en",
    "catalog_language": None,
    "content_profile": "default",
    "market": None,
    "overrides": {},
}
SEED = ProductSeed(source_title="x", ean="1", category="c", subcategory="s", subcategory_id="100")


def test_the_job_ignores_job_parameters_once_app_settings_has_a_row():
    settings = resolve(
        SettingsSnapshot(app=APP, source="lakebase"),
        JobDefaults(content_language="pt-BR", catalog_language="es", market="BR"),
        SEED,
    )
    assert (settings.content_language, settings.catalog_language, settings.market) == ("en", "en", "")
    assert settings.provenance["content_language"] == "app"


def test_job_parameters_are_the_fallback_only_without_an_app_settings_row():
    defaults = JobDefaults(content_language="pt-BR", catalog_language="es", market="br")
    for snapshot in (SettingsSnapshot(), SettingsSnapshot(app=None, source="lakebase")):
        settings = resolve(snapshot, defaults, SEED)
        assert (settings.content_language, settings.catalog_language, settings.market) == ("pt-BR", "es", "BR")
        assert settings.provenance["content_language"] == "job"


class _Result:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class _Empty:
    """The app's tables exist but the app saved nothing: app_settings has no row."""

    def execute(self, sql, params=None):
        if "information_schema" in sql:
            return _Result([(1,)])
        return _Result([])


def test_an_empty_app_settings_table_reads_as_no_row_so_the_job_parameters_apply():
    snapshot = read_settings(_Empty(), "brickfill_app")
    assert snapshot.source == "lakebase" and snapshot.app is None
    assert resolve(snapshot, JobDefaults(content_language="es"), SEED).content_language == "es"


def test_category_match_is_the_contract_of_the_vector_templates():
    for vector in _vectors():
        for template in vector["snapshot"]["templates"]:
            assert set(template["match"]) == set(CategoryMatch.model_fields)
