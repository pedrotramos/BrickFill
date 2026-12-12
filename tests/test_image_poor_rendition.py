"""IMG-5 ruling: every candidate that decoded safely gets its normalized rendition, rejected ones included.

A human must be able to restore an image the agent turned down, so a scored POOR image (watermark, wrong product, ...)
keeps ``verdict = POOR`` and ``status = AUTO_REJECTED``, is never proposed, and has the same ``normalized``, ``preview`` and
``thumb`` files as the others. An image that did not decode safely (broken, animated, over the pixel limit, SVG) or was
refused by the fetch has none. Files stay write-once and a second run writes nothing.
"""

from __future__ import annotations

from pathlib import Path

from fixtures.images import generated as gen
from network_denial import deny_network  # noqa: F401 - the autouse guard applies to this module
from test_images_pipeline import EAN, FACTS, RUN, URL, Fetcher, VisionStub, _by_url, _pipeline, _store

from brickfill.images.pipeline import ProductInput

BODIES = {
    URL.format("front"): gen.white_background(),
    URL.format("marked"): gen.watermarked(),
    URL.format("other"): gen.different_product(),
    URL.format("broken"): gen.truncated_jpeg(),
    URL.format("gif"): gen.animated_gif(),
    URL.format("bomb"): gen.pixel_bomb_png(),
    URL.format("svg"): gen.svg(),
}
NAMES = ["front", "marked", "other", "broken", "gif", "bomb", "svg", "gone"]  # "gone": HTTP 404


def _run(tmp_path):
    store = _store([URL.format(n) for n in NAMES])
    # model order = the candidates that reach it: front, marked, other
    stub = VisionStub(
        overrides={
            1: {"watermark": {"present": True, "confidence": 0.9}},
            2: {"identity": {"match": "NO", "color_matches": False, "reason": "another product"}},
        }
    )
    pipeline, archive = _pipeline(tmp_path, store, Fetcher(BODIES), stub)
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    return store, archive, pipeline


def test_a_poor_image_is_normalized_but_stays_rejected_and_unselected(tmp_path):
    store, archive, _ = _run(tmp_path)
    rows = _by_url(store)
    root = Path(archive.root)
    for name in ("marked", "other"):
        row = rows[URL.format(name)]
        assert row["verdict"] == "POOR" and row["status"] == "AUTO_REJECTED" and row["auto_reject_reason"]
        assert row["proposed_selected"] is False and row["proposed_position"] is None
        base = f"images/{EAN}/{row['image_id']}"
        assert row["normalized_path"] == f"{base}/normalized.jpg"
        assert row["preview_path"] == f"{base}/preview.jpg" and row["thumb_path"] == f"{base}/thumb.jpg"
        for path in (row["original_path"], row["normalized_path"], row["preview_path"], row["thumb_path"]):
            assert (root / path).stat().st_size > 0
        assert row["treatments"]
    assert rows[URL.format("front")]["proposed_selected"] is True


def test_what_did_not_decode_safely_has_no_normalized_file(tmp_path):
    store, _archive, _ = _run(tmp_path)
    rows = _by_url(store)
    for name in ("broken", "gif", "bomb", "svg", "gone"):
        row = rows[URL.format(name)]
        assert row["normalized_path"] is None and row["status"] in ("FAILED", "FETCH_FAILED"), name
        assert not row["proposed_selected"]


def test_the_rendition_of_a_poor_image_is_idempotent_and_write_once(tmp_path):
    store, archive, pipeline = _run(tmp_path)
    root = Path(archive.root)
    files = {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}
    rows = len(store.images)
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert len(store.images) == rows
    assert {p: p.read_bytes() for p in root.rglob("*") if p.is_file()} == files
