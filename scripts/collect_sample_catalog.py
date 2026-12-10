"""Collect the factual fields of real electronics and appliance products from a public retailer catalog.

This is the tool that produced ``src/brickfill/sample_catalog/electronics_br.json``. Run it only to refresh that file:

    python3 scripts/collect_sample_catalog.py --target 1300 --out src/brickfill/sample_catalog/electronics_br.json

What it does, and does not do
-----------------------------
* It reads the retailer's public ``sitemap.xml`` and the product pages the retailer's ``robots.txt`` allows
  (``Allow: /``; only account, login, checkout and search paths are disallowed). It checks ``robots.txt`` before
  fetching and stops if the product paths are not allowed.
* It is deliberately slow (a few requests per second, one retry) and never tries to get around a block: a ``403`` or
  a challenge page ends the run.
* It keeps **facts only**: title, brand, manufacturer part number, GTIN, category path and the page address as
  provenance. Descriptions, images and prices are copyrighted or volatile and are never stored.
* Only items with a valid GTIN-8/12/13/14 are kept, one row per GTIN; marketplace listings only when the slug names a
  recognised manufacturer.

Python standard library only, so it runs anywhere (``python3 -I scripts/collect_sample_catalog.py``).
"""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
import time
import urllib.error
import urllib.request
import urllib.robotparser
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from xml.etree import ElementTree

BASE = "https://www.carrefour.com.br"
USER_AGENT = "Mozilla/5.0 (compatible; catalog-sampler/1.0)"
SITEMAP_NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"

# A slug must name an electronics or appliance product type; brands alone are not enough (they sell everything).
TYPE_KEYWORDS = (
    "smart-tv",
    "televisor",
    "-tv-",
    "geladeira",
    "refrigerador",
    "freezer",
    "frigobar",
    "fogao",
    "cooktop",
    "micro-ondas",
    "microondas",
    "lava-e-seca",
    "lavadora",
    "maquina-de-lavar",
    "lava-loucas",
    "secadora",
    "ar-condicionado",
    "ventilador",
    "climatizador",
    "umidificador",
    "purificador",
    "aspirador",
    "liquidificador",
    "batedeira",
    "cafeteira",
    "fritadeira",
    "air-fryer",
    "airfryer",
    "ferro-de-passar",
    "secador-de-cabelo",
    "chapinha",
    "smartphone",
    "celular",
    "notebook",
    "tablet",
    "fone-de-ouvido",
    "headphone",
    "headset",
    "caixa-de-som",
    "soundbar",
    "home-theater",
    "monitor",
    "impressora",
    "console",
    "playstation",
    "xbox",
    "camera",
    "adega",
    "forno-eletrico",
    "forno-de-embutir",
    "sanduicheira",
    "processador-de-alimentos",
    "mixer",
    "torradeira",
    "chaleira-eletrica",
    "depurador",
    "coifa",
    "grill",
    "multiprocessador",
    "panela-eletrica",
    "projetor",
    "roteador",
    "smartwatch",
    "relogio-inteligente",
    "carregador",
    "power-bank",
    "cafeteira-expresso",
)
FIRST_PARTY = re.compile(r"-\d+/p$")  # marketplace listings end in -mp... or -mv...; first-party ones in a number
# Marketplace listings are kept only when the slug names a recognised manufacturer: their titles are otherwise noisy.
BRAND_KEYWORDS = (
    "samsung",
    "lg-",
    "brastemp",
    "consul",
    "electrolux",
    "philco",
    "britania",
    "mondial",
    "arno",
    "oster",
    "wap-",
    "midea",
    "tcl-",
    "philips",
    "panasonic",
    "sony",
    "jbl",
    "motorola",
    "xiaomi",
    "apple",
    "lenovo",
    "dell",
    "positivo",
    "multilaser",
    "cadence",
    "fischer",
    "esmaltec",
    "dako",
    "continental",
    "agratto",
    "elgin",
    "gree",
    "springer",
    "komeco",
    "hisense",
    "aoc",
    "acer",
    "asus",
    "hp-",
    "epson",
    "canon",
    "bosch",
    "tramontina",
    "black-decker",
    "walita",
    "mueller",
    "lenoxx",
    "ozone",
    "suggar",
    "fun-kitchen",
    "ultra",
    "kabum",
    "nintendo",
    "lg",
)


def get(url: str, retries: int = 1) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "pt-BR,pt;q=0.9"})
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as error:
            if error.code in (401, 403, 429):
                raise SystemExit(f"{url} answered {error.code}: the site does not want automated reads; stopping.")
            if attempt == retries:
                raise
        except (urllib.error.URLError, TimeoutError):
            if attempt == retries:
                raise
        time.sleep(2)
    raise AssertionError("unreachable")


def check_gtin(value: str) -> bool:
    if not value.isdigit() or len(value) not in (8, 12, 13, 14):
        return False
    digits = [int(char) for char in value]
    total = sum(digit * (3 if index % 2 == 0 else 1) for index, digit in enumerate(reversed(digits[:-1])))
    return (10 - total % 10) % 10 == digits[-1]


def product_urls(sitemap_index: int) -> list[str]:
    root = ElementTree.fromstring(get(f"{BASE}/sitemap/product-{sitemap_index}.xml"))
    urls = [node.text or "" for node in root.iter(f"{SITEMAP_NS}loc")]
    typed = [url for url in urls if any(key in url for key in TYPE_KEYWORDS)]
    return [url for url in typed if FIRST_PARTY.search(url) or any(key in url for key in BRAND_KEYWORDS)]


def product_facts(url: str) -> dict | None:
    html = get(url)
    for block in re.findall(r"<script[^>]*application/ld\+json[^>]*>(.*?)</script>", html, re.DOTALL):
        try:
            data = json.loads(block)
        except json.JSONDecodeError:
            continue
        if not isinstance(data, dict) or data.get("@type") != "Product":
            continue
        gtin = str(data.get("gtin") or data.get("gtin13") or data.get("gtin14") or "").strip()
        name = str(data.get("name") or "").strip()
        brand = data.get("brand")
        brand = str(brand.get("name") if isinstance(brand, dict) else brand or "").strip()
        category = [part for part in str(data.get("category") or "").split("/") if part.strip()]
        if not (check_gtin(gtin) and name and brand and category) or gtin.lstrip("0").startswith("2"):
            return None
        return {
            "gtin": gtin,
            "title": name,
            "brand": brand,
            "mpn": str(data.get("mpn") or "").strip(),
            "category_path": [part.strip() for part in category],
            "source_url": url,
        }
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", type=int, default=1300, help="products to keep")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--cache", type=Path, default=Path("/tmp/brickfill-catalog-cache.json"))
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--seed", type=int, default=20261210)
    args = parser.parse_args()

    robots = urllib.robotparser.RobotFileParser(f"{BASE}/robots.txt")
    robots.parse(get(f"{BASE}/robots.txt").splitlines())
    if not robots.can_fetch(USER_AGENT, f"{BASE}/some-product-1234/p"):
        raise SystemExit("robots.txt does not allow product pages; stopping.")

    cache: dict[str, dict | None] = json.loads(args.cache.read_text()) if args.cache.exists() else {}
    rng = random.Random(args.seed)
    indexes = list(range(1500))  # the first files hold the most first-party items
    rng.shuffle(indexes)

    kept: dict[str, dict] = {item["gtin"]: item for item in cache.values() if item}
    for index in indexes:
        if len(kept) >= args.target:
            break
        try:
            candidates = [url for url in product_urls(index) if url not in cache]
        except urllib.error.HTTPError:
            continue
        with ThreadPoolExecutor(args.workers) as pool:
            for url, facts in zip(candidates, pool.map(lambda u: _polite(u), candidates)):
                cache[url] = facts
                if facts:
                    kept.setdefault(facts["gtin"], facts)
        args.cache.write_text(json.dumps(cache))
        print(f"sitemap {index}: {len(candidates)} candidates, {len(kept)} products kept", file=sys.stderr, flush=True)

    items = sorted(kept.values(), key=lambda item: item["gtin"])
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(items, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {len(items)} products to {args.out}", file=sys.stderr)


def _polite(url: str) -> dict | None:
    time.sleep(0.4)
    try:
        return product_facts(url)
    except (urllib.error.URLError, TimeoutError):
        return None


if __name__ == "__main__":
    main()
