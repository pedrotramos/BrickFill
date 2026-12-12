"""The images task (design §4.10): fetch, measure, dedupe, score, select, normalize, persist.

Pure orchestration over the stages of IMG-1/2/3: the stage modules decide, this module sequences them and writes the
result through an :class:`~brickfill.images.store.ImageStore` (Delta) and an :class:`~brickfill.images.store.ImageArchive`
(the evidence Volume). It never imports the Firecrawl client or collector: downloads go through
``net_guard.fetch_public`` (plain HTTPS to the image host) and the only paid call is the one tool-less vision request per
product, made with a model that passed ``check_vision_model``. If the image CDN refuses a datacenter fetch the candidate
is ``IMG_FETCH_FAILED`` and a human can upload an image; there is no paid fallback in 1.0.

Re-runs are free: a product with a ``product_image_set`` row for the run is skipped before anything is downloaded, files
are write-once, and the set row is written after the image rows (a crash in between repairs itself on the next run).
Failures are data: an image that cannot be fetched or decoded becomes a row with a code, never an exception, and a product
whose scoring failed gets ``IMG_VISION_FAILED`` on every image (CHECK, never auto-selected).
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any

from brickfill.images import fetch as fetch_module
from brickfill.images.fetch import FetchOutcome
from brickfill.images.measure import ImageRejected, find_duplicates, measure_image, size_gate
from brickfill.images.models import Measured
from brickfill.images.normalize import Normalized, NormalizeSettings, normalize_image
from brickfill.images.select import DEFAULT_ALLOWED_ROLES, Entry, SelectRules, product_colour, select_set, verdict_for
from brickfill.images.store import (
    CONTENT_ID_PATTERN,
    PIPELINE_VERSION,
    ImageArchive,
    ImageStore,
    blank_image_row,
    image_id_for,
    url_image_id,
    valid_ean,
)
from brickfill.images.vision import CheckedModel, ProductFacts, ProductVision, VisionImage, VisionUsage, score_images
from brickfill.quality import IMAGE_ISSUE_CODES, MeasuredImage, image_issue_rows, rescored_row

log = logging.getLogger(__name__)

IMG_FETCH_BLOCKED = "IMG_FETCH_BLOCKED"
IMG_FETCH_FAILED = "IMG_FETCH_FAILED"
IMG_TOO_LARGE = "IMG_TOO_LARGE"
IMG_NOT_IMAGE = "IMG_NOT_IMAGE"
IMG_DECODE_FAILED = "IMG_DECODE_FAILED"
IMG_TOO_SMALL = "IMG_TOO_SMALL"
IMG_DUPLICATE = "IMG_DUPLICATE"
IMG_VISION_FAILED = "IMG_VISION_FAILED"
POOR_CODES = frozenset(
    {
        "IMG_TOO_SMALL",
        "IMG_DUPLICATE",
        "IMG_WATERMARK",
        "IMG_WRONG_PRODUCT",
        "IMG_ROLE_EXCLUDED",
        "IMG_MULTIPLE_PRODUCTS",
    }
)
# the address, scheme, port or host the guard refuses: policy, never retried
_BLOCKED = re.compile(
    r"^(Download only|Credentials|Whitespace|Backslashes|Only ASCII|Invalid address|Invalid redirect|Zone identifiers|"
    r"Host is not|Host resolves to a non-public|Redirect without)"
)
_EXTENSIONS = {"jpeg": "jpg", "png": "png", "webp": "webp"}
MANUAL_PREFIX = "manual"

Fetcher = Callable[..., Awaitable[list[FetchOutcome]]]


@dataclass(frozen=True)
class ImageSettings:
    """The ``images.*`` rules the task reads (design §4.11; defaults are the neutral e-commerce values).

    ``enabled`` is the ``collect_images`` job parameter: off, the task returns before touching anything.
    """

    enabled: bool = True
    max_candidates: int = 12
    reject_below: int = 600
    min_side: int = 1000
    min_sharpness: float = 20.0
    canvas: int = 2000
    fill_ratio: float = 0.85
    background: str = "#FFFFFF"
    allow_non_white: bool = False
    format: str = "jpeg"
    max_images: int = 5
    min_consistency: int = 80
    allowed_roles: tuple[str, ...] = DEFAULT_ALLOWED_ROLES
    timeout_seconds: float = 90.0

    @classmethod
    def from_rules(cls, rules: Any, *, enabled: bool = True, timeout_seconds: float = 90.0) -> ImageSettings:
        """The settings a product's ``images.*`` rules (``ContentProfile.images``) give.

        ``enabled`` is the ``collect_images`` job parameter and ``timeout_seconds`` a per-product cap of the task: neither
        is turned off or changed by a rule (the ``images_enabled`` rule is only the default of the parameter).
        """
        return cls(
            enabled=enabled,
            max_candidates=rules.max_candidates,
            reject_below=rules.reject_below,
            min_side=rules.min_side,
            min_sharpness=float(rules.min_sharpness),
            canvas=rules.canvas,
            fill_ratio=rules.fill_percent / 100,
            background=rules.background,
            allow_non_white=rules.allow_non_white,
            format=rules.format,
            max_images=rules.max_images,
            min_consistency=rules.min_consistency,
            allowed_roles=tuple(rules.allowed_roles),
            timeout_seconds=timeout_seconds,
        )

    def select_rules(self) -> SelectRules:
        return SelectRules(
            reject_below=self.reject_below,
            min_side=self.min_side,
            min_sharpness=self.min_sharpness,
            max_images=self.max_images,
            min_consistency=self.min_consistency,
            allowed_roles=self.allowed_roles,
            allow_non_white=self.allow_non_white,
        )

    def normalize_settings(self) -> NormalizeSettings:
        return NormalizeSettings(
            canvas=self.canvas,
            fill_ratio=self.fill_ratio,
            background=self.background,
            allow_non_white=self.allow_non_white,
            format=self.format,
        )


@dataclass(frozen=True)
class ProductInput:
    """One product of the run: the verified facts the model compares the photos with, and (to measure the ``IMAGE_*``
    issues against the product's rules) its effective rules."""

    ean: str
    facts: ProductFacts = field(default_factory=ProductFacts)
    rules: Any = None  # EffectiveRules; None: no validation issues are appended


@dataclass(frozen=True)
class Upload:
    """A human upload the app stored on the manual Volume (``manual/<ean>/images/<sha256>.<ext>``)."""

    ean: str
    image_id: str
    original_path: str


@dataclass
class RunReport:
    products: int = 0  # products processed in this call
    images: int = 0  # rows written for them
    files: int = 0  # files newly written to the archive
    no_candidates: list[str] = field(default_factory=list)
    rejected_products: list[str] = field(default_factory=list)  # an EAN that cannot be a path segment
    already_done: list[str] = field(default_factory=list)
    skipped: str | None = None
    usage: VisionUsage = field(default_factory=VisionUsage)


def _run_async(coroutine: Any) -> Any:
    """Run async work from plain Python and from Databricks' IPython runtime (which already has a loop)."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coroutine)
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="brickfill-images") as executor:
        return executor.submit(asyncio.run, coroutine).result()


def fetch_error_code(outcome: FetchOutcome) -> str:
    """The failure code of a download that did not succeed (the reasons are ``net_guard``'s fixed messages)."""
    reason = outcome.reason or ""
    if _BLOCKED.match(reason):
        return IMG_FETCH_BLOCKED
    if "size limit" in reason:
        return IMG_TOO_LARGE
    if "allowed content type" in reason:
        return IMG_NOT_IMAGE
    return IMG_FETCH_FAILED


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


@dataclass
class _Item:
    """A downloaded candidate on its way through the stages."""

    candidate: dict[str, Any]
    content: bytes
    measured: Measured
    image_id: str
    normalized: Normalized | None = None
    outcome: str | None = None  # AUTO_REJECTED reason decided before the model
    duplicate_of: str | None = None
    tied_with: str | None = None  # a near duplicate of the same resolution: which one stays is decided after scoring
    row_id: str = ""  # the id written to the row (a content id unless it duplicates earlier bytes)


class ImagePipeline:
    def __init__(
        self,
        store: ImageStore,
        archive: ImageArchive,
        settings: ImageSettings,
        *,
        model: CheckedModel | None = None,
        fetch: Fetcher | None = None,
        now: Callable[[], datetime],
        progress: Callable[[str, str], None] | None = None,
    ) -> None:
        self.store = store
        self.archive = archive
        self.settings = settings
        self.model = model
        self.fetch = fetch
        self.now = now
        self.progress = progress
        self._rules = settings.select_rules()
        self._normalize = settings.normalize_settings()
        self._written = 0

    # -- scraped candidates ---------------------------------------------------------------------------------------

    def run(self, run_id: str, products: Sequence[ProductInput]) -> RunReport:
        report = RunReport()
        if not self.settings.enabled:
            report.skipped = "COLLECT_IMAGES_OFF"
            return report
        valid: list[ProductInput] = []
        for product in products:
            if valid_ean(product.ean):
                valid.append(product)
            else:
                report.rejected_products.append(product.ean)
        pending = self.store.pending(run_id, [p.ean for p in valid])
        for product in valid:
            if product.ean not in pending:
                report.already_done.append(product.ean)
                continue
            self._product(run_id, product, pending[product.ean], report)
        return report

    def _report_stage(self, ean: str) -> None:
        if self.progress is None:
            return
        try:
            self.progress(ean, "IMAGES")
        except Exception as exc:  # noqa: BLE001 - progress is best effort, never a reason to lose the product
            log.warning("progress of %s not written: %s", ean, type(exc).__name__)

    def _product(self, run_id: str, product: ProductInput, candidates: list[dict[str, Any]], report: RunReport) -> None:
        """One product, with the ``images.*`` rules of its category when it has any (the task's settings otherwise)."""
        saved = (self.settings, self._rules, self._normalize)
        if product.rules is not None:
            self.settings = ImageSettings.from_rules(
                product.rules.profile.images, enabled=saved[0].enabled, timeout_seconds=saved[0].timeout_seconds
            )
            self._rules, self._normalize = self.settings.select_rules(), self.settings.normalize_settings()
        try:
            self._process(run_id, product, candidates, report)
        finally:
            self.settings, self._rules, self._normalize = saved

    def _process(self, run_id: str, product: ProductInput, candidates: list[dict[str, Any]], report: RunReport) -> None:
        ean, now = product.ean, self.now()
        # the validated EAN is the only one that reaches a path; a row without a URL is not a candidate
        candidates = [{**c, "ean": ean} for c in candidates if isinstance(c.get("source_url"), str) and c["source_url"]]
        self._report_stage(ean)
        report.products += 1
        if not candidates:
            report.no_candidates.append(ean)
            self._finish(run_id, product, [], [], self._set_row(run_id, ean, now, 0, 0, [], {}), now, report)
            return

        rows: list[dict[str, Any]] = []
        items = self._download(candidates, rows, run_id, now)
        scores = self._score(product, [i for i in items if i.outcome is None], report)
        self._resolve_ties(items, scores)
        survivors = [i for i in items if i.outcome is None]
        for item in survivors:
            self._normalize_item(item)
        entries = [
            Entry(
                image_id=i.row_id,
                measured=i.measured,
                score=scores.scores.get(i.row_id),
                source_tier=i.candidate.get("source_tier"),
                product_lab=product_colour(i.content),
            )
            for i in survivors
            if i.normalized is not None
        ]
        selection = select_set(entries, self._rules) if entries else None
        by_id = {i.row_id: i for i in survivors}
        selected = list(selection.selected) if selection else []
        for item in items:
            if item.outcome is not None:
                rows.append(self._rejected_row(item, run_id, now))
            elif item.normalized is not None and selection is not None:
                rows.append(self._scored_row(item, selection, selected, scores, run_id, now, report))
        proposed = [by_id[i] for i in selected]
        outliers = [{"image_id": k, "reason": v} for k, v in (selection.outliers.items() if selection else [])]
        image_set = self._set_row(
            run_id,
            ean,
            now,
            selection.consistency if selection else 0,
            len(selected),
            outliers,
            selection.rules if selection else self._rules.as_dict(),
        )
        report.files = self._written
        report.usage = report.usage.plus(scores.usage)
        measured = [
            MeasuredImage(
                i.measured.width, i.measured.height, i.measured.background_uniform, i.measured.background_lightness
            )
            for i in proposed
        ]
        self._finish(run_id, product, rows, measured, image_set, now, report)

    def _finish(
        self,
        run_id: str,
        product: ProductInput,
        rows: list[dict[str, Any]],
        measured: list[MeasuredImage],
        image_set: dict[str, Any],
        now: datetime,
        report: RunReport,
    ) -> None:
        """The product's writes, the marker last: image rows, the measured issues, the rescored result, the set row.

        Each write is skipped when its rows are already there, so a task killed between two of them finds the product
        still pending (no marker), repeats only what is missing and ends with one copy of everything.
        """
        ean, store = product.ean, self.store
        if rows and not store.has_outcome(run_id, ean):
            store.append_images(rows)
            report.images += len(rows)
        if product.rules is not None:
            stored = store.issue_rows(run_id, ean)
            if not any(r["issue_code"] in IMAGE_ISSUE_CODES for r in stored):
                fresh = image_issue_rows(ean, run_id, product.rules, measured, now=now)
                if fresh:
                    store.append_issues(fresh)
                    stored = [*stored, *fresh]
            # the score and the status stored by the enrich task did not know the image issues: version the result
            enrichment = store.enrichment_row(run_id, ean)
            corrected = rescored_row(enrichment, stored) if enrichment else None
            if corrected is not None:
                store.append_enrichment(corrected)
        store.append_set(image_set)

    # -- download, measure, dedupe ----------------------------------------------------------------------------------

    def _fetch_all(self, urls: list[str]) -> list[FetchOutcome]:
        fetch = self.fetch or fetch_module.fetch_many
        return _run_async(fetch(urls, budget_seconds=self.settings.timeout_seconds))

    def _download(self, candidates: list[dict[str, Any]], rows: list[dict[str, Any]], run_id: str, now: datetime):
        outcomes = self._fetch_all([c["source_url"] for c in candidates])
        items: list[_Item] = []
        seen: dict[str, str] = {}  # sha256 -> the id kept for those bytes
        for candidate, outcome in zip(candidates, outcomes, strict=True):
            if not outcome.ok:
                rows.append(self._failed_row(candidate, run_id, now, "FETCH_FAILED", fetch_error_code(outcome)))
                continue
            content = outcome.content or b""
            try:
                measured = measure_image(content)
            except ImageRejected:
                rows.append(self._failed_row(candidate, run_id, now, "FAILED", IMG_DECODE_FAILED))
                continue
            except Exception as exc:  # noqa: BLE001 - hostile bytes must never end the product
                log.warning("%s: %s", IMG_DECODE_FAILED, type(exc).__name__)
                rows.append(self._failed_row(candidate, run_id, now, "FAILED", IMG_DECODE_FAILED))
                continue
            image_id = image_id_for(content)
            item = _Item(candidate, content, measured, image_id, row_id=image_id)
            if measured.sha256 in seen:  # the same bytes again under another URL: another key, rejected as a duplicate
                item.row_id = url_image_id(candidate["source_url"])
                item.outcome, item.duplicate_of = IMG_DUPLICATE, seen[measured.sha256]
            else:
                seen[measured.sha256] = image_id
                if size_gate(measured, self.settings.reject_below, self.settings.min_side) == IMG_TOO_SMALL:
                    item.outcome = IMG_TOO_SMALL
            items.append(item)
        live = [(i.row_id, i.measured) for i in items if i.outcome is None]
        by_id = {i.row_id: i for i in items}
        for duplicate, kept in find_duplicates(live).items():
            item, keeper = by_id[duplicate], by_id[kept]
            if item.measured.width * item.measured.height == keeper.measured.width * keeper.measured.height:
                # the same resolution (a watermarked copy, another crop): only the model can tell which is the keeper
                item.tied_with = kept
            else:
                item.outcome, item.duplicate_of = IMG_DUPLICATE, kept
        return items

    def _resolve_ties(self, items: list[_Item], scores: ProductVision) -> None:
        """Of near duplicates of the same resolution (a watermarked copy, another crop) keep the one that is not
        rejected on its own merits, and point the smaller copies at that survivor."""
        by_id = {i.row_id: i for i in items}

        def poor(candidate: _Item) -> bool:
            entry = Entry(candidate.row_id, candidate.measured, scores.scores.get(candidate.row_id))
            return verdict_for(entry, self._rules).verdict == "POOR"

        for item in items:
            if item.tied_with is None or item.outcome is not None:
                continue
            keeper = by_id[item.tied_with]
            if keeper.outcome is None and not poor(item) and not poor(keeper):
                item.outcome, item.duplicate_of = IMG_DUPLICATE, keeper.row_id
        for item in items:  # a smaller copy of a group whose keeper was rejected: name a member that stays
            if item.outcome != IMG_DUPLICATE or item.duplicate_of not in by_id:
                continue
            keeper = by_id[item.duplicate_of]
            group = [keeper, *(i for i in items if i.tied_with == keeper.row_id)]
            if keeper.tied_with is not None:
                group.append(by_id[keeper.tied_with])
            alive = [i for i in group if i.outcome is None and not poor(i)]
            if alive and keeper not in alive:
                item.duplicate_of = alive[0].row_id

    # -- score ------------------------------------------------------------------------------------------------------

    def _score(self, product: ProductInput, items: list[_Item], report: RunReport) -> ProductVision:
        if not items:
            return ProductVision()
        if self.model is None:
            return ProductVision(failed={i.row_id: IMG_VISION_FAILED for i in items})
        try:
            return score_images(self.model, product.facts, [VisionImage(i.row_id, i.content) for i in items])
        except Exception as exc:  # noqa: BLE001 - never raises for a failed call, but a bug must not lose the product
            log.warning("%s: %s", IMG_VISION_FAILED, type(exc).__name__)
            return ProductVision(failed={i.row_id: IMG_VISION_FAILED for i in items})

    # -- normalize, write files -------------------------------------------------------------------------------------

    def _normalize_item(self, item: _Item) -> None:
        try:
            item.normalized = normalize_image(item.content, self._normalize)
        except Exception as exc:  # noqa: BLE001 - becomes a FAILED row through _rejected_row
            log.warning("%s: %s", IMG_DECODE_FAILED, type(exc).__name__)
            item.outcome = IMG_DECODE_FAILED

    def _write_files(self, ean: str, item: _Item, *, normalized: bool) -> dict[str, str | None]:
        base = f"images/{ean}/{item.row_id}"
        original = f"{base}/original.{_EXTENSIONS.get(item.measured.format, 'bin')}"
        paths: dict[str, str | None] = {
            "original_path": original,
            "normalized_path": None,
            "preview_path": None,
            "thumb_path": None,
        }
        self._written += self.archive.write_once(original, item.content)
        if item.normalized is not None:
            ext = item.normalized.extension
            paths["preview_path"], paths["thumb_path"] = f"{base}/preview.{ext}", f"{base}/thumb.{ext}"
            self._written += self.archive.write_once(paths["preview_path"], item.normalized.preview)
            self._written += self.archive.write_once(paths["thumb_path"], item.normalized.thumb)
            if normalized:
                paths["normalized_path"] = f"{base}/normalized.{ext}"
                self._written += self.archive.write_once(paths["normalized_path"], item.normalized.normalized)
        return paths

    # -- rows -------------------------------------------------------------------------------------------------------

    def _base_row(self, candidate: dict[str, Any], run_id: str, now: datetime) -> dict[str, Any]:
        row = blank_image_row()
        for key in (
            "ean",
            "source_url",
            "source_host",
            "page_url",
            "page_title",
            "source_tier",
            "capture_id",
            "captured_at",
            "discovery",
            "alt",
        ):
            row[key] = candidate.get(key)
        row.update(
            origin="SCRAPED",
            run_id=run_id,
            candidate_id=candidate.get("candidate_id") or url_image_id(candidate["source_url"]),
            created_at=now,
            pipeline_version=PIPELINE_VERSION,
            verdict_reasons=[],
            treatments=[],
        )
        return row

    def _failed_row(
        self,
        candidate: dict[str, Any],
        run_id: str,
        now: datetime,
        status: str,
        code: str,
        image_id: str | None = None,
    ) -> dict[str, Any]:
        row = self._base_row(candidate, run_id, now)
        row.update(image_id=image_id or url_image_id(candidate["source_url"]), status=status, error_code=code)
        return row

    def _measured_fields(self, item: _Item) -> dict[str, Any]:
        m = item.measured
        return {
            "width": m.width,
            "height": m.height,
            "bytes": m.bytes,
            "format": m.format,
            "sha256": m.sha256,
            "dhash": m.dhash,
            "metrics": _json(
                {
                    "sharpness": round(m.sharpness, 3),
                    "background_uniform": m.background_uniform,
                    "background_lightness": round(m.background_lightness, 2),
                    "fill_ratio": round(m.fill_ratio, 4),
                    "centered": m.centered,
                    "has_foreground": m.has_foreground,
                    "upscale_factor": round(item.normalized.upscale_factor, 3) if item.normalized else None,
                }
            ),
        }

    def _rejected_row(self, item: _Item, run_id: str, now: datetime) -> dict[str, Any]:
        """Rejected before the model (too small, duplicate): the original is kept, nothing else is produced."""
        row = self._base_row(item.candidate, run_id, now)
        paths = self._write_files(item.candidate["ean"], item, normalized=False)
        row.update(
            image_id=item.row_id,
            status="AUTO_REJECTED" if item.outcome != IMG_DECODE_FAILED else "FAILED",
            auto_reject_reason=item.outcome if item.outcome != IMG_DECODE_FAILED else None,
            error_code=IMG_DECODE_FAILED if item.outcome == IMG_DECODE_FAILED else None,
            duplicate_of=item.duplicate_of,
            verdict="POOR",
            verdict_reasons=[item.outcome] if item.outcome else [],
            proposed_selected=False,
            **self._measured_fields(item),
            **paths,
        )
        return row

    def _scored_row(
        self,
        item: _Item,
        selection: Any,
        selected: list[str],
        scores: ProductVision,
        run_id: str,
        now: datetime,
        report: RunReport,
    ) -> dict[str, Any]:
        verdict = selection.verdicts[item.row_id]
        reasons = list(verdict.reasons)
        label = verdict.verdict
        assert item.normalized is not None
        extra = [flag for flag in item.normalized.flags if flag not in reasons]
        if extra:
            reasons = sorted([*reasons, *extra])
            if label == "GOOD":
                label = "CHECK"
        poor = label == "POOR"
        score = scores.scores.get(item.row_id)
        vision = None
        if score is not None:
            vision = _json(
                {**score.model_dump(mode="json"), "endpoint": scores.endpoint, "parse_mode": scores.parse_mode}
            )
        position = selected.index(item.row_id) + 1 if item.row_id in selected else None
        paths = self._write_files(item.candidate["ean"], item, normalized=not poor)
        row = self._base_row(item.candidate, run_id, now)
        row.update(
            image_id=item.row_id,
            status="AUTO_REJECTED" if poor else "NORMALIZED",
            auto_reject_reason=next((c for c in reasons if c in POOR_CODES), None) if poor else None,
            verdict=label,
            verdict_reasons=reasons,
            outlier_reason=verdict.outlier_reason,
            proposed_selected=position is not None,
            proposed_position=position,
            treatments=list(item.normalized.treatments),
            vision=vision,
            **self._measured_fields(item),
            **paths,
        )
        return row

    def _set_row(
        self,
        run_id: str,
        ean: str,
        now: datetime,
        score: int,
        selected: int,
        outliers: list[dict[str, str]],
        rules: dict,
    ) -> dict[str, Any]:
        return {
            "ean": ean,
            "run_id": run_id,
            "consistency_score": int(score),
            "selected_count": int(selected),
            "outliers_json": _json(outliers),
            "rules_json": _json(rules),
            "pipeline_version": PIPELINE_VERSION,
            "created_at": now,
        }

    # -- human uploads: no network, no model ------------------------------------------------------------------------

    def run_uploads(self, run_id: str, uploads: Sequence[Upload], read: Callable[[str], bytes]) -> RunReport:
        """Normalize what reviewers uploaded: the same guarded decode, measure and normalize, nothing else.

        ``read(original_path)`` returns the stored original. The path must be the one the app writes
        (``manual/<ean>/images/...``) and the bytes must hash to the claimed ``image_id``; anything else is a ``FAILED``
        row, never an exception and never a file outside the image layout.
        """
        report = RunReport()
        now = self.now()
        for upload in uploads:
            if not valid_ean(upload.ean):
                report.rejected_products.append(upload.ean)
                continue
            image_id = upload.image_id if CONTENT_ID_PATTERN.fullmatch(upload.image_id or "") else None
            if image_id and self.store.has_image(upload.ean, image_id, "UPLOADED"):
                continue
            row = self._upload_row(run_id, upload, image_id, read, now)
            self.store.append_images([row])
            report.images += 1
        report.files = self._written
        return report

    def _upload_row(
        self, run_id: str, upload: Upload, image_id: str | None, read: Callable[[str], bytes], now: datetime
    ) -> dict[str, Any]:
        candidate = {"ean": upload.ean, "source_url": upload.original_path}
        row = self._base_row(candidate, run_id, now)
        row.update(
            origin="UPLOADED",
            source_url=None,
            candidate_id=image_id or url_image_id(upload.original_path),
            image_id=image_id or url_image_id(upload.original_path),
        )
        failed = {**row, "status": "FAILED", "error_code": IMG_DECODE_FAILED}
        parts = upload.original_path.split("/")
        expected = [MANUAL_PREFIX, upload.ean, "images"]
        if image_id is None or len(parts) != 4 or parts[:3] != expected or parts[3] in ("", ".", ".."):
            return failed
        try:
            content = read(upload.original_path)
            if image_id_for(content) != image_id:
                return failed
            measured = measure_image(content)
            item = _Item(candidate, content, measured, image_id, row_id=image_id)
            item.normalized = normalize_image(content, self._normalize)
        except Exception as exc:  # noqa: BLE001 - unreadable or hostile bytes: a failed row, not a failed task
            log.warning("%s: %s", IMG_DECODE_FAILED, type(exc).__name__)
            return failed
        verdict = verdict_for(Entry(image_id, measured, None), self._rules)
        reasons = sorted({*(c for c in verdict.reasons if c != IMG_VISION_FAILED), *item.normalized.flags})
        label = "POOR" if any(c in POOR_CODES for c in reasons) else "CHECK" if reasons else "GOOD"
        poor = label == "POOR"
        paths = self._write_files(upload.ean, item, normalized=not poor)
        row.update(
            status="AUTO_REJECTED" if poor else "NORMALIZED",
            auto_reject_reason=next((c for c in reasons if c in POOR_CODES), None) if poor else None,
            verdict=label,
            verdict_reasons=reasons,
            proposed_selected=False,  # the reviewer decides what an upload does to the set
            treatments=list(item.normalized.treatments),
            **self._measured_fields(item),
            **paths,
        )
        return row


def with_enabled(settings: ImageSettings, enabled: bool) -> ImageSettings:
    return replace(settings, enabled=enabled)
