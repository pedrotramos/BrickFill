"""``batch_enabled``: the workspace switch of guarded batch approval (design 4.8), off by default.

It is a plain boolean override, so it travels through the same layers as every other setting (Settings screen, category
scopes, job parameters) and appears in the content manifest and the resolver's golden vectors.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from brickfill.content.loader import (
    OVERRIDE_SPECS,
    apply_overrides,
    load_profile,
    profile_defaults,
    validate_overrides,
)

ROOT = Path(__file__).resolve().parents[1]


def test_batch_enabled_is_a_boolean_override_that_defaults_to_off():
    assert OVERRIDE_SPECS["batch_enabled"] == {"type": "boolean"}
    assert profile_defaults(load_profile())["batch_enabled"] is False


def test_batch_enabled_accepts_only_a_boolean():
    assert validate_overrides({"batch_enabled": True}) == {"batch_enabled": True}
    for bad in ("yes", 1, None, "true"):
        with pytest.raises(ValueError):
            validate_overrides({"batch_enabled": bad})


def test_batch_enabled_reaches_the_profile_and_does_not_touch_the_content_rules():
    on = apply_overrides(load_profile(), {"batch_enabled": True})
    assert on.batch.enabled is True
    assert load_profile().batch.enabled is False
    assert on.title == load_profile().title


def test_the_manifest_and_the_golden_vectors_know_it():
    manifest = json.loads((ROOT / "app/brickfill/config/content-manifest.json").read_text(encoding="utf-8"))
    assert manifest["overrides"]["batch_enabled"] == {"type": "boolean"}
    assert manifest["profile_defaults"]["default"]["batch_enabled"] is False
    vectors = json.loads((ROOT / "app/brickfill/config/resolver-vectors.json").read_text(encoding="utf-8"))["vectors"]
    assert all(vector["expected"]["effective"]["batch_enabled"]["value"] is False for vector in vectors)
