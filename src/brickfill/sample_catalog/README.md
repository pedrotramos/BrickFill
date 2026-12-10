# Sample catalog

`electronics_br.json` is the demo data of the development target: real consumer-electronics and appliance products
(televisions, phones, notebooks, refrigerators, stoves, small kitchen appliances, audio, air conditioning) as a Brazilian
retailer lists them. `brickfill.sample_erp` turns it into the fictional-retailer ERP tables that the `mock` adapter maps
to the canonical contract, so a demo can enrich products whose GTINs are real and findable on the web.

## What it holds

Per product, facts only: `gtin`, `title`, `brand`, `mpn` (manufacturer part number), `category_path` and `source_url`
(the public product page the facts were read from, as provenance).

It deliberately holds **no description, image or price**: descriptions and images are the retailer's or the
manufacturer's copyrighted content, and prices change. BrickFill's own job is to research and write those, with
evidence. `tests/test_sample_erp.py` fails if another field is added.

## Where it comes from

Collected on 2026-12-10 from the public product pages of a retail catalog that allows it (`robots.txt` has
`Allow: /` for product pages and publishes a sitemap), by `scripts/collect_sample_catalog.py`:

- a few requests per second, reading `robots.txt` first, stopping on any `403`/`429` or challenge page;
- no login, no API, no attempt to get around a block (retailers that block automated clients were not used).

The brand and product names belong to their owners and appear only to identify the products. GTINs are identifiers
of trade items and identify, not describe.

## Refreshing or removing it

- Refresh: `python3 -I scripts/collect_sample_catalog.py --target 1800 --out src/brickfill/sample_catalog/electronics_br.json`
  (about an hour at the polite rate; it resumes from `/tmp/brickfill-catalog-cache.json`).
- The generated fictional retailer stays available with `mock_catalog: synthetic`.
- A rights holder who wants a product out of the sample: remove its object from the file and open a pull request.
