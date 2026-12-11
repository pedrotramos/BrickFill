# Vision probe (IMG-0)

Before the image-scoring call (IMG-3) is built, one short run of `scripts/probe_vision.py` records what the configured
serving endpoint accepts. It spends **model tokens only**: no Firecrawl request, no credits, no cloud resource. The
images are synthetic (drawn by Pillow in the script); no third-party photo is sent.

## What it checks

| # | Call | Question it answers |
|---|------|---------------------|
| 1 | `image_input`: one 1024 px JPEG (q80) as an `image_url` base64 part | Is image input accepted? |
| 2 | `text_baseline`: the same prompt without the image | Prompt-token delta = tokens per 1024 px image |
| 3 | `structured_with_images`: strict `response_format` (`json_schema`) with two images, no tools | Is `response_format` accepted **with** images, and is the answer valid JSON for the closed schema? |
| 4-5 | `cache`: a byte-stable ~20k-character rubric (`cache_control` on `databricks-claude-*`, as `agent.py` does) plus one image, sent twice | Cache write on the 1st call, **cache read tokens on the 2nd**? |

The rubric starts with a per-run nonce, so a re-run within the cache lifetime measures write-then-read again instead
of reading the previous run's cache. The cache calls also carry `response_format` when call 3 succeeded (the real
IMG-3 shape). Total: about 15k input tokens and under 1.5k output tokens, i.e. cents.

## How to run it

The orchestrator or the human runs it once, against the dev workspace, with their own CLI login (the script uses the
Databricks SDK with the named profile; it never reads or prints a token):

```bash
databricks auth login --profile fe-vm-lojinha-do-tio-pedro   # only if the login expired
uv run python scripts/probe_vision.py --profile fe-vm-lojinha-do-tio-pedro \
  --endpoint databricks-claude-sonnet-5-5 --output "$TMPDIR/probe-vision.json"
```

`--endpoint` defaults to the enrichment model (`databricks.yml` `model_endpoint`); pass a cheaper vision-capable
endpoint to validate it the same way. The script prints a summary and the JSON results (numbers, booleans and redacted
error messages only; never headers, tokens or image payloads). `--output` also writes the JSON (outside the repo); do not commit that
file, copy the values into the table below.

Exit codes: `0` probe ran and the endpoint takes images; `1` the endpoint refused image input (`NO_VISION`); `2` the
probe could not start (e.g. expired login; the error is printed redacted).

## Decision for IMG-3

| `decision` | Meaning | IMG-3 parse path |
|------------|---------|------------------|
| `STRUCTURED` | `response_format` with images accepted and the answer is valid JSON | strict `response_format` on the vision call; pydantic validation still runs |
| `TOLERANT` | image input accepted, but `response_format` with images refused or the answer is not valid JSON | no `response_format`; the tolerant path in `agent.py` (`_extract_json` → `_keep_valid_items` → one repair turn) |
| `NO_VISION` | the endpoint refuses image input | choose another `images_model_endpoint`; `check_vision_model()` must fail the run before any paid request |

If `cache.hit` is `false`, IMG-3 still works but the rubric is paid in full on every product: record it and size the
cost estimate (design §4.10 "Cost control") with the measured `tokens_per_image`.

## Results

_Not run yet. Fill in one block per endpoint probed._

### `<endpoint>` — `<YYYY-MM-DD>`, workspace `<profile>`, run by `<who>`

| Field (JSON path) | Value |
|-------------------|-------|
| Image input accepted (`image_input.accepted`) | |
| Error, if refused (`image_input.error`) | |
| Tokens per 1024 px image (`tokens_per_image`) | |
| Text baseline prompt tokens (`text_baseline.usage.prompt_tokens`) | |
| `response_format` with images accepted (`structured_with_images.accepted`) | |
| Answer valid JSON (`structured_with_images.valid_json`) | |
| Entries returned / images sent (`entries_returned` / `images_sent`) | |
| Error, if refused (`structured_with_images.error`) | |
| `cache_control` sent (`cache.cache_control`) | |
| Cache calls with `response_format` (`cache.with_response_format`) | |
| Cache write, 1st call (`cache.first.cache_write_tokens`) | |
| Cache read, 2nd call (`cache.second.cache_read_tokens`) | |
| Cache hit (`cache.hit`) | |
| **Decision** (`decision`) | |

Notes (anything unexpected, e.g. a temperature or `max_tokens` refusal):
