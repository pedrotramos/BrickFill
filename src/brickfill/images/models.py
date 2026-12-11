"""Plain dataclasses shared by the image pipeline stages (design.md §4.10).

``Page`` and ``Candidate`` are produced by candidate extraction (IMG-1). ``Measured``, ``Scored``, ``Verdict`` and
``NormalizedSet`` are the contracts the later stages (measure, vision, select, normalize) fill in; they are declared
here so every stage shares one vocabulary. All are frozen: a stage returns new objects instead of mutating inputs.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class Page:
    """A page the agent already captured (nothing is fetched here)."""

    url: str
    raw_html: str | None = None
    markdown: str | None = None
    source_tier: int | None = None  # 1 = most authoritative source tier; None = unknown
    page_trusted: bool = False  # cited by at least one product_fact


@dataclass(frozen=True)
class Candidate:
    url: str  # canonical, absolute http(s)
    page_url: str
    discovery: str  # jsonld | og | twitter | image_src | img | lazy | markdown
    position: int  # order of appearance on the page (0-based, per discovery pass)
    declared_w: int | None = None
    declared_h: int | None = None
    alt: str = ""
    source_tier: int | None = None
    page_trusted: bool = False
    token_overlap: int = 0  # brand/model/GTIN tokens found in the url path or alt
    prior: float = 0.0  # documented in candidates.py; used only to rank and cap


@dataclass(frozen=True)
class Measured:
    width: int
    height: int
    bytes: int
    format: str
    sharpness: float
    background_uniform: bool
    background_lightness: float
    fill_ratio: float
    centered: bool
    dhash: int  # 64-bit dHash as a signed integer (fits Postgres BIGINT)
    sha256: str
    has_foreground: bool = True  # False: nothing distinguishable from the background (fill_ratio 0)


@dataclass(frozen=True)
class Scored:
    watermark: float = 0.0
    text_overlay: float = 0.0
    role: str = "OTHER"
    background: str = "BUSY"
    style: str = "PHOTO"
    multiple_products: bool = False
    identity: str = "UNCLEAR"
    color_matches: bool | None = None
    notes: str = ""


@dataclass(frozen=True)
class Verdict:
    verdict: str  # GOOD | CHECK | POOR
    reasons: tuple[str, ...] = ()  # failure codes (IMG_*), never prose
    outlier_reason: str | None = None


@dataclass(frozen=True)
class NormalizedSet:
    image_ids: tuple[str, ...] = ()
    cover: str | None = None
    consistency: int = 0
    treatments: dict[str, tuple[str, ...]] = field(default_factory=dict)
