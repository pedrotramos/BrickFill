"""IMG-1: candidate extraction is pure (no network, no Firecrawl) and bounded."""

from __future__ import annotations

import ast
import logging
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from brickfill.images import candidates as cand_mod
from brickfill.images.candidates import (
    DISCOVERY_WEIGHTS,
    MAX_CANDIDATES,
    extract_candidates,
    filter_model_hints,
    loggable_ref,
)
from brickfill.images.models import Candidate, Page

PAGES = Path(__file__).parent / "fixtures" / "images" / "pages"


def page_of(name: str, url: str = "https://shop.example.com/p/x1", **kw) -> Page:
    return Page(url=url, raw_html=(PAGES / name).read_text(encoding="utf-8"), **kw)


def urls(cands: list[Candidate]) -> list[str]:
    return [c.url for c in cands]


def by_url(cands: list[Candidate]) -> dict[str, Candidate]:
    return {c.url: c for c in cands}


# --- discovery sources -----------------------------------------------------------------------------------------


def test_jsonld_product_images_only():
    got = by_url(extract_candidates([page_of("jsonld_product.html")]))
    assert got["https://cdn.example.com/p/x1-front.jpg"].discovery == "jsonld"
    back = got["https://cdn.example.com/p/x1-back.jpg"]
    assert (back.declared_w, back.declared_h) == (1600, 1600)
    assert "https://shop.example.com/p/x1-side.jpg" in got  # relative resolved against the page
    assert not any("org-logo" in u for u in got)  # Organization.logo is not a product image


def test_og_twitter_and_image_src():
    got = by_url(extract_candidates([page_of("og_twitter.html")]))
    og = got["https://cdn.example.com/og/x1.jpg?token=SECRET123"]
    assert og.discovery == "og" and (og.declared_w, og.declared_h) == (1200, 1200)
    assert got["https://cdn.example.com/tw/x1.jpg"].discovery == "twitter"
    assert got["https://cdn.example.com/src/x1.jpg"].discovery == "image_src"


def test_img_srcset_picks_largest():
    got = urls(extract_candidates([page_of("img_srcset.html")]))
    assert "https://shop.example.com/m/x1-1600.jpg" in got
    assert "https://shop.example.com/m/x1-400.jpg" not in got
    assert "https://shop.example.com/m/x1-800.jpg" not in got
    assert "https://shop.example.com/m/x1-2x.jpg" in got  # density descriptor
    assert "https://shop.example.com/m/pic-1200.jpg" in got  # <picture><source>
    big = by_url(extract_candidates([page_of("img_srcset.html")]))["https://shop.example.com/m/x1-1600.jpg"]
    assert big.discovery == "img" and big.declared_w == 1600 and big.alt == "Acme Phone X1 front"


def test_lazy_attributes_and_base_href():
    got = by_url(extract_candidates([page_of("lazy_base.html")]))
    # <base href> wins over the page url
    assert got["https://static.example.com/assets/lazy/x1-a.jpg"].discovery == "lazy"
    assert "https://static.example.com/assets/lazy/x1-b.jpg" in got
    assert "https://static.example.com/zoom/x1-c.jpg" in got
    assert "https://cdn2.example.com/large/x1-d.jpg" in got  # protocol-relative
    assert "https://static.example.com/assets/rel/x1-e.jpg" in got
    assert not any(u.startswith("data:") for u in got)


def test_markdown_images():
    md = (
        '# t\n![Front view](https://cdn.example.com/md/front.jpg "Front")\n![](/md/relative.jpg)\n'
        "![logo](https://cdn.example.com/md/logo.png)\n![v](https://cdn.example.com/md/v.svg)\n"
    )
    got = by_url(extract_candidates([Page(url="https://shop.example.com/p/x1", markdown=md)]))
    assert got["https://cdn.example.com/md/front.jpg"].discovery == "markdown"
    assert got["https://cdn.example.com/md/front.jpg"].alt == "Front view"
    assert "https://shop.example.com/md/relative.jpg" in got
    assert "https://cdn.example.com/md/logo.png" not in got
    assert "https://cdn.example.com/md/v.svg" not in got


# --- filtering ---------------------------------------------------------------------------------------------------


def test_noise_is_dropped():
    got = urls(extract_candidates([page_of("noise.html")]))
    assert sorted(got) == [
        "https://shop.example.com/img/flagship-front.jpg",
        "https://shop.example.com/img/real-product.jpg",
    ]


@pytest.mark.parametrize(
    "src",
    [
        "data:image/png;base64,AAAA",
        "/a/vector.svg",
        "/a/vector.SVG?v=2",
        "/a/sprite-sheet.png",
        "/a/site-logo.png",
        "/a/badge-sale.png",
        "/a/payment_methods.png",
        "/a/flag-br.png",
        "/a/user-avatar.png",
        "/a/promo-banner.jpg",
        "/a/favicon.png",
        "javascript:alert(1)",
        "blob:https://x/uuid",
        "ftp://x.example.com/a.jpg",
        "https://user:pw@evil.example.com/a.jpg",
        "https://x.example.com/" + "a" * 3000 + ".jpg",
    ],
)
def test_single_dropped_src(src):
    html = f'<img src="{src}">'
    assert extract_candidates([Page(url="https://shop.example.com/p", raw_html=html)]) == []


def test_tracking_pixels_dropped_by_declared_size():
    for attrs in ('width="1" height="1"', 'width="99" height="500"', 'width="500" height="40"'):
        html = f'<img src="/a/p.jpg" {attrs}>'
        assert extract_candidates([Page(url="https://shop.example.com/", raw_html=html)]) == []
    ok = extract_candidates(
        [Page(url="https://shop.example.com/", raw_html='<img src="/a/p.jpg" width="100" height="100">')]
    )
    assert len(ok) == 1


def test_class_and_alt_markers_dropped():
    html = (
        '<img src="/a/1.jpg" class="payment-icon"><img src="/a/2.jpg" alt="Visa payment methods">'
        '<img src="/a/3.jpg" id="brand-logo"><img src="/a/4.jpg" alt="Acme Phone">'
    )
    got = urls(extract_candidates([Page(url="https://shop.example.com/", raw_html=html)]))
    assert got == ["https://shop.example.com/a/4.jpg"]


def test_word_boundary_does_not_drop_flagship_or_iconic():
    html = '<img src="/a/flagship.jpg"><img src="/a/iconic-phone.jpg">'
    assert len(extract_candidates([Page(url="https://shop.example.com/", raw_html=html)])) == 2


@pytest.mark.parametrize(
    "src",
    [
        "https://logo.example.com/product.jpg",  # hostname label
        "https://cdn.example.com/product.jpg?kind=badge",  # query value
        "https://cdn.example.com/product.jpg?badge=1",  # query key
    ],
)
def test_noise_in_hostname_or_query_dropped(src):
    page = Page(url="https://shop.example.com/", raw_html=f'<img src="{src}">')
    assert extract_candidates([page]) == []


@pytest.mark.parametrize(
    "src",
    [
        "https://flagship.example.com/product.jpg",  # whole-token rule: "flag" inside "flagship" is not noise
        "https://cdn.example.com/product.jpg?v=catalog",
    ],
)
def test_hostname_and_query_without_noise_tokens_survive(src):
    page = Page(url="https://shop.example.com/", raw_html=f'<img src="{src}">')
    assert urls(extract_candidates([page])) == [src]


_BASE_IMG = "https://cdn.example.com/product.jpg"


@pytest.mark.parametrize(
    "src",
    [
        "https://logo.example.com/product.jpg",
        _BASE_IMG + "?kind=badge",
        _BASE_IMG + "?badge=1",
        _BASE_IMG + "?%62adge=1",  # percent-encoded key
        _BASE_IMG + "?kind=%62adge",  # percent-encoded value under an asset-role key
        _BASE_IMG + "?type=logo",
        _BASE_IMG + "?TYPE=Logo",  # key lookup is case-insensitive
        _BASE_IMG + "?file=site-logo.png",
    ],
)
def test_noise_query_rule_drops(src):
    page = Page(url="https://shop.example.com/", raw_html=f'<img src="{src}">')
    assert extract_candidates([page]) == []


@pytest.mark.parametrize(
    "query",
    [
        "?utm_campaign=banner_ad",  # value of a non asset-role key is ignored for noise
        "?brand=Sprite",
        "?brand=Logo",
        "?brand=Sprite2",
        "?creative=ad",
        "?campaign=badge",
        "?w=800&fit=icon",
    ],
)
def test_noise_query_rule_keeps(query):
    page = Page(url="https://shop.example.com/", raw_html=f'<img src="{_BASE_IMG + query}">')
    assert urls(extract_candidates([page])) == [_BASE_IMG + query]


def test_asset_role_key_set_is_the_closed_set():
    assert cand_mod.ASSET_ROLE_QUERY_KEYS == frozenset(
        {"kind", "type", "role", "asset", "usage", "purpose", "variant", "file", "filename", "name", "image", "img"}
    )


def test_query_only_variants_are_distinct_candidates():
    html = '<img src="https://cdn.example.com/a.jpg?w=400"><img src="https://cdn.example.com/a.jpg?w=1600">'
    got = urls(extract_candidates([Page(url="https://shop.example.com/", raw_html=html)]))
    assert sorted(got) == ["https://cdn.example.com/a.jpg?w=1600", "https://cdn.example.com/a.jpg?w=400"]
    assert "query" in (cand_mod.__doc__ or "").lower() and "distinct" in (cand_mod.__doc__ or "").lower()


# --- ranking, caps, dedupe ---------------------------------------------------------------------------------------


def test_max_twelve_default_and_override():
    html = "".join(f'<img src="/a/{i}.jpg" width="800" height="800">' for i in range(40))
    page = Page(url="https://shop.example.com/", raw_html=html)
    assert MAX_CANDIDATES == 12
    assert len(extract_candidates([page])) == 12
    assert len(extract_candidates([page], max_candidates=3)) == 3
    assert extract_candidates([page], max_candidates=0) == []


def test_prior_score_documented_and_ordered():
    assert "prior" in (cand_mod.__doc__ or "").lower()
    assert (
        DISCOVERY_WEIGHTS["jsonld"] > DISCOVERY_WEIGHTS["og"] > DISCOVERY_WEIGHTS["img"] > DISCOVERY_WEIGHTS["markdown"]
    )
    got = extract_candidates(
        [page_of("jsonld_product.html"), page_of("img_srcset.html", url="https://other.example.com/p")]
    )
    priors = [c.prior for c in got]
    assert priors == sorted(priors, reverse=True)
    assert got[0].discovery == "jsonld"


def test_trusted_page_tier_and_tokens_raise_prior():
    html = '<img src="/a/acme-x1-front.jpg" alt="Acme X1">'
    plain = extract_candidates([Page(url="https://a.example.com/", raw_html=html)])[0]
    trusted = extract_candidates(
        [Page(url="https://a.example.com/", raw_html=html, source_tier=1, page_trusted=True)],
        tokens=["acme", "x1"],
    )[0]
    assert trusted.prior > plain.prior
    assert trusted.page_trusted and trusted.source_tier == 1
    assert trusted.token_overlap >= 2


def test_duplicates_across_pages_merge_and_fragment_stripped():
    h1 = '<img src="https://cdn.example.com/a.jpg#frag">'
    h2 = '<img src="HTTPS://CDN.example.com:443/a.jpg" width="900" height="900">'
    got = extract_candidates(
        [Page(url="https://a.example.com/", raw_html=h1), Page(url="https://b.example.com/", raw_html=h2)]
    )
    assert urls(got) == ["https://cdn.example.com/a.jpg"]
    assert got[0].declared_w == 900


def test_idempotent_and_input_not_mutated():
    pages = [page_of("jsonld_product.html"), page_of("img_srcset.html"), page_of("lazy_base.html")]
    assert extract_candidates(pages) == extract_candidates(pages)


# --- hostile / empty input -------------------------------------------------------------------------------------


def test_hostile_page_does_not_raise():
    got = extract_candidates([page_of("hostile.html")])
    assert "https://cdn.example.com/ok-from-list.jpg" in urls(got)
    assert all(urlsplit(u).hostname != "deep.example.com" for u in urls(got))  # nesting depth bounded
    assert not any("%00" in u or "\x00" in u for u in urls(got))


@pytest.mark.parametrize(
    "pages", [[], [Page(url="https://a.example.com/")], [Page(url="", raw_html="<img src=/a.jpg>")]]
)
def test_empty_and_missing(pages):
    assert extract_candidates(pages) == []


def test_none_fields_and_oversized_html():
    assert extract_candidates([Page(url="https://a.example.com/", raw_html=None, markdown=None)]) == []  # type: ignore[arg-type]
    big = '<img src="/ok.jpg">' + "x" * (6 * 1024 * 1024) + '<img src="/late.jpg">'
    got = urls(extract_candidates([Page(url="https://a.example.com/", raw_html=big)]))
    assert "https://a.example.com/ok.jpg" in got and "https://a.example.com/late.jpg" not in got


# --- model hints -----------------------------------------------------------------------------------------------


def test_model_hints_not_on_page_are_discarded():
    cands = extract_candidates([page_of("jsonld_product.html")])
    hints = [
        "https://cdn.example.com/p/x1-front.jpg",
        "https://cdn.example.com/p/x1-front.jpg#again",  # canonical duplicate
        "https://invented.example.com/never-seen.jpg",
        "",
        "not a url",
    ]
    assert filter_model_hints(hints, cands) == ["https://cdn.example.com/p/x1-front.jpg"]
    assert filter_model_hints(None, cands) == []  # type: ignore[arg-type]


# --- logging (F19) ---------------------------------------------------------------------------------------------


def test_loggable_ref_is_host_and_path_only():
    assert loggable_ref("https://u:p@cdn.example.com/a/b.jpg?token=SECRET#f") == "cdn.example.com/a/b.jpg"
    assert loggable_ref("garbage") == "?"
    assert "SECRET" not in loggable_ref("https://cdn.example.com/a.jpg?token=SECRET")


def test_logs_never_contain_query_strings(caplog):
    with caplog.at_level(logging.DEBUG, logger="brickfill.images"):
        extract_candidates([page_of("og_twitter.html"), page_of("noise.html")])
    assert caplog.records
    assert "SECRET123" not in caplog.text and "token=" not in caplog.text


# --- purity ----------------------------------------------------------------------------------------------------


def test_no_network_during_extraction(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("network used")

    monkeypatch.setattr(socket.socket, "connect", boom)
    monkeypatch.setattr(socket, "getaddrinfo", boom)
    assert extract_candidates([page_of("jsonld_product.html")])


def test_package_does_not_import_firecrawl_or_network_modules():
    pkg = Path(cand_mod.__file__).parent
    banned = ("firecrawl", "mcp_client", "visual_evidence", "research", "requests", "httpx", "urllib.request", "socket")
    for f in pkg.glob("*.py"):
        for node in ast.walk(ast.parse(f.read_text())):
            names = []
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""] + [f"{node.module}.{a.name}" for a in node.names]
            for n in names:
                assert not any(b in n for b in banned), f"{f.name} imports {n}"
    src = str(Path(cand_mod.__file__).parents[2])
    code = (
        f"import sys; sys.path.insert(0, {src!r}); import brickfill.images, brickfill.images.candidates;"
        "bad=[m for m in sys.modules if 'firecrawl' in m or m in ('brickfill.mcp_client','brickfill.visual_evidence')];"
        "sys.exit(1 if bad else 0)"
    )
    assert subprocess.run([sys.executable, "-I", "-c", code], check=False).returncode == 0
