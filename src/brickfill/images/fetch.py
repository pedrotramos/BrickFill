"""Guarded image download for the images task (design §4.10). Every request goes through ``net_guard.fetch_public``.

``fetch_public`` is https/443 only, resolves A+AAAA and requires every address to be global, connects to the validated
IP, follows at most three re-validated redirects, caps the bytes, sniffs magic bytes (JPEG/PNG/WebP only: no SVG, GIF,
AVIF) and never honors environment proxies. Failures here are data, not exceptions: a refused or failed candidate comes
back as an outcome with ``IMG_FETCH_FAILED``, and the pipeline moves on (no paid fallback in 1.0: a human can upload).

Policy refusals (blocked address, non-ASCII host, wrong content, too large, HTTP 4xx) are never retried; timeouts,
transport errors and HTTP 5xx are retried ``retries`` times. Logs carry host + path only, never query strings (F19).
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass

from brickfill import net_guard
from brickfill.images.candidates import loggable_ref

log = logging.getLogger(__name__)

IMG_FETCH_FAILED = "IMG_FETCH_FAILED"
IMG_FETCH_BUDGET = "IMG_FETCH_BUDGET"
ALLOWED_KINDS = frozenset({"jpeg", "png", "webp"})
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_PRODUCT_BYTES = 40 * 1024 * 1024
PRODUCT_BUDGET_SECONDS = 90.0
READ_TIMEOUT = 15.0
CONCURRENCY = 4
_TRANSIENT = re.compile(r"^Download (timed out|failed:|answered HTTP 5)")
_ACCEPT = "image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1"


@dataclass(frozen=True)
class FetchOutcome:
    url: str
    content: bytes | None = None
    final_url: str | None = None
    error_code: str | None = None  # IMG_FETCH_FAILED | IMG_FETCH_BUDGET
    reason: str | None = None  # net_guard's fixed message (never contains the URL)

    @property
    def ok(self) -> bool:
        return self.content is not None and self.error_code is None


async def fetch_image(
    url: str,
    *,
    max_bytes: int = MAX_IMAGE_BYTES,
    timeout: float = READ_TIMEOUT,
    retries: int = 1,
    backoff: float = 0.5,
    deadline: float | None = None,
    resolve: net_guard.Resolver | None = None,
    client=None,
) -> FetchOutcome:
    """Download one candidate image; never raises for a failed download."""
    extra = {"deadline": deadline} if deadline is not None else {}
    reason = "unknown"
    for attempt in range(max(0, retries) + 1):
        try:
            content, final_url = await net_guard.fetch_public(
                url, max_bytes, timeout, ALLOWED_KINDS, resolve=resolve, client=client, accept=_ACCEPT, **extra
            )
            return FetchOutcome(url=url, content=content, final_url=final_url)
        except (net_guard.FetchRefused, OSError) as exc:
            reason = str(exc) or type(exc).__name__
            if attempt < retries and _TRANSIENT.match(reason):
                await asyncio.sleep(backoff * (attempt + 1))
                continue
            break
    log.warning("%s ref=%s reason=%s", IMG_FETCH_FAILED, loggable_ref(url), reason)
    return FetchOutcome(url=url, error_code=IMG_FETCH_FAILED, reason=reason)


async def fetch_many(
    urls: Sequence[str],
    *,
    max_total_bytes: int = MAX_PRODUCT_BYTES,
    budget_seconds: float = PRODUCT_BUDGET_SECONDS,
    concurrency: int = CONCURRENCY,
    max_bytes: int = MAX_IMAGE_BYTES,
    timeout: float = READ_TIMEOUT,
    retries: int = 1,
    backoff: float = 0.5,
    resolve: net_guard.Resolver | None = None,
    client=None,
) -> list[FetchOutcome]:
    """Download one product's candidates: outcomes in input order, bounded in bytes, time and concurrency.

    Each download reserves up to ``max_bytes`` of the shared ``max_total_bytes`` before it starts and hands back what it
    did not use, so a few large files cannot take the whole product past the cap. Candidates that find the byte or time
    budget spent come back as ``IMG_FETCH_BUDGET``.
    """
    started = time.monotonic()
    left = max_total_bytes
    gate = asyncio.Semaphore(max(1, concurrency))

    def spent(url: str, reason: str) -> FetchOutcome:
        log.warning("%s ref=%s reason=%s", IMG_FETCH_BUDGET, loggable_ref(url), reason)
        return FetchOutcome(url=url, error_code=IMG_FETCH_BUDGET, reason=reason)

    async def one(url: str) -> FetchOutcome:
        nonlocal left
        async with gate:
            remaining = budget_seconds - (time.monotonic() - started)
            if remaining <= 0:
                return spent(url, "time budget spent")
            if left <= 0:
                return spent(url, "byte budget spent")
            reserve = min(max_bytes, left)
            left -= reserve
            used = 0
            try:
                out = await fetch_image(
                    url,
                    max_bytes=reserve,
                    timeout=timeout,
                    retries=retries,
                    backoff=backoff,
                    deadline=min(net_guard.DEFAULT_DEADLINE, remaining),
                    resolve=resolve,
                    client=client,
                )
                used = len(out.content) if out.content else (reserve if "size limit" in (out.reason or "") else 0)
            except BaseException:
                used = reserve  # cancelled mid-flight: count it as spent
                raise
            finally:
                left += reserve - used
            if out.error_code and reserve < max_bytes and "size limit" in (out.reason or ""):
                return spent(url, "byte budget spent")
            return out

    return list(await asyncio.gather(*(one(u) for u in urls)))
