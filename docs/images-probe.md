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
endpoint to validate it the same way. The script prints a summary and the JSON results (numbers, booleans and fixed
error messages only; never headers, tokens or image payloads). `--output` also writes the JSON (outside the repo); do not commit that
file, copy the values into the table below.

A failed call is recorded as the exception class name (only when it is in a closed list of known names: Python
builtins and the `openai`, `httpx` and `databricks-sdk` error classes, else `Exception`; a class name is never trusted
by its shape), the HTTP status when known, a category (`error_category`) and a
fixed message for that category; the exception's own text is never printed or written (it can echo request headers or
the base64 image body). As a second line of defense, everything printed is scrubbed of header/key/token patterns
(quoted dict forms included), `data:...;base64,` URIs and long base64-like runs, startup and `--output` errors included.
Describing an error never raises: if reading the class name, status or text of an exception fails in any way (even a
hostile object behind them), the probe prints the fixed `Exception: the error could not be described` instead of a
traceback.

**Limits.** These guarantees cover any exception raised by the project's client libraries (`openai`, `httpx`,
`databricks-sdk`) or by the endpoint's responses: their class names, messages, attributes and causes never reach the
output, and no traceback is printed (a Ctrl-C exits 130 silently; any other unexpected stop prints
`Probe stopped: <known class name or Exception>` and exits 1). The script does not claim to defend against
attacker-controlled code already running in the same Python process; such code can read the credentials directly.

Only two failures are findings: a 4xx naming image input as unsupported on the image call (`NO_VISION`), and a 4xx
naming `response_format` as unsupported on the structured call (`TOLERANT`). Any other failed call, on any of the five
calls, makes the run `INCONCLUSIVE`.

**The probe stops at `NO_VISION`.** When the image call (call 1) yields that finding, calls 2-5 are not made: they all
carry images, so they are moot, and no later failure can hide behind the finding. Their records say
`error_category: SKIPPED` and `skipped_calls` lists them. The probe makes **at most five calls** in every case (five
when call 1 does not end it, one when it does).

Exit codes: `0` the probe ran and the endpoint takes images (`STRUCTURED` or `TOLERANT`); `1` the endpoint rejected
image input with a 4xx that names image input as unsupported (`NO_VISION`); `2` `INCONCLUSIVE` (an auth failure such as
an expired login, 401/403, 429, 5xx, a network error or timeout, an unexplained 4xx on any call, or any other
error; `inconclusive_calls` names the calls), the probe could not start, or `--output` could not be written (the
results were printed to stdout first). On `2`, fix the cause and re-run; the result says nothing about the endpoint. `1` is also used for an unexpected stop
(`Probe stopped: ...`, see Limits) and `130` for a Ctrl-C; neither prints results.

## Decision for IMG-3

| `decision` | Meaning | IMG-3 parse path |
|------------|---------|------------------|
| `STRUCTURED` | `response_format` with images accepted and the answer is valid JSON | strict `response_format` on the vision call; pydantic validation still runs |
| `TOLERANT` | image input accepted, but the structured call got a 4xx naming `response_format` as unsupported, or its answer is not valid JSON; every other call succeeded | no `response_format`; the tolerant path in `agent.py` (`_extract_json` → `_keep_valid_items` → one repair turn) |
| `NO_VISION` | a 4xx on the image call that names image input as unsupported | choose another `images_model_endpoint`; `check_vision_model()` must fail the run before any paid request |
| `INCONCLUSIVE` | any failed call that is not one of the two findings above: auth, rate limit, 5xx, network, an unexplained 4xx (e.g. an unknown field or a refused `cache_control`), anything else | none: fix the cause and re-run |

If `cache.hit` is `false`, IMG-3 still works but the rubric is paid in full on every product: record it and size the
cost estimate (design §4.10 "Cost control") with the measured `tokens_per_image`.

## Results

One block per endpoint probed.

### `databricks-claude-sonnet-5-5` — `2026-12-14`, workspace `fe-vm-lojinha-do-tio-pedro` (dev), run by the orchestrator with the owner's authorization

| Field (JSON path) | Value |
|-------------------|-------|
| Image input accepted (`image_input.accepted`) | `true` |
| Error, if refused (`image_input.error_category`, `.status_code`) | none |
| Tokens per 1024 px image (`tokens_per_image`) | 1372 (the image call took 1391 prompt tokens against the text baseline's 19; two JPEG q80 images of 28088 and 21492 bytes) |
| Text baseline prompt tokens (`text_baseline.usage.prompt_tokens`) | 19 |
| `response_format` with images accepted (`structured_with_images.accepted`) | `false` |
| Answer valid JSON (`structured_with_images.valid_json`) | n/a (the call was refused) |
| Entries returned / images sent (`entries_returned` / `images_sent`) | n/a / 2 |
| Error, if refused (`structured_with_images.error_category`, `.status_code`) | `FORMAT_UNSUPPORTED`, 400 (`BadRequestError`: the endpoint rejects `response_format` / `json_schema` for this request) |
| `cache_control` sent (`cache.cache_control`) | `true` |
| Cache calls with `response_format` (`cache.with_response_format`) | `false` (the structured call was refused, so the cache calls ran without it) |
| Cache write, 1st call (`cache.first.cache_write_tokens`) | 7076 (prompt tokens 8452, cache read 0; rubric of 20377 characters) |
| Cache read, 2nd call (`cache.second.cache_read_tokens`) | 7076 (prompt tokens 8452, cache write 0) |
| Cache hit (`cache.hit`) | `true` |
| Inconclusive calls (`inconclusive_calls`) | none (skipped calls: none) |
| **Decision** (`decision`) | **`TOLERANT`** |

Notes: image input and prompt caching work; structured output cannot be combined with images on this endpoint, so IMG-3
uses the tolerant path (no `response_format`; extract the first JSON object, keep the valid items, one repair turn). That
is already the default of `VisionSettings.parse_mode`, so nothing changes in code. Cost sizing: about 1.4k prompt tokens
per 1024 px image; the rubric, about 7k tokens, is read from the cache after the first call. The probe itself cost about
15k input tokens.
