"""IMG-5: the ``images.*`` rules group of design §4.11 (flat override keys ``images_*``) and how the images task reads them.

The group extends ``OVERRIDE_SPECS``, so the app's content manifest, ``explain`` and the golden resolver vectors carry it
with no further change; the images task reads the same keys through the same settings resolution (one ``ImageRules`` per
product), and nothing outside the group moves: with no override, ``ImageSettings`` is exactly what the pipeline used before.
"""

from __future__ import annotations

from typing import Any

import pytest
from fixtures.images import generated as gen
from network_denial import deny_network  # noqa: F401 - the autouse guard applies to this module
from test_images_pipeline import NOW, RUN, Fetcher, VisionStub, _candidates, _model

from brickfill.content.loader import (
    OVERRIDE_SPECS,
    apply_overrides,
    effective_rules,
    load_profile,
    profile_defaults,
    validate_overrides,
)
from brickfill.images.pipeline import ImagePipeline, ImageSettings, ProductInput
from brickfill.images.store import ImageArchive, MemoryImageStore, candidate_rows
from brickfill.images.vision import ProductFacts
from brickfill.models import ProductSeed
from brickfill.settings import JobDefaults, SettingsSnapshot, resolve

KEYS = [
    "images_enabled",
    "images_required",
    "images_min_images",
    "images_max_images",
    "images_recommended_min",
    "images_max_candidates",
    "images_reject_below",
    "images_min_side",
    "images_min_sharpness",
    "images_canvas",
    "images_aspect",
    "images_background",
    "images_fill_percent",
    "images_format",
    "images_allow_non_white",
    "images_allowed_roles",
    "images_min_consistency",
    "images_require_rights_cleared",
]


def test_the_group_is_in_override_specs_and_ordinary_settings_keys():
    assert [key for key in OVERRIDE_SPECS if key.startswith("images_")] == KEYS
    assert all("group" not in OVERRIDE_SPECS[key] for key in KEYS)  # edited on Rules, not on Category templates
    defaults = profile_defaults(load_profile())
    assert all(key in defaults for key in KEYS)


def test_the_legacy_keys_stay_as_they_were():
    for key in ("image_min_width", "image_min_height"):
        assert key in OVERRIDE_SPECS
    assert load_profile().images.min_width == 1000 and load_profile().images.check_white_background is True


def test_the_profile_defaults_are_the_neutral_ecommerce_values_of_the_design():
    defaults = profile_defaults(load_profile())
    assert {key: defaults[key] for key in KEYS} == {
        "images_enabled": True,
        "images_required": False,
        "images_min_images": 1,
        "images_max_images": 5,
        "images_recommended_min": 3,
        "images_max_candidates": 12,
        "images_reject_below": 600,
        "images_min_side": 1000,
        "images_min_sharpness": 20,
        "images_canvas": 2000,
        "images_aspect": "1:1",
        "images_background": "#FFFFFF",
        "images_fill_percent": 85,
        "images_format": "jpeg",
        "images_allow_non_white": False,
        "images_allowed_roles": ["FRONT", "BACK", "SIDE", "ANGLE", "DETAIL", "IN_USE"],
        "images_min_consistency": 80,
        "images_require_rights_cleared": False,
    }


def test_the_pipeline_defaults_are_the_profile_defaults():
    assert ImageSettings.from_rules(load_profile().images) == ImageSettings()


@pytest.mark.parametrize(
    "bad",
    [
        {"images_max_images": 0},
        {"images_max_images": 21},
        {"images_max_images": True},
        {"images_max_images": "5"},
        {"images_min_images": -1},
        {"images_reject_below": 50},
        {"images_canvas": 100},
        {"images_canvas": 100000},
        {"images_fill_percent": 20},
        {"images_fill_percent": 101},
        {"images_min_consistency": 101},
        {"images_format": "gif"},
        {"images_background": "red"},
        {"images_aspect": "16:9"},
        {"images_allow_non_white": "no"},
        {"images_require_rights_cleared": 1},
        {"images_allowed_roles": "FRONT"},
        {"images_allowed_roles": ["FRONT", "SELFIE"]},
        {"images_allowed_roles": []},
        {"images_unknown": 1},
    ],
)
def test_values_outside_the_spec_are_refused(bad):
    with pytest.raises(ValueError):
        validate_overrides(bad)


def test_overrides_reach_the_profile_and_the_settings_of_the_task():
    rules = effective_rules(
        overrides={
            "images_max_images": 3,
            "images_min_side": 1400,
            "images_reject_below": 900,
            "images_fill_percent": 90,
            "images_format": "webp",
            "images_allow_non_white": True,
            "images_allowed_roles": ["FRONT", "BACK"],
            "images_min_consistency": 70,
        }
    )
    assert rules.profile.images.max_images == 3
    settings = ImageSettings.from_rules(rules.profile.images)
    assert (settings.max_images, settings.min_side, settings.reject_below) == (3, 1400, 900)
    assert (settings.fill_ratio, settings.format, settings.allow_non_white) == (0.9, "webp", True)
    assert settings.allowed_roles == ("FRONT", "BACK") and settings.min_consistency == 70
    assert settings.select_rules().max_images == 3 and settings.normalize_settings().format == "webp"


def test_collect_images_and_the_timeout_are_job_parameters_not_rules():
    rules = effective_rules(overrides={"images_enabled": False})
    base = ImageSettings(enabled=True, timeout_seconds=12.0)
    # the rule is the default of the job parameter; the task's own flag is never turned off by a rule
    derived = ImageSettings.from_rules(rules.profile.images, enabled=base.enabled, timeout_seconds=base.timeout_seconds)
    assert derived.enabled is True and derived.timeout_seconds == 12.0
    assert rules.profile.images.enabled is False


def test_the_settings_resolution_layers_the_group_like_any_other_key():
    seed = ProductSeed(
        source_title="Drill", ean="7891234567895", category="Tools", subcategory="Drills",
        department_id="10", category_id="64", subcategory_id="564",
    )  # fmt: skip
    snapshot = SettingsSnapshot(
        app={"overrides": {"images_max_images": 4, "images_require_rights_cleared": True}, "version": 1},
        scopes={("category", "64"): {"overrides": {"images_max_images": 2}, "version": 3}},
        source="lakebase",
    )
    settings = resolve(snapshot, JobDefaults(), seed)
    assert (
        settings.overrides["images_max_images"] == 2
        and settings.provenance["overrides.images_max_images"] == "category:64"
    )
    assert settings.overrides["images_require_rights_cleared"] is True
    assert settings.provenance["overrides.images_require_rights_cleared"] == "app"


def test_the_group_does_not_change_what_the_old_keys_mean():
    changed = apply_overrides(load_profile(), {"image_min_width": 1200, "images_min_side": 1100})
    assert changed.images.min_width == 1200 and changed.images.min_side == 1100


# --- the task reads the rules of each product ---------------------------------------------------------------------

OTHER_EAN = "4006381333931"


def _facts() -> ProductFacts:
    return ProductFacts(title="Acme Bottle", brand="Acme", model="B-1", color="blue", category="Bottles")


def test_each_product_is_processed_with_its_own_rules(tmp_path):
    """A category that rejects below 900 px drops an 800 px photo without a model call; another product keeps it."""
    url = "https://cdn.example.com/img/low.jpg"
    body = gen.medium(800)
    store = MemoryImageStore()
    for ean in ("7891234567895", OTHER_EAN):
        store.add(candidate_rows(ean, RUN, _candidates([url]), now=NOW, page_meta={}))
    strict = effective_rules(overrides={"images_reject_below": 900})
    plain = effective_rules()
    pipeline = ImagePipeline(
        store, ImageArchive(str(tmp_path / "evidence")), ImageSettings(canvas=320), model=_model(VisionStub()),
        fetch=Fetcher({url: body}), now=lambda: NOW,
    )  # fmt: skip
    pipeline.run(RUN, [ProductInput("7891234567895", _facts(), strict), ProductInput(OTHER_EAN, _facts(), plain)])
    by_ean: dict[str, Any] = {r["ean"]: r for r in store.images if r["status"] != "CANDIDATE"}
    assert (
        by_ean["7891234567895"]["status"] == "AUTO_REJECTED"
        and by_ean["7891234567895"]["auto_reject_reason"] == "IMG_TOO_SMALL"
    )
    assert by_ean[OTHER_EAN]["status"] != "AUTO_REJECTED"
    sets = {row["ean"]: row for row in store.sets}
    assert '"reject_below": 900' in sets["7891234567895"]["rules_json"]
    assert '"reject_below": 600' in sets[OTHER_EAN]["rules_json"]


def test_a_product_without_rules_uses_the_task_settings(tmp_path):
    url = "https://cdn.example.com/img/low.jpg"
    store = MemoryImageStore()
    store.add(candidate_rows("7891234567895", RUN, _candidates([url]), now=NOW, page_meta={}))
    pipeline = ImagePipeline(
        store, ImageArchive(str(tmp_path / "evidence")), ImageSettings(canvas=320, reject_below=900),
        model=_model(VisionStub()), fetch=Fetcher({url: gen.medium(800)}), now=lambda: NOW,
    )  # fmt: skip
    pipeline.run(RUN, [ProductInput("7891234567895", _facts())])
    assert [r["auto_reject_reason"] for r in store.images if r["status"] == "AUTO_REJECTED"] == ["IMG_TOO_SMALL"]


def test_the_rules_of_one_product_never_leak_into_the_next(tmp_path):
    url = "https://cdn.example.com/img/low.jpg"
    store = MemoryImageStore()
    for ean in ("7891234567895", OTHER_EAN):
        store.add(candidate_rows(ean, RUN, _candidates([url]), now=NOW, page_meta={}))
    pipeline = ImagePipeline(
        store, ImageArchive(str(tmp_path / "evidence")), ImageSettings(canvas=320), model=_model(VisionStub()),
        fetch=Fetcher({url: gen.medium(800)}), now=lambda: NOW,
    )  # fmt: skip
    pipeline.run(
        RUN,
        [
            ProductInput("7891234567895", _facts(), effective_rules(overrides={"images_reject_below": 900})),
            ProductInput(OTHER_EAN, _facts()),
        ],
    )
    assert pipeline.settings.reject_below == 600  # restored after each product
