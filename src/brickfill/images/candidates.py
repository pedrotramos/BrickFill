"""Candidate extraction from pages the agent already captured (design.md §4.10). Pure: no network, no Firecrawl.

Sources, in the order of the *prior* weight: JSON-LD ``Product.image``/``ImageObject``, ``og:image``, ``twitter:image``,
``<link rel=image_src>``, ``<img>``/``<picture>`` with ``srcset`` (largest), lazy attributes (``data-src``,
``data-original``, ``data-zoom-image``, ``data-large``...), markdown ``![](url)``. URLs are resolved against ``<base>`` or
the page URL, canonicalised (scheme/host lower-cased, default port and fragment dropped) and deduplicated.

Dropped: non-http(s) schemes (``data:``, ``blob:``, ``javascript:``), SVG, URLs with credentials or longer than 2048
characters, tracking pixels (a declared side below 100 px), and anything whose URL, class, id or alt names a
logo/icon/sprite/banner/badge/payment/flag/avatar. Matching is by whole token, never substring. In the URL the tokens
are looked for in:
  (a) hostname labels          ``logo.example.com`` dropped, ``flagship.example.com`` kept
  (b) path segments            ``/site-logo.png`` dropped
  (c) query keys               ``?badge=1`` (also percent-encoded ``?%62adge=1``) dropped
  (d) query values, but only under an asset-role key (``ASSET_ROLE_QUERY_KEYS``, a closed set: kind, type, role,
      asset, usage, purpose, variant, file, filename, name, image, img), compared case-insensitively:
      ``?type=logo`` dropped. Values of any other key (``utm_*``, brand, campaign, creative, w, h, format, fit...) are
      ignored for noise, so ``?utm_campaign=banner_ad`` and ``?brand=Sprite`` keep the image.

The query string is part of a candidate's identity: CDN variants that differ only in the query (``?w=400`` vs
``?w=1600``) are intentionally kept as distinct candidates, because the query often selects a different rendition; the
measure/dedupe stage (dHash) collapses true duplicates after download.

Prior score (rank and cap only; it never publishes anything). ``prior = discovery weight + trust + tier + tokens + size
- position penalty``, floored at 0:
  discovery weight  jsonld 40, og 30, twitter 25, image_src 25, img 20, lazy 20, markdown 10
  trust             +20 when the page was cited by a ``product_fact``
  tier              +15 / +10 / +5 for source tier 1 / 2 / 3
  tokens            +5 per brand/model/GTIN token found in the URL path or alt, at most 4 tokens (+20)
  size              +10 when the declared short side is >= 1000, +5 when >= 600
  position          -1 per position, at most -10
Ties break on (page order, discovery pass, position, url) so the output is deterministic. At most ``MAX_CANDIDATES`` (12)
are kept. Logs carry host+path only, never query strings or credentials (F19).
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import replace
from html.parser import HTMLParser
from urllib.parse import parse_qsl, urljoin, urlsplit, urlunsplit

from brickfill.images.models import Candidate, Page

logger = logging.getLogger("brickfill.images.candidates")

MAX_CANDIDATES = 12
MAX_URL_LENGTH = 2048
MAX_HTML_CHARS = 5 * 1024 * 1024
MAX_JSONLD_DEPTH = 10
MIN_DECLARED_SIDE = 100

DISCOVERY_WEIGHTS: dict[str, int] = {
    "jsonld": 40,
    "og": 30,
    "twitter": 25,
    "image_src": 25,
    "img": 20,
    "lazy": 20,
    "markdown": 10,
}
TRUST_BONUS = 20
TIER_BONUS = {1: 15, 2: 10, 3: 5}
TOKEN_BONUS = 5
TOKEN_BONUS_MAX_TOKENS = 4
POSITION_PENALTY_MAX = 10

_PASS_ORDER = {name: i for i, name in enumerate(DISCOVERY_WEIGHTS)}
_NOISE = re.compile(
    r"(?<![a-z])(?:logo|icon|sprite|banner|badge|payment|flag|avatar|favicon|spacer|tracking|beacon)s?(?![a-z])",
    re.IGNORECASE,
)
ASSET_ROLE_QUERY_KEYS = frozenset(
    {"kind", "type", "role", "asset", "usage", "purpose", "variant", "file", "filename", "name", "image", "img"}
)
_LAZY_ATTRS = ("data-src", "data-original", "data-zoom-image", "data-large", "data-lazy-src", "data-lazy")
_LAZY_SRCSET_ATTRS = ("data-srcset", "data-lazy-srcset")
_MD_IMAGE = re.compile(r"!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)")


def loggable_ref(url: str) -> str:
    """Host + path only: no scheme, credentials, query or fragment (F19)."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return "?"
    return f"{host}{parts.path}" if host else "?"


def _canonical(url: str) -> str | None:
    if not url or len(url) > MAX_URL_LENGTH or "\x00" in url or "%00" in url:
        return None
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not host or parts.username or parts.password:
        return None
    scheme = parts.scheme.lower()
    netloc = host.lower() if ":" not in host else f"[{host.lower()}]"
    if port and not (port == 80 and scheme == "http" or port == 443 and scheme == "https"):
        netloc = f"{netloc}:{port}"
    return urlunsplit((scheme, netloc, parts.path or "/", parts.query, ""))


def _join(base: str, ref: str) -> str:
    try:
        return urljoin(base, ref.strip()) if base else ref.strip()
    except ValueError:
        return ""


def _is_noise_url(url: str) -> bool:
    """Whole-token noise match on hostname labels, path segments, query keys and asset-role query values."""
    parts = urlsplit(url)
    if _NOISE.search(parts.hostname or "") or _NOISE.search(parts.path):
        return True
    for key, value in parse_qsl(parts.query, keep_blank_values=True):
        if _NOISE.search(key) or (key.lower() in ASSET_ROLE_QUERY_KEYS and _NOISE.search(value)):
            return True
    return False


def _is_svg(url: str) -> bool:
    return urlsplit(url).path.lower().endswith((".svg", ".svgz"))


def _to_int(value: object) -> int | None:
    try:
        n = int(float(str(value).strip().rstrip("px")))
    except (TypeError, ValueError, OverflowError):
        return None
    return n if 0 < n < 100_000 else None


def _parse_srcset(srcset: str) -> tuple[str, int | None] | None:
    """Largest entry of a srcset: ``(url, declared_width)``; density descriptors rank below any width of equal value."""
    best: tuple[float, str, int | None] | None = None
    for entry in srcset.split(","):
        bits = entry.split()
        if not bits:
            continue
        url, desc = bits[0], (bits[1].lower() if len(bits) > 1 else "")
        width: int | None = None
        score = 1.0
        if desc.endswith("w") and _to_int(desc[:-1]):
            width = _to_int(desc[:-1])
            score = float(width or 0)
        elif desc.endswith("x"):
            try:
                score = float(desc[:-1])
            except ValueError:
                continue
        if best is None or score > best[0]:
            best = (score, url, width)
    return (best[1], best[2]) if best else None


class _Raw:
    __slots__ = ("alt", "discovery", "h", "marker", "position", "url", "w")

    def __init__(self, url, discovery, position, w=None, h=None, alt="", marker=""):
        self.url, self.discovery, self.position = url, discovery, position
        self.w, self.h, self.alt, self.marker = w, h, alt, marker


class _Html(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.base: str | None = None
        self.found: list[_Raw] = []
        self.jsonld: list[str] = []
        self._in_ld = False
        self._ld_buf: list[str] = []
        self._img_pos = 0
        self._last_og: _Raw | None = None

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "base" and self.base is None and a.get("href"):
            self.base = a["href"]
        elif tag == "script" and "ld+json" in a.get("type", "").lower():
            self._in_ld, self._ld_buf = True, []
        elif tag == "meta":
            self._meta(a)
        elif tag == "link" and "image_src" in a.get("rel", "").lower().split() and a.get("href"):
            self.found.append(_Raw(a["href"], "image_src", 0))
        elif tag in ("img", "source"):
            self._img(tag, a)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag == "script" and self._in_ld:
            self.jsonld.append("".join(self._ld_buf))
            self._in_ld = False

    def handle_data(self, data):
        if self._in_ld:
            self._ld_buf.append(data)

    def _meta(self, a: dict[str, str]) -> None:
        key = (a.get("property") or a.get("name") or "").lower()
        content = a.get("content", "")
        if key in ("og:image", "og:image:url", "og:image:secure_url") and content:
            self._last_og = _Raw(content, "og", len(self.found))
            self.found.append(self._last_og)
        elif key == "og:image:width" and self._last_og:
            self._last_og.w = _to_int(content)
        elif key == "og:image:height" and self._last_og:
            self._last_og.h = _to_int(content)
        elif key in ("twitter:image", "twitter:image:src") and content:
            self.found.append(_Raw(content, "twitter", len(self.found)))

    def _img(self, tag: str, a: dict[str, str]) -> None:
        pos = self._img_pos
        self._img_pos += 1
        marker = " ".join((a.get("class", ""), a.get("id", "")))
        alt, w, h = a.get("alt", ""), _to_int(a.get("width")), _to_int(a.get("height"))
        srcset = _parse_srcset(a["srcset"]) if a.get("srcset") else None
        if srcset:
            self.found.append(_Raw(srcset[0], "img", pos, srcset[1] or w, h, alt, marker))
        elif a.get("src") and tag == "img":
            self.found.append(_Raw(a["src"], "img", pos, w, h, alt, marker))
        for attr in _LAZY_ATTRS:
            if a.get(attr):
                self.found.append(_Raw(a[attr], "lazy", pos, w, h, alt, marker))
        for attr in _LAZY_SRCSET_ATTRS:
            lazy = _parse_srcset(a[attr]) if a.get(attr) else None
            if lazy:
                self.found.append(_Raw(lazy[0], "lazy", pos, lazy[1] or w, h, alt, marker))


def _jsonld_images(text: str) -> list[_Raw]:
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return []
    out: list[_Raw] = []

    def is_product(node: dict) -> bool:
        t = node.get("@type")
        types = t if isinstance(t, list) else [t]
        return any(isinstance(x, str) and x in ("Product", "ProductGroup", "IndividualProduct") for x in types)

    def images(node: object, depth: int) -> None:
        if depth > MAX_JSONLD_DEPTH or node is None:
            return
        if isinstance(node, str):
            out.append(_Raw(node, "jsonld", len(out)))
        elif isinstance(node, list):
            for item in node[:50]:
                images(item, depth + 1)
        elif isinstance(node, dict):
            url = node.get("url") or node.get("contentUrl")
            if isinstance(url, str):
                out.append(_Raw(url, "jsonld", len(out), _to_int(node.get("width")), _to_int(node.get("height"))))

    def walk(node: object, depth: int) -> None:
        if depth > MAX_JSONLD_DEPTH:
            return
        if isinstance(node, list):
            for item in node[:200]:
                walk(item, depth + 1)
        elif isinstance(node, dict):
            if is_product(node):
                images(node.get("image"), 0)
            for key in ("@graph", "mainEntity", "itemListElement", "hasVariant"):
                if key in node:
                    walk(node[key], depth + 1)

    walk(data, 0)
    return out


def _markdown_images(text: str) -> list[_Raw]:
    return [_Raw(m.group(2), "markdown", i, alt=m.group(1)) for i, m in enumerate(_MD_IMAGE.finditer(text))]


def _raw_for_page(page: Page) -> tuple[list[_Raw], str]:
    base = page.url or ""
    raws: list[_Raw] = []
    html = (page.raw_html or "")[:MAX_HTML_CHARS]
    if html:
        parser = _Html()
        try:
            parser.feed(html)
            parser.close()
        except Exception:  # noqa: BLE001 - html.parser can raise on pathological input; keep what was found
            logger.debug("html parse aborted for %s", loggable_ref(page.url))
        if parser.base:
            joined = _join(base, parser.base)
            if _canonical(joined):
                base = joined
        for text in parser.jsonld:
            raws.extend(_jsonld_images(text))
        raws.extend(parser.found)
    if page.markdown:
        raws.extend(_markdown_images(page.markdown[:MAX_HTML_CHARS]))
    return raws, base


def _token_overlap(url: str, alt: str, tokens: list[str]) -> int:
    haystack = f"{urlsplit(url).path} {alt}".lower()
    return sum(1 for t in tokens if t and t in haystack)


def _prior(c: Candidate) -> float:
    score = float(DISCOVERY_WEIGHTS[c.discovery])
    score += TRUST_BONUS if c.page_trusted else 0
    score += TIER_BONUS.get(c.source_tier or 0, 0)
    score += TOKEN_BONUS * min(c.token_overlap, TOKEN_BONUS_MAX_TOKENS)
    sides = [s for s in (c.declared_w, c.declared_h) if s]
    short = min(sides) if sides else 0
    score += 10 if short >= 1000 else 5 if short >= 600 else 0
    score -= min(c.position, POSITION_PENALTY_MAX)
    return max(score, 0.0)


def extract_candidates(
    pages: list[Page], *, tokens: list[str] | None = None, max_candidates: int = MAX_CANDIDATES
) -> list[Candidate]:
    """Ranked, deduplicated image candidates from already-captured pages (best first, at most ``max_candidates``)."""
    if max_candidates <= 0:
        return []
    toks = [t.lower() for t in (tokens or []) if t]
    best: dict[str, tuple[tuple, Candidate]] = {}
    for page_idx, page in enumerate(pages or []):
        if page is None:
            continue
        raws, base = _raw_for_page(page)
        for raw in raws:
            if not isinstance(raw.url, str):
                continue
            url = _canonical(_join(base, raw.url))
            if url is None or _is_svg(url):
                continue
            if any(d is not None and d < MIN_DECLARED_SIDE for d in (raw.w, raw.h)):
                logger.debug("dropped tracking-size image %s", loggable_ref(url))
                continue
            if _is_noise_url(url) or _NOISE.search(raw.marker) or _NOISE.search(raw.alt):
                logger.debug("dropped logo/noise image %s", loggable_ref(url))
                continue
            cand = Candidate(
                url=url,
                page_url=page.url,
                discovery=raw.discovery,
                position=raw.position,
                declared_w=raw.w,
                declared_h=raw.h,
                alt=raw.alt[:200],
                source_tier=page.source_tier,
                page_trusted=bool(page.page_trusted),
                token_overlap=_token_overlap(url, raw.alt, toks),
            )
            cand = _with_prior(cand)
            key = (-cand.prior, page_idx, _PASS_ORDER[cand.discovery], cand.position, cand.url)
            prev = best.get(url)
            if prev is None:
                best[url] = (key, cand)
            else:
                keep = prev[1] if prev[0] <= key else cand
                other = cand if keep is prev[1] else prev[1]
                keep = _merge_dims(keep, other)
                best[url] = (min(prev[0], key), _with_prior(keep))
    ranked = sorted(best.values(), key=lambda kv: (-kv[1].prior, kv[0][1:]))
    out = [c for _, c in ranked[:max_candidates]]
    logger.info("image candidates: %d kept of %d unique from %d pages", len(out), len(best), len(pages or []))
    for c in out:
        logger.debug("candidate %s via %s prior=%.0f", loggable_ref(c.url), c.discovery, c.prior)
    return out


def _with_prior(c: Candidate) -> Candidate:
    return replace(c, prior=_prior(c))


def _merge_dims(keep: Candidate, other: Candidate) -> Candidate:
    return replace(
        keep,
        declared_w=keep.declared_w or other.declared_w,
        declared_h=keep.declared_h or other.declared_h,
        alt=keep.alt or other.alt,
        page_trusted=keep.page_trusted or other.page_trusted,
        source_tier=keep.source_tier if keep.source_tier is not None else other.source_tier,
        token_overlap=max(keep.token_overlap, other.token_overlap),
    )


def filter_model_hints(hints: list[str] | None, candidates: list[Candidate]) -> list[str]:
    """Keep only model-suggested image URLs that were actually extracted from a page (canonical, deduplicated)."""
    known = {c.url for c in candidates}
    out: list[str] = []
    for hint in hints or []:
        url = _canonical(hint) if isinstance(hint, str) else None
        if url and url in known and url not in out:
            out.append(url)
        elif isinstance(hint, str) and hint:
            logger.debug("discarded model image hint not found on any page: %s", loggable_ref(hint))
    return out
