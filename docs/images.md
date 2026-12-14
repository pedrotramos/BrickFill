# Product images

BrickFill collects product images the same way it collects text: from pages it already reads, with a source for each one,
and a person decides what is published. This page describes what 1.0 does. The rules that tune it are in
[Configuration](configuration.md#image-rules); the threats it answers are in the [threat model](threat-model.md).

**What it does not do.** No generative editing: the pixels of a published image are the source's pixels, cropped and set on
a flat background. No extra search or scrape credits: image candidates come from pages the agent captured anyway. Usage
rights are a flag for a person, not something software decides.

## Pipeline

```mermaid
flowchart LR
  subgraph E["enrich task"]
    A["pages already captured<br/>(HTML and markdown)"] --> B["extract candidates<br/>no network"]
  end
  B -->|"candidate rows"| C
  subgraph I["images task (after enrich)"]
    C["fetch through the SSRF guard"] --> D["measure<br/>size, sharpness, background, dHash"]
    D --> F["drop duplicates and tiny images"]
    F --> G["one vision call per product"]
    G --> H["verdict, set and consistency"]
    H --> N["normalize<br/>crop, background, canvas, JPEG"]
  end
  N --> L["load_lakebase"]
  L --> R["gallery in the app<br/>decisions in brickfill_app"]
  R --> P["publish job<br/>copy to the published Volume"]
```

1. **Extract** (`src/brickfill/images/candidates.py`, in the enrich task). It reads the HTML of each captured page with the
   standard library: JSON-LD `Product.image`, `og:image` and `twitter:image`, `<link rel=image_src>`, `<img>` with
   `srcset` and lazy-loading attributes, and markdown images. It drops `data:` URIs, SVG, tracking pixels and anything
   whose URL, class or alt text says logo, icon, sprite, banner, badge, payment, flag or avatar, and keeps at most
   `images_max_candidates` (12). Candidates are written only when the job parameter `collect_images` is `true`. An image the
   model returns that is not among the extracted candidates is discarded.
2. **Fetch** (`images/fetch.py`). Through `net_guard.fetch_public`: HTTPS on port 443, every resolved address public, the
   connection to the validated address, redirects followed by hand and checked at each hop, at most 10 MB per image and
   40 MB per product, content decided by magic bytes (JPEG, PNG, WebP; no SVG, AVIF or animation). A CDN that refuses the
   fetch makes the candidate `IMG_FETCH_FAILED`; a person can upload an image instead. There is no paid fallback.
3. **Measure** (`images/measure.py`, Pillow only). Size, format, sharpness (Laplacian variance), whether the border is a
   uniform light background, how much of the canvas the product fills, a 64-bit difference hash and a SHA-256. Decoding is
   bounded (50 megapixels, header checked first, one frame, metadata dropped).
4. **De-duplicate and pre-filter.** The same SHA-256, or hashes within 6 bits, keep the highest resolution and mark the rest
   `IMG_DUPLICATE`. A short side under `images_reject_below` (600) is rejected without spending a model call.
5. **Score** (`images/vision.py`). One tool-less call per product (up to 8 images; above that, batches of 4), each image
   re-encoded to JPEG at 1,024 px at most. The answer follows a closed schema: watermark, text overlay, role (front, back,
   side, angle, detail, in use, packaging, infographic, size chart, other), background, style (photo, render, illustration),
   several products, and whether it matches the verified title, brand, model and colour. Everything the model says is data:
   the verdict reads only enums, booleans and numbers.
6. **Verdict** (`images/select.py`, pure code).
   - *Poor* (rejected with a code): too small, duplicate, watermark or text overlay of 0.6 or more, wrong product, a role
     the category excludes, several products.
   - *Check* (a person looks): short side under `images_min_side` (1000), sharpness under `images_min_sharpness`, a
     background that cannot be normalized, an unclear identity or a colour mismatch, framing outside the usual range, a
     suspected watermark (0.3 to 0.6), or a failed vision call (never selected on its own).
   - Otherwise *good*.
7. **Propose a set and score its consistency.** Greedy: good before check, then front, back, side, angle, detail, in use;
   up to `images_max_images` (5) while the set's consistency stays at `images_min_consistency` (80) or more; at most one
   in-use photo; the first good front is the cover. Consistency is `100` minus penalties over the selected images:
   background (25), framing spread (10 to 20), lighting spread (15) and colour difference (15), and style mix (25). Each
   image shows which of the four makes it an outlier. Normalization already makes canvas, format and background identical;
   the score measures what it cannot fix.
8. **Normalize** (`images/normalize.py`, deterministic). Decode safely, correct the orientation, flatten transparency onto
   white, convert to sRGB, drop all metadata; replace the background with `images_background` (`#FFFFFF`) only when the
   border is uniform and light (flood fill from the border, so a white product keeps its interior); crop to the product,
   pad to the aspect (`1:1`), scale so the product fills `images_fill_percent` (85) of the canvas without enlarging more
   than twice, resample to `images_canvas` (2000 × 2000) and encode as JPEG. It writes `original`, `normalized`, `preview`
   (1,200 px) and `thumb` (400 px).

An image failure never fails the product's text: `load_lakebase` runs when at least one of the `enrich` and `images` tasks
succeeded, and the product gets the `images_to_check` flag.

## What the reviewer sees and decides

On the **Images** step of the review workstation, the proposed set comes in order with its consistency score, the checks of
each image (resolution, background, watermark, framing, angle, sharpness), where it came from (host, page, tier, capture)
and its rights state. The reviewer can:

- reorder the set (by keyboard too; position 1 is the cover), pick or drop images;
- reject an image with a reason (watermark, low resolution, wrong product, poor background or crop, duplicate, other with a
  note) and restore it;
- upload a picture (the **images** job normalizes it with the same guarded decode, with no network and no model call);
- mark the usage rights *not checked*, *cleared* or *flagged*;
- confirm the set. Approval is blocked while the set is unconfirmed, still processing or below the minimum; with
  `images_require_rights_cleared` on, also while rights are not cleared.

Decisions are keyed by the image's content hash, so enriching a product again keeps the reviewer's rejections and order for
photos that come back. Any change to the set after approval reopens the approval, because what would be published changed.
Two reviewers saving at once get `409 IMAGE_SET_STALE` and keep their draft.

## Storage and publication

| What | Where |
| --- | --- |
| Normalized renditions of scraped images | Evidence Volume, `images/<gtin>/<image_id>/` (`image_id` = first 32 hex characters of the SHA-256 of the original), written once |
| Uploads | The manual-evidence Volume, `manual/<gtin>/images/<sha256>.<ext>`, same type and size policy as evidence files |
| Candidates, scores and the proposed set | Delta (`product_image`, `product_image_set`), loaded to Lakebase (`enrichment.product_image`) |
| Reviewer decisions, confirmation, rights, uploads | Lakebase, `brickfill_app` (`image_decision`, `image_set_confirmation`, `image_upload`) |
| Published images | The `brickfill_published_images` Volume, `<gtin>/<NN>-<sha8>.jpg`: immutable, content-named, never deleted |

The app serves images from a database-keyed route: the path comes from the database, never from the client, with a fixed
content type, `nosniff`, `Content-Security-Policy: sandbox` and an immutable cache. The original needs the review
capability. Decoding of untrusted bytes never happens in the Node process.

**Publish contract v2.** The publish job copies the confirmed set of every approved product to the published Volume **before**
the MERGE and writes the marker after, so a crash leaves unreferenced files, never a row pointing at a missing one. Images
rejected by the reviewer or flagged for rights never publish, and with the job parameter `images_require_rights_cleared`
set to `true`, only cleared ones do (the rule of the same name blocks approval in the app; they are two switches). The destination table gains `images_json` (an ordered array, cover first, with path, SHA-256, size, format, source URL,
source page, tier, origin, rights and a deterministic alt text), `image_count`, `primary_image_path` and `images_version`, and
carries the property `brickfill.publish_contract_version = 2`. The consumer of the table gets `READ VOLUME` on the published
Volume only.

## Failure codes

`IMG_FETCH_BLOCKED` (the guard refused), `IMG_FETCH_FAILED`, `IMG_FETCH_BUDGET`, `IMG_TOO_LARGE`, `IMG_TOO_MANY_PIXELS`,
`IMG_NOT_IMAGE`, `IMG_ANIMATED`, `IMG_DECODE_FAILED`, `IMG_TOO_SMALL`, `IMG_DUPLICATE`, `IMG_WATERMARK`,
`IMG_WATERMARK_SUSPECTED`, `IMG_WRONG_PRODUCT`, `IMG_IDENTITY_UNCLEAR`, `IMG_COLOR_MISMATCH`, `IMG_MULTIPLE_PRODUCTS`,
`IMG_ROLE_EXCLUDED`, `IMG_LOW_RESOLUTION`, `IMG_LOW_SHARPNESS`, `IMG_FRAMING`, `IMG_NO_FOREGROUND`,
`IMG_BG_NOT_NORMALIZABLE`, `IMG_VISION_FAILED` and `IMG_NO_CANDIDATES`. They are codes with parameters, translated by the
app; reasons are never stored as prose.

## Cost

The images task spends model tokens only: one vision call per product (up to 8 images, each re-encoded to at most 1,024
pixels, plus the byte-stable rubric and a short closed answer). It never calls Firecrawl, so credits are not affected. The
enrichment confirmation shows the credits and minutes of the request and lets the requester choose, for that request,
whether images are collected (the default comes from the setting `images_enabled`); `collect_images=false` on the job skips
the task entirely.

**Measured by the vision probe** (`databricks-claude-sonnet-5-5`, one run, [images-probe.md](images-probe.md)): about
**1.4k prompt tokens per 1024 px image** (1,372), and a rubric of about 7k tokens that is written to the prompt cache on
the first call and read from it afterwards. A product with 8 candidates therefore costs about 11k image tokens plus a short
answer, and the rubric is paid in full once per cache lifetime instead of once per product. The plan of the enrichment
confirmation does not show image tokens in 1.0; these are per-call figures from the probe, not a measured enrichment run.

## Open items

- **Vision probe: done for `databricks-claude-sonnet-5-5`, decision `TOLERANT`** (2026-12-14, dev workspace; the full
  result is in [images-probe.md](images-probe.md)). The endpoint accepts images and reads the prompt cache on the second
  call, but refuses `response_format` (strict `json_schema`) together with images (`400`, `FORMAT_UNSUPPORTED`). The
  scorer therefore ships with `parse_mode` `tolerant`, its default: no `response_format`; the first JSON object of the
  answer is extracted and validated item by item, with one repair turn, and the closed pydantic schema still decides what
  is kept. Another `images_model_endpoint` needs its own probe run (`scripts/probe_vision.py`, model tokens only, no
  Firecrawl); `check_vision_model` makes one tiny request before any paid one, so an endpoint without vision fails before
  spending.
- **Retention.** Evidence screenshots, downloaded PDFs and scraped photos are kept; 1.0 has no deletion code and no
  retention setting. The right period depends on the retailer's legal advice.
- **Rights.** Whether `cleared` must be required before approval depends on the retailer; the code supports both
  (the rule and the publish job parameter `images_require_rights_cleared`, both off by default). The sample catalog holds
  no images on purpose.
- **Thresholds.** The consistency penalties and the verdict thresholds are starting values tuned on synthetic fixtures; tune
  them on real products of the retailer.
