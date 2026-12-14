"""IMG-4: the images task, its persistence, the Lakebase load and the bundle (design §4.10, §4.11).

Offline by construction: the model is a stub client, downloads are stub outcomes (or the real ``net_guard`` pointed at
hostile addresses, which refuses before any socket), Delta is an in-memory store, the evidence Volume is a temp
directory. The Firecrawl collector and the MCP client are patched to raise for the whole module: a pipeline run that
passes proves the images task cannot spend Firecrawl credits. The Postgres-backed tests need ``BRICKFILL_TEST_PG=1``
plus the discrete ``BRICKFILL_TEST_PG_*`` variables (design Errata E1).
"""

from __future__ import annotations

import ast
import dataclasses
import hashlib
import json
import re
import sys
import types
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pg_support
import pytest
import yaml
from fixtures.images import generated as gen
from network_denial import deny_network  # noqa: F401 - the autouse guard applies to this module

from brickfill.images import candidates as cand_mod
from brickfill.images.fetch import FetchOutcome
from brickfill.images.models import Candidate
from brickfill.images.pipeline import ImagePipeline, ImageSettings, ProductInput, Upload
from brickfill.images.store import (
    PIPELINE_VERSION,
    ImageArchive,
    MemoryImageStore,
    candidate_rows,
    image_id_for,
    url_image_id,
)
from brickfill.images.vision import ProductFacts, VisionSettings, check_vision_model

ROOT = Path(__file__).resolve().parents[1]
EAN = "7891234567895"
RUN = "11111111-1111-4111-8111-111111111111"
NOW = datetime(2026, 12, 12, 9, 0, tzinfo=UTC)
FACTS = ProductFacts(title="Acme Bottle", brand="Acme", model="B-1", color="blue", category="Bottles")
URL = "https://cdn.example.com/img/{}.jpg"


# --- doubles ---------------------------------------------------------------------------------------------------


def _item(index: int, **over: Any) -> dict[str, Any]:
    item: dict[str, Any] = {
        "index": index,
        "watermark": {"present": False, "confidence": 0.0},
        "text_overlay": {"present": False, "confidence": 0.0},
        "role": "FRONT",
        "background": "STUDIO",
        "style": "PHOTO",
        "multiple_products": False,
        "identity": {"match": "YES", "color_matches": True, "reason": "same model"},
        "notes": "ok",
    }
    item.update(over)
    return item


def _image_parts(call: dict[str, Any]) -> list[Any]:
    return [
        part
        for message in call["messages"]
        if isinstance(message["content"], list)
        for part in message["content"]
        if part.get("type") == "image_url"
    ]


class VisionStub:
    """A chat-completions double. ``overrides`` maps the position of an image in the scoring call to item fields."""

    def __init__(self, overrides: dict[int, dict[str, Any]] | None = None, fail: Exception | None = None) -> None:
        self.overrides = overrides or {}
        self.fail = fail
        self.preflights = 0
        self.scoring: list[dict[str, Any]] = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    def _create(self, **kwargs: Any) -> Any:
        scoring = kwargs["messages"][0]["role"] == "system"
        if scoring:
            self.scoring.append(kwargs)
        else:
            self.preflights += 1
        if self.fail is not None:
            raise self.fail
        text = (
            json.dumps({"images": [_item(i, **self.overrides.get(i, {})) for i in range(len(_image_parts(kwargs)))]})
            if scoring
            else "ok"
        )
        usage = SimpleNamespace(
            prompt_tokens=900,
            completion_tokens=100,
            prompt_tokens_details=SimpleNamespace(cached_tokens=0),
            cache_creation_input_tokens=0,
        )
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text))], usage=usage)


def _model(stub: VisionStub):
    return check_vision_model(stub, VisionSettings(endpoint="databricks-claude-sonnet-5-5"))


class Fetcher:
    """Stands in for ``fetch_many``: ``bodies`` maps a URL to bytes, or to an exception-less failure outcome."""

    def __init__(self, bodies: dict[str, bytes | FetchOutcome]) -> None:
        self.bodies = bodies
        self.calls: list[list[str]] = []

    async def __call__(self, urls, **_kwargs):
        self.calls.append(list(urls))
        out = []
        for url in urls:
            body = self.bodies.get(url)
            if isinstance(body, FetchOutcome):
                out.append(body)
            elif body is None:
                out.append(FetchOutcome(url=url, error_code="IMG_FETCH_FAILED", reason="Download answered HTTP 404"))
            else:
                out.append(FetchOutcome(url=url, content=body, final_url=url, received=len(body)))
        return out


def _settings(**over: Any) -> ImageSettings:
    return ImageSettings(canvas=320, **over)


def _candidates(urls: list[str]) -> list[Candidate]:
    return [
        Candidate(url=u, page_url="https://shop.example.com/p/1", discovery="jsonld", position=i, source_tier=1)
        for i, u in enumerate(urls)
    ]


def _store(urls: list[str], *, ean: str = EAN) -> MemoryImageStore:
    store = MemoryImageStore()
    store.add(
        candidate_rows(
            ean, RUN, _candidates(urls), now=NOW, page_meta={"https://shop.example.com/p/1": {"title": "Acme page"}}
        )
    )
    return store


def _pipeline(tmp_path, store, fetch, stub: VisionStub | None, **kw) -> tuple[ImagePipeline, ImageArchive]:
    archive = ImageArchive(str(tmp_path / "evidence"))
    model = _model(stub) if stub is not None else None
    pipeline = ImagePipeline(store, archive, kw.pop("settings", _settings()), model=model, fetch=fetch, now=lambda: NOW)
    return pipeline, archive


@pytest.fixture(autouse=True)
def firecrawl_must_not_be_used(monkeypatch):
    """Any use of the Firecrawl collector or the MCP client by the images task fails the test that makes it."""

    def boom(*_a, **_k):
        raise AssertionError("the images task used Firecrawl")

    from brickfill import mcp_client, visual_evidence

    monkeypatch.setattr(visual_evidence, "CaptureCollector", boom)
    for name in dir(mcp_client):
        if name.lower().startswith(("firecrawl", "mcp")) and callable(getattr(mcp_client, name)):
            monkeypatch.setattr(mcp_client, name, boom)


GOOD = gen.white_background()
OTHER = gen.different_product()
MARKED = gen.watermarked()
TINY = gen.tiny()
DUPE = gen.duplicate_smaller()
BROKEN = gen.truncated_jpeg()
NAMES = ["front", "back", "marked", "tiny", "dupe", "broken", "gone"]
BODIES = {
    URL.format("front"): GOOD,
    URL.format("back"): OTHER,
    URL.format("marked"): MARKED,
    URL.format("tiny"): TINY,
    URL.format("dupe"): DUPE,
    URL.format("broken"): BROKEN,
}  # "gone" has no body: HTTP 404


def _full_run(tmp_path, **kw):
    urls = [URL.format(n) for n in NAMES]
    store = _store(urls)
    stub = VisionStub(overrides={1: {"role": "BACK"}, 2: {"watermark": {"present": True, "confidence": 0.9}}})
    pipeline, archive = _pipeline(tmp_path, store, Fetcher(BODIES), stub, **kw)
    report = pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    return store, archive, stub, report


def _by_url(store: MemoryImageStore) -> dict[str, dict[str, Any]]:
    return {row["source_url"]: row for row in store.images if row["status"] != "CANDIDATE"}


# --- Delta persistence, files, verdicts --------------------------------------------------------------------------


def test_rows_are_written_append_only_with_the_pipeline_version(tmp_path):
    store, _archive, _stub, report = _full_run(tmp_path)
    rows = _by_url(store)
    assert set(rows) == {URL.format(n) for n in NAMES}
    for row in rows.values():
        assert row["run_id"] == RUN and row["ean"] == EAN and row["pipeline_version"] == PIPELINE_VERSION
        assert row["origin"] == "SCRAPED"
    # the candidates written by the enrich task are never rewritten
    assert [r["status"] for r in store.images].count("CANDIDATE") == len(NAMES)
    assert report.products == 1 and report.images == len(NAMES)
    assert len(store.sets) == 1
    image_set = store.sets[0]
    assert image_set["ean"] == EAN and image_set["run_id"] == RUN and image_set["pipeline_version"] == PIPELINE_VERSION
    assert json.loads(image_set["rules_json"])["min_side"] == 1000
    assert image_set["selected_count"] == sum(1 for r in rows.values() if r["proposed_selected"])


def test_each_candidate_ends_in_the_status_its_failure_deserves(tmp_path):
    store, _a, stub, _r = _full_run(tmp_path)
    rows = _by_url(store)
    front = rows[URL.format("front")]
    assert front["status"] == "NORMALIZED" and front["verdict"] == "GOOD"
    assert front["proposed_selected"] is True and front["proposed_position"] == 1
    assert front["image_id"] == hashlib.sha256(GOOD).hexdigest()[:32]
    assert (front["width"], front["height"], front["format"]) == (1200, 1200, "jpeg")
    assert json.loads(front["metrics"])["sharpness"] > 0
    assert json.loads(front["vision"])["role"] == "FRONT"
    assert "bg_normalize" in front["treatments"]
    marked = rows[URL.format("marked")]
    assert marked["status"] == "AUTO_REJECTED" and marked["verdict"] == "POOR"
    assert "IMG_WATERMARK" in marked["verdict_reasons"] and marked["proposed_selected"] is False
    tiny = rows[URL.format("tiny")]
    assert tiny["status"] == "AUTO_REJECTED" and tiny["auto_reject_reason"] == "IMG_TOO_SMALL"
    dupe = rows[URL.format("dupe")]
    assert dupe["status"] == "AUTO_REJECTED" and dupe["auto_reject_reason"] == "IMG_DUPLICATE"
    assert dupe["duplicate_of"] == front["image_id"]
    broken = rows[URL.format("broken")]
    assert broken["status"] == "FAILED" and broken["error_code"] == "IMG_DECODE_FAILED"
    gone = rows[URL.format("gone")]
    assert gone["status"] == "FETCH_FAILED" and gone["error_code"] == "IMG_FETCH_FAILED"
    # tiny, duplicate, broken and unreachable images never reach the model: two images are scored (front, marked, back)
    assert sum(len(_image_parts(call)) for call in stub.scoring) == 3
    assert len(stub.scoring) == 1  # one tool-less call for the product


def test_files_are_content_addressed_under_images_ean_image_id(tmp_path):
    store, archive, _s, _r = _full_run(tmp_path)
    front = _by_url(store)[URL.format("front")]
    base = f"images/{EAN}/{front['image_id']}"
    assert front["original_path"] == f"{base}/original.jpg"
    assert front["normalized_path"] == f"{base}/normalized.jpg"
    assert front["preview_path"] == f"{base}/preview.jpg" and front["thumb_path"] == f"{base}/thumb.jpg"
    root = Path(archive.root)
    assert (root / front["original_path"]).read_bytes() == GOOD
    for name in ("normalized", "preview", "thumb"):
        assert (root / f"{base}/{name}.jpg").stat().st_size > 0
    # a rejected-by-size image keeps its original only
    tiny = _by_url(store)[URL.format("tiny")]
    assert tiny["normalized_path"] is None and (root / tiny["original_path"]).read_bytes() == TINY


def test_files_are_write_once(tmp_path):
    archive = ImageArchive(str(tmp_path / "evidence"))
    assert archive.write_once("images/a/b/original.jpg", b"first") is True
    assert archive.write_once("images/a/b/original.jpg", b"second") is False
    assert (tmp_path / "evidence/images/a/b/original.jpg").read_bytes() == b"first"
    for hostile in ("../escape.jpg", "/abs.jpg", "images/../../x.jpg"):
        with pytest.raises(ValueError):
            archive.write_once(hostile, b"x")


def test_a_second_run_writes_nothing_new(tmp_path):
    urls = [URL.format(n) for n in NAMES]
    store = _store(urls)
    fetcher = Fetcher(BODIES)
    stub = VisionStub()
    pipeline, archive = _pipeline(tmp_path, store, fetcher, stub)
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    images, sets = len(store.images), len(store.sets)
    files = sorted(p for p in Path(archive.root).rglob("*") if p.is_file())
    calls = (len(fetcher.calls), len(stub.scoring))
    again = pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert (len(store.images), len(store.sets)) == (images, sets)
    assert sorted(p for p in Path(archive.root).rglob("*") if p.is_file()) == files
    assert (len(fetcher.calls), len(stub.scoring)) == calls  # no download, no model call
    assert again.products == 0 and again.images == 0


def test_a_crash_between_the_rows_and_the_set_is_repaired_by_the_next_run(tmp_path):
    store = _store([URL.format("front")])
    pipeline, _ = _pipeline(tmp_path, store, Fetcher(BODIES), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    store.sets.clear()  # the set row is the marker: without it the product is still pending
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert len(store.sets) == 1


def test_no_candidates_gives_an_empty_set_and_no_model_call(tmp_path):
    store = MemoryImageStore()
    stub = VisionStub()
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({}), stub)
    report = pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert store.images == [] and len(store.sets) == 1
    assert store.sets[0]["selected_count"] == 0 and stub.scoring == []
    assert report.no_candidates == [EAN]


def test_collect_images_false_exits_immediately(tmp_path):
    store = _store([URL.format("front")])
    fetcher, stub = Fetcher(BODIES), VisionStub()
    pipeline, archive = _pipeline(tmp_path, store, fetcher, stub, settings=_settings(enabled=False))
    report = pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert report.skipped == "COLLECT_IMAGES_OFF"
    assert fetcher.calls == [] and stub.scoring == [] and stub.preflights == 1  # only the model check ran before
    assert len(store.images) == 1 and store.sets == [] and not Path(archive.root).exists()


# --- the model is optional, never a Firecrawl path ---------------------------------------------------------------


def test_without_a_vision_model_every_image_is_check_and_none_is_selected(tmp_path):
    store = _store([URL.format("front"), URL.format("back")])
    pipeline, _ = _pipeline(tmp_path, store, Fetcher(BODIES), None)
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    rows = _by_url(store)
    assert all(r["verdict"] == "CHECK" and "IMG_VISION_FAILED" in r["verdict_reasons"] for r in rows.values())
    assert not any(r["proposed_selected"] for r in rows.values())
    assert store.sets[0]["selected_count"] == 0


def test_a_failing_scoring_call_degrades_the_same_way(tmp_path):
    urls = [URL.format("front")]
    store = _store(urls)
    stub = VisionStub()
    pipeline, _ = _pipeline(tmp_path, store, Fetcher(BODIES), stub)
    stub.fail = RuntimeError("endpoint down")  # the check passed; the scoring call fails
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    row = _by_url(store)[urls[0]]
    assert row["verdict"] == "CHECK" and "IMG_VISION_FAILED" in row["verdict_reasons"]
    assert row["proposed_selected"] is False and row["status"] == "NORMALIZED"


def test_the_pipeline_runs_with_firecrawl_patched_to_raise(tmp_path):
    """The autouse fixture makes every Firecrawl entry point raise; the whole pipeline passes anyway."""
    from brickfill import visual_evidence

    with pytest.raises(AssertionError, match="Firecrawl"):
        visual_evidence.CaptureCollector("key", None, "run")
    _full_run(tmp_path)


def test_the_images_modules_do_not_import_firecrawl_or_the_collector():
    pkg = Path(cand_mod.__file__).parent
    for name in ("pipeline.py", "store.py"):
        tree = ast.parse((pkg / name).read_text())
        for node in ast.walk(tree):
            names = []
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""] + [f"{node.module}.{a.name}" for a in node.names]
            for n in names:
                assert not any(
                    b in n for b in ("firecrawl", "mcp_client", "visual_evidence", "research", "httpx", "socket")
                ), f"{name} imports {n}"


# --- hostile and malformed input ---------------------------------------------------------------------------------


@pytest.mark.parametrize("bad_ean", ["../../etc", "78912/34", "", " ", "a" * 80, "78912\n34", "7891234567895/../x"])
def test_a_hostile_ean_never_reaches_a_path(tmp_path, bad_ean):
    store = MemoryImageStore()
    store.add(candidate_rows(bad_ean, RUN, _candidates([URL.format("front")]), now=NOW))
    pipeline, archive = _pipeline(tmp_path, store, Fetcher(BODIES), VisionStub())
    report = pipeline.run(RUN, [ProductInput(bad_ean, FACTS)])
    assert report.rejected_products == [bad_ean]
    assert not Path(archive.root).exists() and store.sets == []


def test_hostile_urls_are_refused_by_the_guard_without_a_socket(tmp_path):
    hostile = [
        "http://127.0.0.1/a.jpg",
        "https://169.254.169.254/latest/meta-data",
        "https://user:pw@cdn.example.com/a.jpg",
        "file:///etc/passwd",
        "https://cdn.example.com:8443/a.jpg",
    ]
    store = _store(hostile)
    pipeline, _ = _pipeline(tmp_path, store, None, VisionStub())  # the real fetch_many through net_guard
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    rows = _by_url(store)
    assert set(rows) == set(hostile)
    assert all(r["status"] == "FETCH_FAILED" for r in rows.values())
    assert all(r["error_code"] in ("IMG_FETCH_BLOCKED", "IMG_FETCH_FAILED") for r in rows.values())
    assert {r["error_code"] for r in rows.values()} == {"IMG_FETCH_BLOCKED"}


def test_a_pixel_bomb_and_an_svg_are_rejected_not_decoded(tmp_path):
    store = _store([URL.format("bomb"), URL.format("svg")])
    fetcher = Fetcher({URL.format("bomb"): gen.pixel_bomb_png(), URL.format("svg"): gen.svg()})
    pipeline, _ = _pipeline(tmp_path, store, fetcher, VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert {r["error_code"] for r in _by_url(store).values()} == {"IMG_DECODE_FAILED"}


def test_two_urls_with_the_same_bytes_do_not_collide_on_the_key(tmp_path):
    store = _store([URL.format("a"), URL.format("b")])
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({URL.format("a"): GOOD, URL.format("b"): GOOD}), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    rows = list(_by_url(store).values())
    assert len({r["image_id"] for r in rows}) == 2  # the (ean, image_id) key stays unique
    kept = next(r for r in rows if r["status"] == "NORMALIZED")
    other = next(r for r in rows if r["status"] == "AUTO_REJECTED")
    assert other["duplicate_of"] == kept["image_id"] and other["image_id"] == url_image_id(other["source_url"])
    assert kept["image_id"] == image_id_for(GOOD)


# --- progress and issues ---------------------------------------------------------------------------------------


def test_the_stage_is_reported_per_product_and_a_failing_report_never_loses_the_product(tmp_path):
    store = _store([URL.format("front")])
    seen: list[tuple[str, str]] = []

    def progress(ean: str, stage: str) -> None:
        seen.append((ean, stage))
        raise RuntimeError("lakebase is down")

    archive = ImageArchive(str(tmp_path / "evidence"))
    pipeline = ImagePipeline(
        store,
        archive,
        _settings(),
        model=_model(VisionStub()),
        fetch=Fetcher(BODIES),
        now=lambda: NOW,
        progress=progress,
    )
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert seen == [(EAN, "IMAGES")] and len(store.sets) == 1


def test_the_images_task_appends_the_measured_issues_of_the_proposed_set(tmp_path):
    from brickfill.content.loader import default_rules

    rules = default_rules()
    low = "https://cdn.example.com/img/low.jpg"
    store = _store([low])
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({low: gen.medium(800)}), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    codes = sorted(r["issue_code"] for r in store.issues)
    assert codes == ["IMAGE_RESOLUTION"] and store.issues[0]["run_id"] == RUN
    assert json.loads(store.issues[0]["params_json"])["width"] == 800


def test_a_product_without_any_usable_image_gets_the_required_image_issue(tmp_path):
    from brickfill.content.loader import effective_rules

    store = MemoryImageStore()
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({}), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS, effective_rules(overrides={"images_required": True}))])
    assert [(r["issue_code"], r["severity"]) for r in store.issues] == [("NO_IMAGE_CANDIDATE", "ERROR")]


# --- QA round 1: the marker is the last write, the cost model is pinned, the stored result is rescored ------------


class Crash(RuntimeError):
    pass


class CrashyStore(MemoryImageStore):
    """Fails the ``fail_at``-th write (1-based) of the product, like a task killed between two Delta appends."""

    def __init__(self, fail_at: int | None = None) -> None:
        super().__init__()
        self.fail_at = fail_at
        self.writes = 0

    def _tick(self) -> None:
        self.writes += 1
        if self.writes == self.fail_at:
            raise Crash

    def append_images(self, images):
        self._tick()
        super().append_images(images)

    def append_issues(self, issues):
        self._tick()
        super().append_issues(issues)

    def append_enrichment(self, row):
        self._tick()
        super().append_enrichment(row)

    def append_set(self, image_set):
        self._tick()
        super().append_set(image_set)


def _seed_enrichment(store: MemoryImageStore, rules, *, deferred_issues=True):
    """The row and the issues the enrich task wrote for the product, with collect_images on (image issues deferred)."""
    from conftest import make_result

    from brickfill.quality import enrichment_status, quality_score, validate_enrichment

    result = make_result()
    seed = SimpleNamespace(
        ean=EAN, brand="Acme", source_title="x", department="", category="Tools", subcategory="Drills"
    )
    issues = validate_enrichment(seed, result, [], rules, images_deferred=True)
    store.enrichments.append(
        {
            "run_id": RUN,
            "ean": EAN,
            "generated_title": result.generated_title,
            "quality_score": quality_score(result, issues),
            "status": enrichment_status(issues),
            "result_json": result.json_for_storage(),
            "created_at": datetime(2026, 12, 12, 8, 0, tzinfo=UTC),
            "prompt_version": "brickfill-v1",
        }
    )
    store.issues.extend(
        {
            "run_id": RUN,
            "ean": EAN,
            "issue_code": i.code,
            "severity": i.severity.value,
            "field": i.field,
            "message": i.message,
            "created_at": datetime(2026, 12, 12, 8, 0, tzinfo=UTC),
            "params_json": json.dumps(i.params),
        }
        for i in issues
    )
    return result, seed


@pytest.mark.parametrize("fail_at", [1, 2, 3, 4])
def test_a_crash_between_any_two_writes_is_repaired_with_one_set_of_rows(tmp_path, fail_at):
    from brickfill.content.loader import default_rules

    rules = default_rules()
    low = "https://cdn.example.com/img/low.jpg"
    store = CrashyStore(fail_at)
    store.add(candidate_rows(EAN, RUN, _candidates([low]), now=NOW))
    _seed_enrichment(store, rules)
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({low: gen.medium(800)}), VisionStub())
    with pytest.raises(Crash):
        pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    if fail_at < 4:
        assert store.sets == []  # the marker is the very last write: nothing says "done" yet
    store.fail_at = None
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])  # and idempotent afterwards
    outcome_rows = [r for r in store.images if r["status"] != "CANDIDATE"]
    assert len(outcome_rows) == 1 and len(store.sets) == 1
    image_issues = [r["issue_code"] for r in store.issues if r["issue_code"].startswith("IMAGE_")]
    assert image_issues == ["IMAGE_RESOLUTION"]
    assert len(store.enrichments) == 2  # the original and exactly one corrected version


@pytest.mark.parametrize(("count", "calls"), [(1, 1), (8, 1), (9, 3), (12, 3)])
def test_the_number_of_scoring_calls_per_product_is_pinned(tmp_path, count, calls):
    """The cost model: one call up to 8 images, batches of 4 above that (design 4.10, IMG-3)."""
    import random

    from PIL import Image

    def distinct(i: int) -> bytes:
        small = Image.frombytes("RGB", (60, 60), random.Random(100 + i).randbytes(60 * 60 * 3))
        return gen.jpeg(small.resize((1000, 1000), Image.Resampling.NEAREST))

    urls = [URL.format(f"n{i}") for i in range(count)]
    store = _store(urls)
    stub = VisionStub()
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({u: distinct(i) for i, u in enumerate(urls)}), stub)
    pipeline.run(RUN, [ProductInput(EAN, FACTS)])
    assert len(stub.scoring) == calls
    assert sum(len(_image_parts(c)) for c in stub.scoring) == count


def test_a_measured_error_lowers_the_stored_score_and_status_like_the_old_path(tmp_path):
    from brickfill.content.loader import effective_rules
    from brickfill.quality import enrichment_status, quality_score, validate_enrichment

    rules = effective_rules(overrides={"images_required": True})
    store = MemoryImageStore()  # no candidate at all: NO_IMAGE_CANDIDATE (ERROR, the profile requires images)
    result, seed = _seed_enrichment(store, rules)
    assert store.enrichments[0]["status"] == "ENRICHED"
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({}), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    old_path = validate_enrichment(seed, result, [], rules, measured_images=[])
    latest = max(store.enrichments, key=lambda r: (r["created_at"], r.get("revision") or 0))
    assert latest["status"] == enrichment_status(old_path) == "REVIEW_REQUIRED"
    assert latest["quality_score"] == quality_score(result, old_path) < store.enrichments[0]["quality_score"]
    # same enrichment event: same created_at, one revision up (the catalog view ranks by both)
    assert latest["created_at"] == store.enrichments[0]["created_at"] and latest["revision"] == 1
    assert latest["result_json"] == store.enrichments[0]["result_json"]
    before = len(store.enrichments)
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    assert len(store.enrichments) == before


def test_a_product_whose_image_issues_change_nothing_gets_no_corrected_row(tmp_path):
    from brickfill.content.loader import default_rules

    rules = default_rules()
    store = _store([URL.format("front")])
    _seed_enrichment(store, rules)
    pipeline, _ = _pipeline(tmp_path, store, Fetcher(BODIES), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    assert len(store.enrichments) == 1  # a clean 1200 px white-background image adds no issue


def test_the_catalog_view_reads_the_newest_enrichment_row_of_a_product():
    # prepare.py needs pyspark at import, so the SQL text is checked in the source
    assert "PARTITION BY ean ORDER BY created_at DESC" in (ROOT / "src/brickfill/prepare.py").read_text()


# --- QA round 2: a correction never outranks another run, and always outranks its own original ---------------------

OLD_RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
NEW_RUN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"


@pytest.fixture
def prepare(monkeypatch):
    for name in ("pyspark", "pyspark.sql", "pyspark.sql.types"):
        monkeypatch.setitem(sys.modules, name, MagicMock())
    monkeypatch.setitem(
        sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(dbutils=MagicMock(), spark=MagicMock())
    )
    monkeypatch.delitem(sys.modules, "brickfill.prepare", raising=False)
    import brickfill.prepare as module

    yield module
    sys.modules.pop("brickfill.prepare", None)


def _catalog_db(prepare, rows):
    """SQLite with the Delta tables the views read and ``product_catalog`` built from the checked-in view SQL."""
    import sqlite3

    from brickfill.lakebase_load import ENRICHMENT_COLUMNS

    db = sqlite3.connect(":memory:")
    db.execute(
        "CREATE TABLE product_input (product_id, ean, source_title, brand, department_id, department, category_id, "
        "category, subcategory_id, subcategory)"
    )
    db.execute(f"INSERT INTO product_input VALUES ('p', '{EAN}', 't', 'b', 'd', 'd', 'c', 'c', 's', 's')")
    columns = [c for c in ENRICHMENT_COLUMNS if c not in ("product_id", "source_title", "source_brand", "department_id",
        "department", "category_id", "category", "subcategory_id", "subcategory", "error_count", "warning_count",
        "required_count", "filled_required_count", "required_coverage")]  # fmt: skip
    db.execute(f"CREATE TABLE product_enrichment ({', '.join(columns)}, revision)")
    db.execute("CREATE TABLE validation_issue (run_id, ean, severity)")
    db.execute("CREATE TABLE product_attribute (run_id, ean, required, applicable, attribute_value)")
    for run_id, created, status, score, revision in rows:
        names = ", ".join(columns) + ", revision"
        values = {c: None for c in columns} | {
            "run_id": run_id, "ean": EAN, "status": status, "quality_score": score, "created_at": created,
            "generated_title": f"title of {run_id[:1]}",
        }  # fmt: skip
        db.execute(
            f"INSERT INTO product_enrichment ({names}) VALUES ({', '.join('?' * (len(columns) + 1))})",
            [*values.values(), revision],
        )
    db.execute(f"CREATE VIEW product_catalog AS {prepare.product_catalog_select('main')}")
    db.execute(f"CREATE VIEW enrichment_summary AS {prepare.enrichment_summary_select('main')}")
    return db


def _newest(db):
    return db.execute("SELECT run_id, status, quality_score FROM enrichment_summary").fetchall()


def test_an_old_run_repaired_after_a_newer_run_does_not_outrank_it(prepare):
    rows = [
        (OLD_RUN, "2026-12-01 09:00:00", "ENRICHED", 0.8, 0),
        (NEW_RUN, "2026-12-05 09:00:00", "ENRICHED", 0.7, 0),
        (OLD_RUN, "2026-12-01 09:00:00", "REVIEW_REQUIRED", 0.6, 1),  # the correction keeps its original's created_at
    ]
    assert _newest(_catalog_db(prepare, rows)) == [(NEW_RUN, "ENRICHED", 0.7)]


def test_the_correction_outranks_its_own_original_and_a_second_repair_outranks_the_first(prepare):
    original = (OLD_RUN, "2026-12-01 09:00:00", "ENRICHED", 0.8, 0)
    first = (OLD_RUN, "2026-12-01 09:00:00", "REVIEW_REQUIRED", 0.6, 1)
    second = (OLD_RUN, "2026-12-01 09:00:00", "REVIEW_REQUIRED", 0.5, 2)
    assert _newest(_catalog_db(prepare, [original, first])) == [(OLD_RUN, "REVIEW_REQUIRED", 0.6)]
    assert _newest(_catalog_db(prepare, [second, original, first])) == [(OLD_RUN, "REVIEW_REQUIRED", 0.5)]


def test_rows_written_before_the_revision_column_have_none_and_rank_as_revision_zero(prepare):
    rows = [(OLD_RUN, "2026-12-01 09:00:00", "ENRICHED", 0.8, None), (OLD_RUN, "2026-12-01 09:00:00", "X", 0.6, 1)]
    assert _newest(_catalog_db(prepare, rows)) == [(OLD_RUN, "X", 0.6)]


def test_the_revision_column_is_added_to_existing_delta_tables(prepare):
    assert prepare.ADDED_COLUMNS["product_enrichment"]["revision"] == "INT"


def test_a_corrected_row_keeps_the_original_time_and_counts_revisions():
    from brickfill.quality import rescored_row

    original = {
        "run_id": OLD_RUN, "ean": EAN, "quality_score": 0.8, "status": "ENRICHED", "revision": None,
        "created_at": datetime(2026, 12, 1, 9, 0, tzinfo=UTC), "result_json": _seed_result_json(),
    }  # fmt: skip
    error = [
        {
            "issue_code": "NO_IMAGE_CANDIDATE",
            "severity": "ERROR",
            "field": "images",
            "message": "m",
            "params_json": "{}",
        }
    ]
    first = rescored_row(original, error)
    assert first["created_at"] == original["created_at"] and first["revision"] == 1
    assert first["status"] == "REVIEW_REQUIRED" and first["quality_score"] < 0.8
    assert rescored_row(first, error) is None  # nothing changed versus the newest row of that run
    warning = [{**error[0], "severity": "WARNING"}]
    second = rescored_row(first, warning)
    assert second["revision"] == 2 and second["created_at"] == original["created_at"]


def _seed_result_json() -> str:
    from conftest import make_result

    return make_result().json_for_storage()


def test_the_pipeline_repairing_an_old_run_leaves_the_newer_run_on_top(tmp_path, prepare):
    from brickfill.content.loader import effective_rules

    rules = effective_rules(overrides={"images_required": True})
    store = MemoryImageStore()
    _seed_enrichment(store, rules)  # RUN, created 2026-12-12 08:00
    newer = {
        **store.enrichments[0],
        "run_id": NEW_RUN,
        "created_at": datetime(2026, 12, 13, 8, 0, tzinfo=UTC),
        "revision": 0,
    }
    store.enrichments.append(newer)
    pipeline, _ = _pipeline(tmp_path, store, Fetcher({}), VisionStub())
    pipeline.run(RUN, [ProductInput(EAN, FACTS, rules)])
    fixed = [r for r in store.enrichments if r["run_id"] == RUN and r.get("revision") == 1]
    assert len(fixed) == 1 and fixed[0]["created_at"] == store.enrichments[0]["created_at"]
    rows = [
        (r["run_id"], r["created_at"].isoformat(), r["status"], r["quality_score"], r.get("revision") or 0)
        for r in store.enrichments
    ]
    db = _catalog_db(prepare, [(a, b, c, d, e) for a, b, c, d, e in rows])
    assert [r[0] for r in _newest(db)] == [NEW_RUN]


def _loaded_runs(prepare, rows, requested):
    """What the load step copies to Postgres for ``requested`` (its Spark SQL run on the SQLite stand-in)."""
    from brickfill.lakebase_load import ENRICHMENT_COLUMNS, _load_table, ddl_statements, source_queries

    db = _catalog_db(prepare, rows)
    query = source_queries("main", requested)["product_enrichment"]
    found = db.execute(query).fetchall()
    names = [d[0] for d in db.execute(query).description]
    with pg_support.database() as (connection, schemas):
        results = f'"{schemas.results}"'
        connection.execute(f"DROP TABLE {results}.product_enrichment")  # the fixture's stand-in has no key
        for statement in ddl_statements(results):
            connection.execute(statement)
        typed = [tuple(row[names.index(c)] for c in ENRICHMENT_COLUMNS) for row in found]
        _load_table(connection, results, "product_enrichment", list(ENRICHMENT_COLUMNS), _fix(typed))
        return connection.execute(f"SELECT run_id, status FROM {results}.product_enrichment").fetchall()


def _fix(rows):
    from brickfill.lakebase_load import ENRICHMENT_COLUMNS

    columns = list(ENRICHMENT_COLUMNS)
    out = []
    for row in rows:
        row = list(row)
        for name in ("error_count", "warning_count", "required_count", "filled_required_count"):
            row[columns.index(name)] = int(row[columns.index(name)] or 0)
        row[columns.index("created_at")] = None  # SQLite hands back text; the timestamp is not under test
        out.append(tuple(row))
    return out


def test_the_load_copies_the_right_run_after_a_repair_of_an_older_run(prepare):
    original = (OLD_RUN, "2026-12-01 09:00:00", "ENRICHED", 0.8, 0)
    newer = (NEW_RUN, "2026-12-05 09:00:00", "ENRICHED", 0.7, 0)
    fixed = (OLD_RUN, "2026-12-01 09:00:00", "REVIEW_REQUIRED", 0.6, 1)
    assert _loaded_runs(prepare, [original, newer, fixed], NEW_RUN) == [(NEW_RUN, "ENRICHED")]
    assert _loaded_runs(prepare, [original, newer, fixed], OLD_RUN) == []  # a retry of the superseded run loads nothing
    assert _loaded_runs(prepare, [original, fixed], OLD_RUN) == [(OLD_RUN, "REVIEW_REQUIRED")]


# --- uploads mode: no network, no model --------------------------------------------------------------------------


def _uploads(tmp_path, content: bytes, *, path: str | None = None, claimed: str | None = None):
    image_id = claimed or image_id_for(content)
    relative = path or f"manual/{EAN}/images/{hashlib.sha256(content).hexdigest()}.jpg"
    target = tmp_path / "manual" / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return Upload(EAN, image_id, relative), (lambda p: (tmp_path / "manual" / p).read_bytes())


def test_uploads_are_processed_without_network_or_model(tmp_path, monkeypatch):
    from brickfill import net_guard

    def boom(*_a, **_k):
        raise AssertionError("uploads mode used the network")

    monkeypatch.setattr(net_guard, "fetch_public", boom)
    monkeypatch.setattr("brickfill.images.fetch.fetch_many", boom)
    store = MemoryImageStore()
    stub = VisionStub()
    pipeline, archive = _pipeline(tmp_path, store, boom, None)
    upload, reader = _uploads(tmp_path, GOOD)
    report = pipeline.run_uploads(RUN, [upload], reader)
    assert stub.scoring == [] and report.images == 1
    row = store.images[0]
    assert row["origin"] == "UPLOADED" and row["status"] == "NORMALIZED" and row["image_id"] == upload.image_id
    assert row["source_url"] is None and row["run_id"] == RUN and row["pipeline_version"] == PIPELINE_VERSION
    assert row["verdict"] == "GOOD" and "IMG_VISION_FAILED" not in row["verdict_reasons"]
    assert row["proposed_selected"] is False and row["vision"] is None  # the human decides; there is no proposal
    assert (Path(archive.root) / row["normalized_path"]).stat().st_size > 0
    assert store.sets == []  # an upload never touches the scraped set


def test_an_upload_with_a_wrong_hash_or_a_foreign_path_fails_closed(tmp_path):
    store = MemoryImageStore()
    pipeline, archive = _pipeline(tmp_path, store, None, None)
    liar, reader = _uploads(tmp_path, GOOD, claimed="0" * 32)
    foreign, _ = _uploads(tmp_path, OTHER, path="manual/1111111111116/images/x.jpg")
    traversal = Upload(EAN, image_id_for(TINY), f"manual/{EAN}/images/../../../etc/passwd")
    report = pipeline.run_uploads(RUN, [liar, foreign, traversal], reader)
    assert [r["status"] for r in store.images] == ["FAILED"] * 3
    assert {r["error_code"] for r in store.images} == {"IMG_DECODE_FAILED"}
    assert report.images == 3
    assert not any(Path(archive.root).rglob("original.*"))


def test_an_unreadable_or_non_image_upload_is_a_failed_row(tmp_path):
    store = MemoryImageStore()
    pipeline, _ = _pipeline(tmp_path, store, None, None)
    junk = b"not an image at all"
    upload, reader = _uploads(tmp_path, junk)
    missing = Upload(EAN, "f" * 32, f"manual/{EAN}/images/{'f' * 64}.jpg")
    pipeline.run_uploads(RUN, [upload, missing], reader)
    assert [r["status"] for r in store.images] == ["FAILED", "FAILED"]


def test_a_rerun_of_the_uploads_writes_nothing_new(tmp_path):
    store = MemoryImageStore()
    pipeline, _ = _pipeline(tmp_path, store, None, None)
    upload, reader = _uploads(tmp_path, GOOD)
    pipeline.run_uploads(RUN, [upload], reader)
    before = len(store.images)
    pipeline.run_uploads(RUN, [upload], reader)
    assert len(store.images) == before


# --- candidates written by the enrich task -----------------------------------------------------------------------


def test_candidate_rows_carry_the_provenance_of_each_url():
    rows = candidate_rows(
        EAN,
        RUN,
        _candidates([URL.format("a")]),
        now=NOW,
        page_meta={"https://shop.example.com/p/1": {"title": "T", "capture_id": "cap-1", "captured_at": NOW}},
    )
    (row,) = rows
    assert row["status"] == "CANDIDATE" and row["run_id"] == RUN and row["origin"] == "SCRAPED"
    assert row["source_url"] == URL.format("a") and row["source_host"] == "cdn.example.com"
    assert row["page_url"] == "https://shop.example.com/p/1" and row["page_title"] == "T"
    assert row["capture_id"] == "cap-1" and row["discovery"] == "jsonld" and row["source_tier"] == 1
    assert row["image_id"] == url_image_id(URL.format("a")) and row["pipeline_version"] == PIPELINE_VERSION


@pytest.fixture
def enrich(monkeypatch):
    for name in ("pyspark", "pyspark.sql", "pyspark.sql.types"):
        monkeypatch.setitem(sys.modules, name, MagicMock())
    monkeypatch.setitem(
        sys.modules, "databricks.sdk.runtime", types.SimpleNamespace(dbutils=MagicMock(), spark=MagicMock())
    )
    monkeypatch.delitem(sys.modules, "brickfill.enrich", raising=False)
    import brickfill.enrich as module

    yield module
    sys.modules.pop("brickfill.enrich", None)


HTML = (
    '<html><head><meta property="og:image" content="https://cdn.example.com/img/hero.jpg"></head><body>'
    '<img src="https://cdn.example.com/img/side.jpg" width="900" height="900" alt="Acme Bottle B-1"></body></html>'
)


def _result(images=()):
    trace = SimpleNamespace(scraped_urls=["https://shop.example.com/p/1"])
    evidence = SimpleNamespace(url="https://shop.example.com/p/1", source_tier=SimpleNamespace(value="OFFICIAL"))
    fact = SimpleNamespace(evidence=[evidence])
    return SimpleNamespace(
        research_trace=trace, facts=[fact], images=list(images), verified_brand="Acme", model="B-1", ean=EAN
    )


def test_the_enrich_hook_writes_candidates_only_when_collect_images(enrich, tmp_path):
    source = tmp_path / "source.json"
    source.write_text(json.dumps({"rawHtml": HTML, "markdown": ""}))
    page = SimpleNamespace(
        url="https://shop.example.com/p/1", text_path=str(source), capture_id="cap-1", captured_at=NOW, error=None
    )
    collector = SimpleNamespace(pages={page.url: page})
    result = _result()
    on = enrich.image_candidate_rows(EAN, result, collector, RUN, collect_images=True, now=NOW)
    assert {r["source_url"] for r in on} == {
        "https://cdn.example.com/img/hero.jpg",
        "https://cdn.example.com/img/side.jpg",
    }
    assert all(r["status"] == "CANDIDATE" and r["capture_id"] == "cap-1" for r in on)
    assert enrich.image_candidate_rows(EAN, result, collector, RUN, collect_images=False, now=NOW) == []
    # an unreadable archive or a page that failed never fails the product
    broken = SimpleNamespace(pages={page.url: SimpleNamespace(**{**vars(page), "text_path": str(tmp_path / "nope")})})
    assert enrich.image_candidate_rows(EAN, result, broken, RUN, collect_images=True, now=NOW) == []


def test_model_image_hints_are_discarded_unless_extracted(enrich, tmp_path):
    from brickfill.models import ImageCandidate

    keep = ImageCandidate(url="https://cdn.example.com/img/hero.jpg", source_url="https://shop.example.com/p/1")
    drop = ImageCandidate(url="https://evil.example.org/x.jpg", source_url="https://shop.example.com/p/1")
    candidates = _candidates(["https://cdn.example.com/img/hero.jpg"])
    kept = enrich.keep_extracted_hints([keep, drop], candidates)
    assert [str(i.url) for i in kept] == ["https://cdn.example.com/img/hero.jpg"]


def test_the_enrich_task_defers_the_image_issues_only_when_images_are_collected(enrich):
    import asyncio

    seen: list[dict] = []

    def validate(*args, **kwargs):
        seen.append(kwargs)
        return []

    enrich.validate_enrichment = validate
    enrich._definitions = lambda *a, **k: []
    enrich.visual_issues = lambda *a, **k: []
    trace = types.SimpleNamespace(scraped_urls=[], firecrawl_credits=0, input_tokens=0, output_tokens=0)
    result = types.SimpleNamespace(research_trace=trace)

    async def enrich_one(seed, definitions, rules):
        return result

    agent = types.SimpleNamespace(api_key="k", capture_collector=None, enrich=enrich_one)
    seed = types.SimpleNamespace(ean=EAN)

    async def go(deferred):
        return await enrich._run_one(asyncio.Semaphore(1), agent, "ns", seed, object(), None, None, deferred)

    asyncio.run(go(True))
    asyncio.run(go(False))
    assert [call.get("images_deferred") for call in seen] == [True, False]


def test_candidate_rows_join_the_other_enrichment_rows_and_are_written_before_the_marker(enrich):
    candidates = candidate_rows(EAN, RUN, _candidates([URL.format("a")]), now=NOW)
    rows = enrich.build_rows([], RUN, None, {EAN: candidates})
    assert rows["image"] == candidates and enrich.build_rows([], RUN)["image"] == []
    written: list[str] = []
    enrich._append = lambda rows_, schema, table: written.append(table) if rows_ else None
    enrich.image_schema = lambda: None
    enrich.write_results(
        "`c`.`s`", {**rows, "enrichment": [{"ean": EAN}]}, run_id=RUN, started_at=NOW, model_endpoint="m",
        product_count=1, success_count=1,
    )  # fmt: skip
    assert written.index("`c`.`s`.product_image") < written.index("`c`.`s`.product_enrichment")


# --- quality: measured values, same codes ------------------------------------------------------------------------


def _measured(width=1500, height=1500, light=True, uniform=True, selected=True):
    from brickfill.quality import MeasuredImage

    return MeasuredImage(
        width=width, height=height, background_uniform=uniform, background_lightness=99.0 if light else 40.0
    )


def _validate(**kwargs):
    from conftest import EAN as SEED_EAN
    from conftest import make_result

    from brickfill.content.loader import effective_rules
    from brickfill.quality import validate_enrichment

    seed = SimpleNamespace(
        ean=SEED_EAN, brand="Acme", source_title="x", department="", category="Tools", subcategory="Drills"
    )
    # images are not required by default; these tests are about what happens where a category requires them
    return validate_enrichment(seed, make_result(), [], effective_rules(overrides={"images_required": True}), **kwargs)


def _image_codes(issues):
    return sorted(i.code for i in issues if i.code.startswith("IMAGE_") or i.code == "NO_IMAGE_CANDIDATE")


def test_image_issues_come_from_measured_values_with_the_same_codes():
    assert _image_codes(_validate(measured_images=[_measured()])) == []
    assert _image_codes(_validate(measured_images=[_measured(width=800, height=900)])) == ["IMAGE_RESOLUTION"]
    assert _image_codes(_validate(measured_images=[_measured(light=False)])) == ["IMAGE_BACKGROUND_UNVERIFIED"]
    assert _image_codes(_validate(measured_images=[_measured(uniform=False)])) == ["IMAGE_BACKGROUND_UNVERIFIED"]
    assert _image_codes(_validate(measured_images=[])) == ["NO_IMAGE_CANDIDATE"]
    # measured images are never "unknown": the dimensions are read from the bytes
    assert "IMAGE_DIMENSIONS_UNKNOWN" not in _image_codes(_validate(measured_images=[_measured(800, 800)]))


def test_the_resolution_issue_reports_the_measured_size_and_the_rule():
    (issue,) = [i for i in _validate(measured_images=[_measured(700, 650)]) if i.code == "IMAGE_RESOLUTION"]
    assert (issue.params["width"], issue.params["height"]) == (700, 650)
    assert issue.params["min_width"] == 1000 and issue.field == "images.0"


def test_what_the_model_says_about_its_images_no_longer_counts_once_images_are_measured():
    from conftest import make_result

    from brickfill.models import ImageCandidate
    from brickfill.quality import validate_enrichment

    seed = SimpleNamespace(ean=EAN, brand="Acme", source_title="x", department="", category="", subcategory="")
    lying = make_result(
        images=[
            ImageCandidate(
                url="https://cdn.example.com/a.jpg",
                source_url="https://shop.example.com/p",
                width=4000,
                height=4000,
                white_background=True,
            )
        ]
    )
    issues = validate_enrichment(seed, lying, [], None, measured_images=[_measured(width=500, height=500)])
    assert "IMAGE_RESOLUTION" in _image_codes(issues)


def test_images_deferred_to_the_images_task_emit_no_image_issue():
    assert _image_codes(_validate(images_deferred=True)) == []


def test_without_measurements_the_legacy_self_reported_checks_still_apply():
    assert _image_codes(_validate()) == []  # make_result's own image passes the profile; behavior unchanged


def test_image_issue_rows_honour_the_rules_and_use_the_delta_shape():
    from brickfill.content.loader import default_rules
    from brickfill.quality import image_issue_rows

    rules = default_rules()
    rows = image_issue_rows(EAN, RUN, rules, [_measured(width=800, height=800, light=False)], now=NOW)
    assert sorted(r["issue_code"] for r in rows) == ["IMAGE_BACKGROUND_UNVERIFIED", "IMAGE_RESOLUTION"]
    assert all(r["run_id"] == RUN and r["ean"] == EAN and r["severity"] == "WARNING" for r in rows)
    assert json.loads(next(r for r in rows if r["issue_code"] == "IMAGE_RESOLUTION")["params_json"])["width"] == 800
    disabled = dataclasses.replace(
        rules, profile=rules.profile.model_copy(update={"disabled_rules": ["IMAGE_RESOLUTION"]})
    )
    assert [r["issue_code"] for r in image_issue_rows(EAN, RUN, disabled, [_measured(800, 800)], now=NOW)] == []


def test_the_issue_strings_still_exist_in_every_language():
    locales = ROOT / "app" / "brickfill" / "client" / "src" / "i18n" / "locales"
    for language in ("en", "pt-BR", "es"):
        strings = json.loads((locales / language / "issues.json").read_text())
        flat = json.dumps(strings)
        for code in (
            "IMAGE_RESOLUTION",
            "IMAGE_BACKGROUND_UNVERIFIED",
            "IMAGE_DIMENSIONS_UNKNOWN",
            "NO_IMAGE_CANDIDATE",
        ):
            assert code in flat, f"{language}: {code}"


def test_the_prompt_tells_the_model_its_images_are_hints():
    from brickfill.content.loader import default_rules
    from brickfill.prompt import build_system_prompt

    text = build_system_prompt(default_rules())
    assert "hint" in text.casefold() and "white_background" not in text


# --- Lakebase load -----------------------------------------------------------------------------------------------


class FakeCursor:
    def __init__(self, connection):
        self.connection = connection

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def executemany(self, sql, rows):
        self.connection.calls.append((" ".join(sql.split()), list(rows)))


class FakeConnection:
    def __init__(self):
        self.calls: list[tuple[str, Any]] = []

    def execute(self, sql, params=None):
        self.calls.append((" ".join(sql.split()), params))
        return SimpleNamespace(rowcount=0, fetchall=list, fetchone=lambda: None)

    def cursor(self):
        return FakeCursor(self)

    def commit(self):
        pass

    def rollback(self):
        pass

    def sql(self):
        return [sql for sql, _ in self.calls]


def _delta_image(**over):
    row = {
        "ean": EAN,
        "image_id": "a" * 32,
        "origin": "SCRAPED",
        "run_id": RUN,
        "source_url": URL.format("front"),
        "source_host": "cdn.example.com",
        "page_url": "https://shop.example.com/p/1",
        "page_title": "T",
        "source_tier": 1,
        "capture_id": None,
        "captured_at": None,
        "discovery": "jsonld",
        "alt": "",
        "status": "NORMALIZED",
        "error_code": None,
        "auto_reject_reason": None,
        "duplicate_of": None,
        "width": 1200,
        "height": 1200,
        "bytes": 100,
        "format": "jpeg",
        "sha256": "a" * 64,
        "dhash": -5,
        "metrics": json.dumps({"sharpness": 90.0}),
        "vision": json.dumps({"role": "FRONT"}),
        "verdict": "GOOD",
        "verdict_reasons": [],
        "outlier_reason": None,
        "proposed_selected": True,
        "proposed_position": 1,
        "treatments": ["bg_normalize"],
        "original_path": "images/x/original.jpg",
        "normalized_path": "images/x/normalized.jpg",
        "preview_path": "images/x/preview.jpg",
        "thumb_path": "images/x/thumb.jpg",
        "pipeline_version": PIPELINE_VERSION,
        "candidate_id": "u" * 32,
        "created_at": NOW,
    }
    row.update(over)
    return row


def _delta_set(**over):
    row = {
        "ean": EAN,
        "run_id": RUN,
        "consistency_score": 90,
        "selected_count": 1,
        "outliers_json": "[]",
        "rules_json": "{}",
        "pipeline_version": PIPELINE_VERSION,
        "created_at": NOW,
    }
    row.update(over)
    return row


def test_the_loader_is_registered_in_the_load_step():
    from brickfill import lakebase_load, lakebase_load_images

    assert lakebase_load_images.load_images in lakebase_load.LOADERS


def test_the_ddl_matches_the_design_tables_and_the_fixture_layer():
    from brickfill.lakebase_load_images import IMAGE_COLUMNS, IMAGE_SET_COLUMNS, ddl_statements

    assert {"ean", "image_id", "origin", "last_seen_run_id", "verdict_reasons", "treatments", "dhash"} <= set(
        IMAGE_COLUMNS
    )
    assert {"ean", "run_id", "consistency_score", "outliers", "rules", "pipeline_version"} <= set(IMAGE_SET_COLUMNS)
    ddl = "\n".join(ddl_statements('"enrichment"'))
    assert "PRIMARY KEY (ean, image_id)" in ddl and "origin IN ('SCRAPED','UPLOADED')" in ddl.replace('"', "")
    assert "status IN ('CANDIDATE','FETCH_FAILED','AUTO_REJECTED','SCORED','NORMALIZED','FAILED')" in ddl
    assert "verdict IN ('GOOD','CHECK','POOR')" in ddl
    # every column the fixture seed (images.ts) inserts exists
    seed = (ROOT / "app/brickfill/server/dev/seed/extensions/images.ts").read_text()
    block = seed[seed.index("return {\n      ean,") : seed.index("fixture_kind: candidate.kind")]
    for column in re.findall(r"^\s{6}(\w+)[:,]", block, flags=re.MULTILINE):
        assert column in IMAGE_COLUMNS, column


def test_the_fixture_baseline_matches_the_loader_ddl():
    from brickfill.lakebase_load_images import ddl_statements

    baseline = (ROOT / "scripts/dev-fixtures/sql/results_baseline.sql").read_text()
    for statement in ddl_statements("{{results}}"):
        if "product_image" in statement:
            assert statement in baseline, statement[:80]


def _ddl_mock(rows_images, rows_sets):
    def reader(namespace, run_id, scope):
        return rows_images, rows_sets

    return reader


def test_the_loader_upserts_rows_then_the_marker_then_removes_superseded_scraped_rows():
    from brickfill.lakebase_load import LoadContext
    from brickfill.lakebase_load_images import load_images

    connection = FakeConnection()
    counts = load_images(
        connection,
        LoadContext(namespace="`c`.`s`", schema='"enrichment"', run_id=RUN, scope="run"),
        reader=_ddl_mock([_delta_image()], [_delta_set()]),
    )
    sql = connection.sql()
    assert counts == {"product_image": 1, "product_image_set": 1}
    upsert_image = next(i for i, s in enumerate(sql) if s.startswith('INSERT INTO "enrichment".product_image ('))
    upsert_set = next(i for i, s in enumerate(sql) if s.startswith('INSERT INTO "enrichment".product_image_set'))
    purge = next(i for i, s in enumerate(sql) if s.startswith('DELETE FROM "enrichment".product_image'))
    assert upsert_image < upsert_set < purge
    assert "ON CONFLICT (ean, image_id) DO UPDATE" in sql[upsert_image] and "last_seen_run_id" in sql[upsert_image]
    assert "origin = 'SCRAPED'" in sql[purge] and "last_seen_run_id <> " in sql[purge]
    params = next(p for s, p in connection.calls if s.startswith('INSERT INTO "enrichment".product_image ('))
    assert len(params[0]) == len(sql[upsert_image].split("VALUES (")[1].split(")")[0].split(","))


def test_the_loader_never_loads_candidate_rows_and_is_a_noop_without_images():
    from brickfill.lakebase_load import LoadContext
    from brickfill.lakebase_load_images import load_images

    connection = FakeConnection()
    context = LoadContext(namespace="`c`.`s`", schema='"enrichment"', run_id=RUN, scope="run")
    counts = load_images(
        connection, context, reader=_ddl_mock([_delta_image(status="CANDIDATE", image_id="u" * 32)], [])
    )
    assert counts == {"product_image": 0, "product_image_set": 0}
    assert not any(s.startswith("DELETE") for s in connection.sql())  # no marker moved: nothing is superseded
    # a run that enriched nothing has no run_id: nothing to read, the Delta tables are not even asked
    nothing = load_images(
        FakeConnection(),
        LoadContext(namespace="`c`.`s`", schema='"enrichment"', run_id="", scope="run"),
        reader=lambda *_: pytest.fail("read Delta for an empty run"),
    )
    assert nothing == {"product_image": 0, "product_image_set": 0}


def test_the_loader_keeps_uploads_and_replaces_scraped_rows_on_postgres():
    from brickfill.lakebase_load import LoadContext
    from brickfill.lakebase_load_images import ddl_statements, load_images

    with pg_support.database() as (connection, schemas):
        results = f'"{schemas.results}"'
        for statement in ddl_statements(results):
            connection.execute(statement)
        first, second = "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"
        old = _delta_image(image_id="1" * 32, run_id=first)
        kept_upload = _delta_image(image_id="2" * 32, run_id=first, origin="UPLOADED", source_url=None)
        carried = _delta_image(image_id="3" * 32, run_id=first)
        context = lambda run: LoadContext(namespace="`c`.`s`", schema=results, run_id=run, scope="run")
        load_images(
            connection,
            context(first),
            reader=_ddl_mock([old, kept_upload, carried], [_delta_set(run_id=first)]),
        )
        # the second run finds the same photo again ("3"), not the first one ("1"); the upload persists
        fresh = _delta_image(image_id="4" * 32, run_id=second)
        again = _delta_image(image_id="3" * 32, run_id=second, proposed_position=2)
        for _ in range(2):  # idempotent
            load_images(connection, context(second), reader=_ddl_mock([fresh, again], [_delta_set(run_id=second)]))
        rows = dict(
            connection.execute(f"SELECT image_id, last_seen_run_id FROM {results}.product_image ORDER BY 1").fetchall()
        )
        assert rows == {"2" * 32: first, "3" * 32: second, "4" * 32: second}
        (run_id,) = connection.execute(f"SELECT run_id FROM {results}.product_image_set").fetchone()
        assert run_id == second


# --- the bundle --------------------------------------------------------------------------------------------------


def _job(name: str) -> dict[str, Any]:
    return yaml.safe_load((ROOT / "resources" / name).read_text())


def test_the_enrichment_job_has_an_images_task_and_load_runs_if_one_upstream_succeeded():
    job = _job("enrichment.job.yml")["resources"]["jobs"]["brickfill_enrichment"]
    tasks = {t["task_key"]: t for t in job["tasks"]}
    assert list(tasks) == ["prepare", "enrich", "images", "load_lakebase"]
    images = tasks["images"]
    assert [d["task_key"] for d in images["depends_on"]] == ["enrich"]
    assert images["notebook_task"]["notebook_path"] == "../notebooks/13_images.py"
    parameters = images["notebook_task"]["base_parameters"]
    assert parameters["run_id"] == "{{tasks.enrich.values.run_id}}"
    assert parameters["collect_images"] == "{{job.parameters.collect_images}}"
    assert parameters["mode"] == "run"
    load = tasks["load_lakebase"]
    assert {d["task_key"] for d in load["depends_on"]} == {"enrich", "images"}
    assert load["run_if"] == "AT_LEAST_ONE_SUCCESS"
    assert load["notebook_task"]["base_parameters"]["run_id"] == "{{tasks.enrich.values.run_id}}"
    assert {p["name"] for p in job["parameters"]} >= {"collect_images", "images_model_endpoint"}
    assert "collect_images" in tasks["enrich"]["notebook_task"]["base_parameters"]


def test_the_images_job_runs_the_uploads_mode_only():
    job = _job("images.job.yml")["resources"]["jobs"]["brickfill_images"]
    parameters = {p["name"]: p["default"] for p in job["parameters"]}
    assert parameters["mode"] == "uploads" and parameters["ean"] == ""
    (task,) = job["tasks"]
    assert task["notebook_task"]["notebook_path"] == "../notebooks/13_images.py"
    assert task["notebook_task"]["base_parameters"]["mode"] == "{{job.parameters.mode}}"
    assert job["max_concurrent_runs"] >= 1 and "schedule" not in job


def test_the_published_images_volume_is_protected():
    volume = _job("published_images.volume.yml")["resources"]["volumes"]["brickfill_published_images"]
    assert volume["name"] == "brickfill_published_images" and volume["volume_type"] == "MANAGED"
    assert volume["lifecycle"]["prevent_destroy"] is True


def test_the_images_notebook_exists_and_exits_before_anything_when_collect_images_is_off():
    source = (ROOT / "notebooks" / "13_images.py").read_text()
    assert source.startswith("# Databricks notebook source")
    assert source.index("collect_images") < source.index("brickfill.images")
    assert "dbutils.notebook.exit" in source
