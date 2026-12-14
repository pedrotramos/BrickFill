"""Verdict, set selection and set consistency (IMG-3, design §4.10). Pure and deterministic: no model, no network.

Inputs are the deterministic measurements (``measure.py``) and the closed fields the vision call returned
(``vision.ImageScore``). The verdict logic reads **only** enums, booleans and numbers: the model's free text is never
looked at, so a prompt injection hidden in an image can at worst make its own image fail validation (CHECK).
Reasons are ``IMG_*`` codes, never prose.

Verdict (per image)
    POOR (auto-reject): short side < ``reject_below`` (IMG_TOO_SMALL); duplicate (IMG_DUPLICATE); watermark or text
    overlay >= ``watermark_poor`` (IMG_WATERMARK); identity NO (IMG_WRONG_PRODUCT); role not allowed
    (IMG_ROLE_EXCLUDED); several products (IMG_MULTIPLE_PRODUCTS).
    CHECK: short side < ``min_side`` (IMG_LOW_RESOLUTION); sharpness < ``min_sharpness`` (IMG_LOW_SHARPNESS); the
    background cannot be normalized, measured or seen by the model (IMG_BG_NOT_NORMALIZABLE); identity UNCLEAR/LIKELY
    (IMG_IDENTITY_UNCLEAR); colour differs (IMG_COLOR_MISMATCH); fill ratio outside ``fill_min``..``fill_max`` or no
    foreground (IMG_FRAMING); watermark confidence in ``watermark_check``..``watermark_poor`` (IMG_WATERMARK_SUSPECTED);
    vision failed (IMG_VISION_FAILED, never auto-selected). Otherwise GOOD.

Set selection (a proposal; a human confirms it)
    Non-POOR images with a vision score, sorted by (GOOD before CHECK, role FRONT > BACK > SIDE > ANGLE > DETAIL >
    IN_USE, source tier, resolution, id); greedy add while ``count < max_images`` and the set's consistency stays >=
    ``min_consistency``; at most one IN_USE; the first candidate is always accepted (a set of one has nothing to be
    inconsistent with); the first GOOD FRONT is the cover and goes first.

Consistency (set level, 0..100) = 100 - sum of penalties over the selected images. The thresholds below are starting
values tuned on the IMG-2 synthetic fixtures (``tests/fixtures/images/generated.py``: the uniform fixture set scores
100, a set mixing off-white, busy, small-in-frame and render fixtures scores below 80):

    ============  =====================================================================  =========================
    category      penalty                                                                outlier image
    ============  =====================================================================  =========================
    BACKGROUND    25 if an original has a non-normalizable background (not a light,     the offending images
                  uniform ring), or is off-white (L* < ``bg_white_min``) in a set that
                  also holds white originals; none when ``allow_non_white``
    FRAMING       population std of fill ratio > ``fill_std_max`` (0.08): 10, rising     |fill - median| > 0.08
                  to 20 at std 0.16
    LIGHTING      15 if the std of background L* > ``lightness_std_max`` (10 units);     |L* - median| > 10, or
                  plus 15 if a product-region colour is more than ``delta_e_max`` (12)   delta E > 12
                  (CIE76) from the set median
    STYLE         25 if PHOTO is mixed with RENDER/ILLUSTRATION                          the minority style
    ============  =====================================================================  =========================

LIGHTING ignores images whose background ring is not uniform (BACKGROUND already charges them).
Each image's ``outlier_reason`` is the category it contributes most to (ties: BACKGROUND, FRAMING, LIGHTING, STYLE).
Normalization makes canvas, aspect, background and format identical by construction; this score measures what it
cannot fix.
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass, replace
from typing import Any

from PIL import ImageChops, ImageStat

from brickfill.images.measure import BG_LIGHT_MIN, analyze_background, decode_image
from brickfill.images.models import Measured, Verdict
from brickfill.images.vision import ImageScore

GOOD, CHECK, POOR = "GOOD", "CHECK", "POOR"
ROLE_PRIORITY = {"FRONT": 0, "BACK": 1, "SIDE": 2, "ANGLE": 3, "DETAIL": 4, "IN_USE": 5}
DEFAULT_ALLOWED_ROLES = ("FRONT", "BACK", "SIDE", "ANGLE", "DETAIL", "IN_USE")
CATEGORIES = ("BACKGROUND", "FRAMING", "LIGHTING", "STYLE")  # also the tie-break order
BACKGROUND_PENALTY = 25.0
STYLE_PENALTY = 25.0
LIGHTING_PENALTY = 15.0
COLOUR_PENALTY = 15.0
FRAMING_MIN_PENALTY = 10.0
FRAMING_MAX_PENALTY = 20.0
FRAMING_FULL_AT = 2.0  # std as a multiple of the threshold at which the framing penalty reaches its maximum
_UNKNOWN_TIER = 1_000_000


@dataclass(frozen=True)
class SelectRules:
    """The ``images.*`` rules this stage reads (design §4.11) and the tuned consistency thresholds."""

    reject_below: int = 600
    min_side: int = 1000
    min_sharpness: float = (
        20.0  # Laplacian variance on the 512 px copy: fixtures blur 0.2, white-on-white 43, sharp 90+
    )
    fill_min: float = 0.45
    fill_max: float = 0.95
    watermark_poor: float = 0.6
    watermark_check: float = 0.3
    max_images: int = 5
    min_consistency: int = 80
    allowed_roles: tuple[str, ...] = DEFAULT_ALLOWED_ROLES
    allow_non_white: bool = False
    bg_white_min: float = 97.0  # L* from which a background counts as white (fixtures: white 100, off-white 95.2)
    fill_std_max: float = 0.08
    lightness_std_max: float = 10.0
    delta_e_max: float = 12.0

    def __post_init__(self) -> None:
        if not 0 <= self.reject_below <= self.min_side:
            raise ValueError("reject_below must be between 0 and min_side")
        if not 0 <= self.min_consistency <= 100:
            raise ValueError("min_consistency must be between 0 and 100")
        if not 0.0 <= self.watermark_check <= self.watermark_poor <= 1.0:
            raise ValueError("watermark thresholds must satisfy 0 <= check <= poor <= 1")
        if self.max_images < 0:
            raise ValueError("max_images must not be negative")
        if not 0.0 <= self.fill_min <= self.fill_max <= 1.0:
            raise ValueError("fill band must satisfy 0 <= min <= max <= 1")

    def as_dict(self) -> dict[str, Any]:
        """JSON-able thresholds, stored with the set (``product_image_set.rules_json``)."""
        return {key: list(value) if isinstance(value, tuple) else value for key, value in vars(self).items()}


@dataclass(frozen=True)
class Entry:
    """One candidate as the selection sees it."""

    image_id: str
    measured: Measured
    score: ImageScore | None  # None: the vision call failed for this image
    source_tier: int | None = None  # 1 = most authoritative; None = unknown
    duplicate_of: str | None = None
    product_lab: tuple[float, float, float] | None = None  # CIE Lab of the product region (``product_colour``)


@dataclass(frozen=True)
class Consistency:
    score: int
    penalties: dict[str, float]
    outliers: dict[str, str]  # image_id -> BACKGROUND | FRAMING | LIGHTING | STYLE


@dataclass(frozen=True)
class SetSelection:
    selected: tuple[str, ...]  # proposed order; the first one is position 1
    cover: str | None
    consistency: int
    penalties: dict[str, float]
    outliers: dict[str, str]
    verdicts: dict[str, Verdict]  # every candidate; ``outlier_reason`` only on the selected ones
    rules: dict[str, Any]


# --- verdict -----------------------------------------------------------------------------------------------------


def _light_uniform(m: Measured) -> bool:
    return m.background_uniform and m.background_lightness >= BG_LIGHT_MIN


def verdict_for(entry: Entry, rules: SelectRules) -> Verdict:
    m, score = entry.measured, entry.score
    poor: set[str] = set()
    check: set[str] = set()

    short = min(m.width, m.height)
    if short < rules.reject_below:
        poor.add("IMG_TOO_SMALL")
    elif short < rules.min_side:
        check.add("IMG_LOW_RESOLUTION")
    if entry.duplicate_of:
        poor.add("IMG_DUPLICATE")
    if m.sharpness < rules.min_sharpness:
        check.add("IMG_LOW_SHARPNESS")
    if not m.has_foreground or not rules.fill_min <= m.fill_ratio <= rules.fill_max:
        check.add("IMG_FRAMING")
    if not rules.allow_non_white and not _light_uniform(m):
        check.add("IMG_BG_NOT_NORMALIZABLE")

    if score is None:
        check.add("IMG_VISION_FAILED")
    else:
        flagged = max(score.watermark.effective, score.text_overlay.effective)
        if flagged >= rules.watermark_poor:
            poor.add("IMG_WATERMARK")
        elif flagged >= rules.watermark_check:
            check.add("IMG_WATERMARK_SUSPECTED")
        if score.identity.match == "NO":
            poor.add("IMG_WRONG_PRODUCT")
        elif score.identity.match in ("UNCLEAR", "LIKELY"):
            check.add("IMG_IDENTITY_UNCLEAR")
        if score.identity.color_matches is False:
            check.add("IMG_COLOR_MISMATCH")
        if score.role not in rules.allowed_roles:
            poor.add("IMG_ROLE_EXCLUDED")
        if score.multiple_products:
            poor.add("IMG_MULTIPLE_PRODUCTS")
        if score.background in ("LIFESTYLE", "BUSY") and not rules.allow_non_white:
            check.add("IMG_BG_NOT_NORMALIZABLE")

    codes = tuple(sorted(poor | check))
    return Verdict(POOR if poor else CHECK if check else GOOD, codes)


# --- consistency -------------------------------------------------------------------------------------------------


def _std(values: list[float]) -> float:
    return statistics.pstdev(values) if len(values) > 1 else 0.0


def _delta_e(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
    return sum((x - y) ** 2 for x, y in zip(a, b, strict=True)) ** 0.5


def consistency(entries: list[Entry], rules: SelectRules) -> Consistency:
    """Set consistency per the module docstring. Independent of the order of ``entries``."""
    items = sorted(entries, key=lambda e: e.image_id)
    if not items:
        return Consistency(0, {}, {})
    penalties: dict[str, float] = {}
    shares: dict[str, dict[str, float]] = {item.image_id: {} for item in items}

    def add(category: str, penalty: float, offenders: list[str]) -> None:
        if penalty <= 0 or not offenders:
            return
        penalties[category] = penalties.get(category, 0.0) + penalty
        for image_id in offenders:
            shares[image_id][category] = shares[image_id].get(category, 0.0) + penalty / len(offenders)

    # BACKGROUND: what normalization cannot fix (no flat light ring), and off-white next to white originals
    if not rules.allow_non_white:
        has_white = any(
            _light_uniform(e.measured) and e.measured.background_lightness >= rules.bg_white_min for e in items
        )
        offenders = [
            e.image_id
            for e in items
            if not _light_uniform(e.measured) or (has_white and e.measured.background_lightness < rules.bg_white_min)
        ]
        add("BACKGROUND", BACKGROUND_PENALTY, offenders)

    # FRAMING: spread of the fill ratio
    fills = [e.measured.fill_ratio if e.measured.has_foreground else 0.0 for e in items]
    spread = _std(fills)
    if spread > rules.fill_std_max:
        fraction = min(1.0, (spread - rules.fill_std_max) / (rules.fill_std_max * (FRAMING_FULL_AT - 1.0)))
        median = statistics.median(fills)
        add(
            "FRAMING",
            FRAMING_MIN_PENALTY + (FRAMING_MAX_PENALTY - FRAMING_MIN_PENALTY) * fraction,
            [e.image_id for e, f in zip(items, fills, strict=True) if abs(f - median) > rules.fill_std_max],
        )

    # LIGHTING: background lightness spread, and product colour far from the set's median colour. Images without a
    # uniform background ring are left out: their lightness and "product region" are not meaningful, and BACKGROUND
    # already charges them.
    flat = [e for e in items if e.measured.background_uniform]
    lights = [e.measured.background_lightness for e in flat]
    if _std(lights) > rules.lightness_std_max:
        median = statistics.median(lights)
        add(
            "LIGHTING",
            LIGHTING_PENALTY,
            [e.image_id for e, v in zip(flat, lights, strict=True) if abs(v - median) > rules.lightness_std_max],
        )
    coloured = [e for e in flat if e.product_lab is not None]
    if len(coloured) > 1:
        middle = tuple(statistics.median(e.product_lab[i] for e in coloured) for i in range(3))  # type: ignore[index]
        far = [e.image_id for e in coloured if _delta_e(e.product_lab, middle) > rules.delta_e_max]  # type: ignore[arg-type]
        add("LIGHTING", COLOUR_PENALTY, far)

    # STYLE: photographs mixed with renders or illustrations
    styled = [(e.image_id, e.score.style == "PHOTO") for e in items if e.score is not None]
    photos = [i for i, is_photo in styled if is_photo]
    others = [i for i, is_photo in styled if not is_photo]
    if photos and others:
        add("STYLE", STYLE_PENALTY, photos if len(photos) < len(others) else others)

    total = min(100.0, sum(penalties.values()))
    outliers: dict[str, str] = {}
    for image_id, by_category in shares.items():
        if by_category:
            outliers[image_id] = max(CATEGORIES, key=lambda c: (by_category.get(c, 0.0), -CATEGORIES.index(c)))
    return Consistency(
        score=round(100.0 - total),
        penalties={c: round(p, 2) for c, p in sorted(penalties.items())},
        outliers=outliers,
    )


# --- colour of the product region ---------------------------------------------------------------------------------


def _lab(rgb: tuple[float, float, float]) -> tuple[float, float, float]:
    def lin(c: float) -> float:
        v = c / 255
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    r, g, b = (lin(c) for c in rgb)
    x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883

    def f(t: float) -> float:
        return t ** (1 / 3) if t > 216 / 24389 else (24389 / 27 * t + 16) / 116

    fx, fy, fz = f(x), f(y), f(z)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def product_colour(content: bytes) -> tuple[float, float, float] | None:
    """Mean CIE Lab of the product region (everything the border-connected background is not); None when unknown."""
    try:
        background = analyze_background(decode_image(content).image)
        if background.box is None:
            return None
        mask = ImageChops.invert(background.connected)
        if mask.getbbox() is None:
            return None
        mean = ImageStat.Stat(background.small, mask).mean
    except Exception:  # noqa: BLE001 - undecodable bytes simply have no colour
        return None
    lab = _lab((mean[0], mean[1], mean[2]))
    return round(lab[0], 3), round(lab[1], 3), round(lab[2], 3)


# --- set selection -----------------------------------------------------------------------------------------------


def _order(entry: Entry, verdict: Verdict) -> tuple[Any, ...]:
    role = entry.score.role if entry.score else "OTHER"
    tier = entry.source_tier if entry.source_tier is not None else _UNKNOWN_TIER
    return (
        0 if verdict.verdict == GOOD else 1,
        ROLE_PRIORITY.get(role, len(ROLE_PRIORITY)),
        tier,
        -(entry.measured.width * entry.measured.height),
        entry.image_id,
    )


def select_set(entries: list[Entry], rules: SelectRules) -> SetSelection:
    """The deterministic proposal: verdicts, the ordered selection, the cover and the set's consistency."""
    ids = [e.image_id for e in entries]
    if len(set(ids)) != len(ids):
        raise ValueError("image ids must be unique")
    verdicts = {e.image_id: verdict_for(e, rules) for e in entries}
    candidates = sorted(
        (e for e in entries if verdicts[e.image_id].verdict != POOR and e.score is not None),
        key=lambda e: _order(e, verdicts[e.image_id]),
    )
    chosen: list[Entry] = []
    has_in_use = False
    for candidate in candidates:
        if len(chosen) >= rules.max_images:
            break
        in_use = candidate.score is not None and candidate.score.role == "IN_USE"
        if in_use and has_in_use:
            continue
        if chosen and consistency([*chosen, candidate], rules).score < rules.min_consistency:
            continue
        chosen.append(candidate)
        has_in_use = has_in_use or in_use

    cover = next(
        (e.image_id for e in chosen if verdicts[e.image_id].verdict == GOOD and e.score and e.score.role == "FRONT"),
        None,
    )
    if cover is not None:
        chosen.sort(key=lambda e: e.image_id != cover)  # stable: only the cover moves
    final = consistency(chosen, rules)
    final_verdicts = {
        image_id: replace(
            verdict, outlier_reason=final.outliers.get(image_id) if image_id in {c.image_id for c in chosen} else None
        )
        for image_id, verdict in verdicts.items()
    }
    return SetSelection(
        selected=tuple(e.image_id for e in chosen),
        cover=cover,
        consistency=final.score,
        penalties=final.penalties,
        outliers=final.outliers,
        verdicts=final_verdicts,
        rules=rules.as_dict(),
    )
