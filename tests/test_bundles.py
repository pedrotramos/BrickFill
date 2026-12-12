"""Offline checks of the two bundles: what ``databricks bundle validate`` would catch without a workspace login.

The schema test needs the Databricks CLI (``databricks bundle schema``) and is skipped without it; CI installs it.
"""

from __future__ import annotations

import fnmatch
import json
import re
import shutil
import subprocess
from functools import cache
from pathlib import Path
from typing import Any

import pytest
import regex
import yaml
from jsonschema import validators
from jsonschema.exceptions import ValidationError

ROOT = Path(__file__).resolve().parents[1]
BUNDLES = [ROOT, ROOT / "app" / "brickfill"]
VARIABLE = re.compile(r"\$\{var\.([A-Za-z0-9_]+)")


def _files(bundle: Path) -> list[Path]:
    root = yaml.safe_load((bundle / "databricks.yml").read_text())
    included = [path for pattern in root.get("include", []) for path in sorted(bundle.glob(pattern))]
    return [bundle / "databricks.yml", *included]


def _documents(bundle: Path) -> list[tuple[Path, dict[str, Any]]]:
    return [(path, yaml.safe_load(path.read_text())) for path in _files(bundle)]


def _without_empty(value: Any) -> Any:
    # A mapping whose entries are all commented-out templates (e.g. "variables:" in prod) parses as None.
    if isinstance(value, dict):
        return {key: _without_empty(item) for key, item in value.items() if item is not None}
    if isinstance(value, list):
        return [_without_empty(item) for item in value]
    return value


def _without_required(schema: Any) -> Any:
    # Target overrides are partial (merged into the top-level resources), so "required" does not apply to them.
    if isinstance(schema, dict):
        return {key: _without_required(item) for key, item in schema.items() if key != "required"}
    if isinstance(schema, list):
        return [_without_required(item) for item in schema]
    return schema


def _pattern(validator, pattern, instance, _schema):
    # The CLI schema uses Unicode classes (\p{L}) that the standard re module does not support.
    if validator.is_type(instance, "string") and not regex.search(pattern, instance):
        yield ValidationError(f"{instance!r} does not match {pattern!r}")


@cache
def _validator():
    output = subprocess.run(["databricks", "bundle", "schema"], check=True, capture_output=True, text=True).stdout
    schema = _without_required(json.loads(output))
    return validators.extend(validators.validator_for(schema), {"pattern": _pattern})(schema)


@pytest.mark.skipif(shutil.which("databricks") is None, reason="Databricks CLI not installed")
@pytest.mark.parametrize("bundle", BUNDLES, ids=["platform", "app"])
def test_bundle_files_match_the_cli_schema(bundle):
    problems = [
        f"{path.relative_to(ROOT)}: {'/'.join(map(str, error.absolute_path))}: {error.message[:200]}"
        for path, document in _documents(bundle)
        for error in _validator().iter_errors(_without_empty(document))
    ]
    assert not problems, "\n".join(problems)


@pytest.mark.parametrize("bundle", BUNDLES, ids=["platform", "app"])
def test_every_variable_reference_is_declared(bundle):
    declared = set(yaml.safe_load((bundle / "databricks.yml").read_text()).get("variables", {}))
    used = {name for path in _files(bundle) for name in VARIABLE.findall(path.read_text())}
    assert used - declared == set()


@pytest.mark.parametrize("bundle", BUNDLES, ids=["platform", "app"])
def test_every_referenced_path_exists(bundle):
    missing = []
    for path in _files(bundle):
        for key, value in re.findall(r"^\s*(notebook_path|source_code_path):\s*(\S+)", path.read_text(), re.MULTILINE):
            if not (path.parent / value).resolve().exists():
                missing.append(f"{path.relative_to(ROOT)}: {key} {value}")
    assert not missing


# Folders of the app bundle that are development tooling only: the app's source_code_path is the bundle root, so
# anything here not excluded from the bundle sync would be uploaded with the production app.
APP_DEV_ONLY = ("e2e",)


def _app_sync_excluded(relative: str) -> bool:
    root = yaml.safe_load((ROOT / "app" / "brickfill" / "databricks.yml").read_text())
    patterns = (root.get("sync") or {}).get("exclude") or []
    return any(fnmatch.fnmatchcase(relative, pattern) for pattern in patterns)


@pytest.mark.parametrize("folder", APP_DEV_ONLY)
def test_app_bundle_does_not_upload_dev_only_folders(folder):
    app = ROOT / "app" / "brickfill"
    tracked = subprocess.run(
        ["git", "ls-files", "--", folder], cwd=app, check=True, capture_output=True, text=True
    ).stdout.split()
    # local outputs that git ignores, listed too in case the sync stops honouring .gitignore
    local = [
        f"{folder}/node_modules/x/index.js",
        f"{folder}/playwright-report/index.html",
        f"{folder}/test-results/a.png",
    ]
    assert tracked, f"no tracked file under app/brickfill/{folder}: update APP_DEV_ONLY"
    shipped = [path for path in [*tracked, *local] if not _app_sync_excluded(path)]
    assert not shipped, f"would be uploaded with the app: {shipped}"


APP_BUNDLE = ROOT / "app" / "brickfill" / "databricks.yml"


def _app_env() -> dict[str, str]:
    app = yaml.safe_load(APP_BUNDLE.read_text())["resources"]["apps"]
    (definition,) = app.values()
    return {entry["name"]: entry.get("value") for entry in definition["config"]["env"]}


def test_app_bundle_wires_the_team_bootstrap_variables():
    """Bootstrap reads APP_ADMINS and TIMEZONE_ID (server/app-config.ts): a bundle that does not set them cannot configure admins."""
    document = yaml.safe_load(APP_BUNDLE.read_text())
    assert document["variables"]["app_admins"]["default"] == "none"
    assert document["variables"]["timezone_id"]["default"] == "UTC"
    env = _app_env()
    assert env["APP_ADMINS"] == "${var.app_admins}"
    assert env["TIMEZONE_ID"] == "${var.timezone_id}"
    # the same pattern as the editors lists
    assert env["SETTINGS_EDITORS"] == "${var.settings_editors}"


def test_settings_editors_description_does_not_claim_everyone_can_edit():
    description = yaml.safe_load(APP_BUNDLE.read_text())["variables"]["settings_editors"]["description"]
    assert "every app user" not in description
    assert "app_admins" in description


def test_app_bundle_wires_the_enrichment_queue_variables_with_dispatch_on():
    """ENRICHMENT_DISPATCH / _CONCURRENCY / _STALE_AFTER_MINUTES are read by the dispatcher (server/enrichment-job.ts).

    Databricks Apps rejects an empty env value, so each has a non-empty default; the defaults keep dispatch ON.
    """
    document = yaml.safe_load(APP_BUNDLE.read_text())
    variables = document["variables"]
    assert variables["enrichment_dispatch"]["default"] == "on"
    assert variables["enrichment_concurrency"]["default"] == "2"
    assert variables["enrichment_stale_after_minutes"]["default"] == "45"
    for name in variables.values():
        assert name["default"] != ""
    env = _app_env()
    assert env["ENRICHMENT_DISPATCH"] == "${var.enrichment_dispatch}"
    assert env["ENRICHMENT_CONCURRENCY"] == "${var.enrichment_concurrency}"
    assert env["ENRICHMENT_STALE_AFTER_MINUTES"] == "${var.enrichment_stale_after_minutes}"
    description = variables["enrichment_dispatch"]["description"]
    assert "off" in description and "none" in description
