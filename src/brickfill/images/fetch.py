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
    received: int = 0  # body bytes read off the wire over every attempt, failed and partial ones included

    @property
    def ok(self) -> bool:
        return self.content is not None and self.error_code is None


def _budget(url: str, reason: str, received: int) -> FetchOutcome:
    log.warning("%s ref=%s reason=%s", IMG_FETCH_BUDGET, loggable_ref(url), reason)
    return FetchOutcome(url=url, error_code=IMG_FETCH_BUDGET, reason=reason, received=received)


async def fetch_image(
    url: str,
    *,
    max_bytes: int = MAX_IMAGE_BYTES,
    timeout: float = READ_TIMEOUT,
    retries: int = 1,
    backoff: float = 0.5,
    deadline: float | None = None,
    deadline_at: float | None = None,
    resolve: net_guard.Resolver | None = None,
    client=None,
) -> FetchOutcome:
    """Download one candidate image; never raises for a failed download.

    ``deadline`` (seconds from now) or ``deadline_at`` (``time.monotonic()`` instant) bound every attempt, backoff and
    retry together: each attempt gets only the time left, a backoff never sleeps past it, and once it has passed the
    outcome is ``IMG_FETCH_BUDGET``. ``max_bytes`` is the byte budget of all attempts together: bytes a failed or partial
    attempt read are charged, and a retry may read only what is left (``IMG_FETCH_BUDGET`` once it is spent).
    """
    if deadline is not None:
        start_bound = time.monotonic() + deadline
        deadline_at = start_bound if deadline_at is None else min(deadline_at, start_bound)
    received = 0
    reason = "unknown"
    for attempt in range(max(0, retries) + 1):
        remaining = net_guard.DEFAULT_DEADLINE if deadline_at is None else deadline_at - time.monotonic()
        if remaining <= 0:
            return _budget(url, "time budget spent", received)
        if received >= max_bytes:
            return _budget(url, "byte budget spent", received)
        try:
            content, final_url = await net_guard.fetch_public(
                url,
                max_bytes - received,
                timeout,
                ALLOWED_KINDS,
                resolve=resolve,
                client=client,
                accept=_ACCEPT,
                deadline=min(net_guard.DEFAULT_DEADLINE, remaining),
            )
            return FetchOutcome(url=url, content=content, final_url=final_url, received=received + len(content))
        except (net_guard.FetchRefused, OSError) as exc:
            received += getattr(exc, "received", 0)
            reason = str(exc) or type(exc).__name__
            if deadline_at is not None and time.monotonic() >= deadline_at:
                return _budget(url, "time budget spent", received)
            if attempt < retries and _TRANSIENT.match(reason):
                pause = backoff * (attempt + 1)
                if deadline_at is not None:
                    pause = min(pause, max(0.0, deadline_at - time.monotonic()))
                await asyncio.sleep(pause)
                continue
            break
    log.warning("%s ref=%s reason=%s", IMG_FETCH_FAILED, loggable_ref(url), reason)
    return FetchOutcome(url=url, error_code=IMG_FETCH_FAILED, reason=reason, received=received)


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

    ``budget_seconds`` is one absolute deadline for the whole product (waits for a concurrency slot, attempts, backoffs
    and retries included). Each download reserves up to ``max_bytes`` of the shared ``max_total_bytes`` before it starts
    and hands back only what it did not read: failed and partial reads are charged like successful ones, so a host that
    drops every connection cannot take the product past the cap. Candidates that find the byte or time budget spent come
    back as ``IMG_FETCH_BUDGET``.
    """
    deadline_at = time.monotonic() + budget_seconds
    left = max_total_bytes
    gate = asyncio.Semaphore(max(1, concurrency))

    async def one(url: str) -> FetchOutcome:
        nonlocal left
        async with gate:
            if time.monotonic() >= deadline_at:
                return _budget(url, "time budget spent", 0)
            if left <= 0:
                return _budget(url, "byte budget spent", 0)
            reserve = min(max_bytes, left)
            left -= reserve
            used = reserve  # cancelled mid-flight: count the whole reservation as spent
            try:
                out = await fetch_image(
                    url,
                    max_bytes=reserve,
                    timeout=timeout,
                    retries=retries,
                    backoff=backoff,
                    deadline_at=deadline_at,
                    resolve=resolve,
                    client=client,
                )
                used = min(reserve, out.received)
            finally:
                left += reserve - used
            if out.error_code == IMG_FETCH_FAILED and reserve < max_bytes and "size limit" in (out.reason or ""):
                return _budget(
                    url, "byte budget spent", out.received
                )  # it only failed because the product cap was near
            return out

    return list(await asyncio.gather(*(one(u) for u in urls)))
