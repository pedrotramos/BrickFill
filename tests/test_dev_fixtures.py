"""Offline tests of the fixture image generator (scripts/dev-fixtures/generate_images.py)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest
from PIL import Image

HERE = Path(__file__).resolve().parent.parent / "scripts" / "dev-fixtures"
SPEC = importlib.util.spec_from_file_location("generate_images", HERE / "generate_images.py")
assert SPEC and SPEC.loader
generate_images = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(generate_images)

CANDIDATES = {
    c["file"]: c
    for product in json.loads((HERE / "images.json").read_text())["products"]
    for c in product["candidates"]
}


@pytest.fixture(scope="module")
def out(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("fixture-images")
    generate_images.generate(path)
    return path


def test_writes_every_candidate_with_the_declared_size(out: Path) -> None:
    assert len(CANDIDATES) == 5
    for name, spec in CANDIDATES.items():
        with Image.open(out / name) as image:
            assert image.size == (spec["width"], spec["height"]), name
            assert image.format == "JPEG"


def test_the_small_one_is_below_800px_and_the_others_are_not(out: Path) -> None:
    sizes = {name: Image.open(out / name).size for name in CANDIDATES}
    assert min(sizes["small.jpg"]) < 800
    assert all(min(size) >= 800 for name, size in sizes.items() if name != "small.jpg")


def test_the_five_images_are_visibly_different(out: Path) -> None:
    thumbs = {name: Image.open(out / name).convert("L").resize((16, 16)).tobytes() for name in CANDIDATES}
    assert len(set(thumbs.values())) == 5


def test_clean_cover_has_a_white_border_and_the_outlier_does_not(out: Path) -> None:
    clean = Image.open(out / "clean-cover.jpg").convert("RGB")
    outlier = Image.open(out / "outlier.jpg").convert("RGB")
    assert min(clean.getpixel((5, 5))) >= 250
    assert min(outlier.getpixel((5, 5))) < 235


def test_is_deterministic(tmp_path: Path, out: Path) -> None:
    other = tmp_path / "again"
    generate_images.generate(other)
    for name in CANDIDATES:
        assert (other / name).read_bytes() == (out / name).read_bytes(), name


def test_returns_no_third_party_provenance(tmp_path: Path) -> None:
    manifest = generate_images.generate(tmp_path / "m")
    assert set(manifest) == set(CANDIDATES)
    assert all(entry["origin"] == "synthetic" for entry in manifest.values())
