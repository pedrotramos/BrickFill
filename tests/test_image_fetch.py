"""IMG-2 fetch: every download goes through net_guard.fetch_public; failures become IMG_FETCH_FAILED, never exceptions."""

from __future__ import annotations

import asyncio
import http.server
import logging
import threading
from typing import ClassVar

import httpx
from fixtures.images import generated as gen

from brickfill.images import fetch as fetch_mod
from brickfill.images.fetch import FetchOutcome, fetch_image, fetch_many

PUBLIC_IP = "93.184.215.14"
URL = "https://cdn.example.com/p/a.jpg?token=SECRET123"
JPEG = gen.white_background()


async def public(host: str, port: int) -> list[str]:
    return [PUBLIC_IP]


def client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


def ok_handler(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, content=JPEG, headers={"content-type": "image/jpeg"})


def test_success_returns_bytes_and_the_final_url():
    out = run(fetch_image(URL, resolve=public, client=client(ok_handler)))
    assert isinstance(out, FetchOutcome)
    assert out.ok and out.content == JPEG and out.error_code is None
    assert out.final_url == URL


def test_only_jpeg_png_webp_are_requested_from_net_guard(monkeypatch):
    seen = {}

    async def fake(url, max_bytes, timeout, allow, **kw):
        seen.update(max_bytes=max_bytes, timeout=timeout, allow=allow)
        return JPEG, url

    monkeypatch.setattr(fetch_mod.net_guard, "fetch_public", fake)
    assert run(fetch_image(URL)).ok
    assert seen["allow"] == frozenset({"jpeg", "png", "webp"})
    assert seen["max_bytes"] == 10 * 1024 * 1024


def test_gif_svg_and_html_are_refused_as_fetch_failures():
    for body in (gen.animated_gif(), gen.svg(), b"<html>" + b"x" * 2000):
        calls = []

        def handler(request, body=body, calls=calls):
            calls.append(1)
            return httpx.Response(200, content=body)

        out = run(fetch_image(URL, resolve=public, client=client(handler)))
        assert not out.ok and out.error_code == "IMG_FETCH_FAILED" and out.content is None
        assert len(calls) == 1  # a policy refusal is not retried


def test_oversized_download_is_refused():
    out = run(fetch_image(URL, max_bytes=1000, resolve=public, client=client(ok_handler)))
    assert out.error_code == "IMG_FETCH_FAILED"


def test_non_ascii_host_is_logged_as_fetch_failed_and_never_retried(caplog, monkeypatch):
    calls = []
    real = fetch_mod.net_guard.fetch_public

    async def counting(*a, **kw):
        calls.append(a[0])
        return await real(*a, **kw)

    monkeypatch.setattr(fetch_mod.net_guard, "fetch_public", counting)
    transport_hits = []

    def handler(request):
        transport_hits.append(1)
        return httpx.Response(200, content=JPEG)

    with caplog.at_level(logging.WARNING, logger="brickfill.images.fetch"):
        out = run(
            fetch_image("https://exämple.com/a.jpg?k=SECRET123", resolve=public, client=client(handler), backoff=0)
        )
    assert out.error_code == "IMG_FETCH_FAILED"
    assert len(calls) == 1 and transport_hits == []
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "IMG_FETCH_FAILED" in text
    assert "SECRET123" not in text and "https://" not in text  # host + path only (F19)


def test_transient_server_error_is_retried_once_but_not_a_404():
    seq = [503, 200]
    hits = []

    def flaky(request):
        hits.append(1)
        status = seq.pop(0)
        return httpx.Response(status, content=JPEG if status == 200 else b"")

    out = run(fetch_image(URL, resolve=public, client=client(flaky), backoff=0))
    assert out.ok and len(hits) == 2

    hits.clear()

    def missing(request):
        hits.append(1)
        return httpx.Response(404)

    out = run(fetch_image(URL, resolve=public, client=client(missing), backoff=0))
    assert out.error_code == "IMG_FETCH_FAILED" and len(hits) == 1


def test_retries_are_bounded():
    hits = []

    def down(request):
        hits.append(1)
        return httpx.Response(503)

    out = run(fetch_image(URL, resolve=public, client=client(down), backoff=0, retries=1))
    assert out.error_code == "IMG_FETCH_FAILED" and len(hits) == 2


class _Counter(http.server.BaseHTTPRequestHandler):
    hits: ClassVar[list[str]] = []

    def do_GET(self):
        type(self).hits.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.end_headers()
        self.wfile.write(JPEG)

    def log_message(self, *args):
        pass


def test_hostile_loopback_server_is_never_contacted():
    _Counter.hits = []
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Counter)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]

        async def rebinding(host, p):  # a public-looking name that resolves to the loopback server
            return ["127.0.0.1"]

        outcomes = [
            run(fetch_image(f"http://127.0.0.1:{port}/a.jpg", backoff=0)),
            run(fetch_image(f"https://127.0.0.1:{port}/a.jpg", backoff=0)),
            run(fetch_image("https://127.0.0.1/a.jpg", backoff=0)),
            run(fetch_image("https://localhost/a.jpg", backoff=0)),
            run(fetch_image("https://evil.example.com/a.jpg", resolve=rebinding, backoff=0)),
        ]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
    assert [o.error_code for o in outcomes] == ["IMG_FETCH_FAILED"] * 5
    assert _Counter.hits == []


def test_fetch_many_keeps_order_and_isolates_failures():
    def handler(request: httpx.Request) -> httpx.Response:
        if "bad" in request.url.path:
            return httpx.Response(404)
        return httpx.Response(200, content=JPEG)

    urls = [f"https://cdn.example.com/{n}.jpg" for n in ("a", "bad", "c")]
    outs = run(fetch_many(urls, resolve=public, client=client(handler), backoff=0))
    assert [o.url for o in outs] == urls
    assert [o.ok for o in outs] == [True, False, True]


def test_fetch_many_respects_the_concurrency_cap():
    state = {"now": 0, "peak": 0}

    async def slow(request: httpx.Request) -> httpx.Response:
        state["now"] += 1
        state["peak"] = max(state["peak"], state["now"])
        await asyncio.sleep(0.02)
        state["now"] -= 1
        return httpx.Response(200, content=JPEG)

    urls = [f"https://cdn.example.com/{i}.jpg" for i in range(10)]
    outs = run(fetch_many(urls, resolve=public, client=client(slow), concurrency=3))
    assert all(o.ok for o in outs)
    assert state["peak"] <= 3


def test_fetch_many_total_byte_budget():
    body = JPEG + b"\x00" * (6 * 1024 * 1024)

    def big(request):
        return httpx.Response(200, content=body)

    urls = [f"https://cdn.example.com/{i}.jpg" for i in range(3)]
    outs = run(fetch_many(urls, resolve=public, client=client(big), concurrency=1, max_total_bytes=10 * 1024 * 1024))
    assert [o.ok for o in outs] == [True, False, False]
    assert {o.error_code for o in outs[1:]} == {"IMG_FETCH_BUDGET"}
    assert sum(len(o.content or b"") for o in outs) <= 10 * 1024 * 1024


def test_fetch_many_time_budget_spent_marks_the_rest():
    outs = run(fetch_many([URL, URL], resolve=public, client=client(ok_handler), budget_seconds=0))
    assert [o.error_code for o in outs] == ["IMG_FETCH_BUDGET"] * 2


def test_fetch_many_empty_input():
    assert run(fetch_many([])) == []


# --- QA FAIL on 176f656: one absolute product deadline, failed reads charged, partial streams ------------------------


def partial_stream(size: int, hits: list[int]):
    """A response that sends ``size`` bytes of JPEG and then drops the connection."""

    async def body():
        hits.append(1)
        yield JPEG[:size]
        raise httpx.ReadError("connection reset")

    return body


def test_product_deadline_is_absolute_across_retries_and_backoff():
    hits = []

    async def slow_503(request):
        hits.append(1)
        await asyncio.sleep(0.15)
        return httpx.Response(503)

    loop_started = asyncio.new_event_loop()
    try:
        t0 = loop_started.time()
        outs = loop_started.run_until_complete(
            fetch_many([URL], resolve=public, client=client(slow_503), retries=5, backoff=0.2, budget_seconds=0.4)
        )
        elapsed = loop_started.time() - t0
    finally:
        loop_started.close()
    assert outs[0].error_code == "IMG_FETCH_BUDGET"
    assert elapsed < 0.4 + 0.15  # never a fresh 0.4 s per attempt, never a backoff past the deadline
    assert len(hits) <= 2


def test_backoff_never_sleeps_past_the_deadline():
    def down(request):
        return httpx.Response(503)

    loop = asyncio.new_event_loop()
    try:
        t0 = loop.time()
        out = loop.run_until_complete(
            fetch_image(URL, resolve=public, client=client(down), retries=3, backoff=5.0, deadline=0.2)
        )
        elapsed = loop.time() - t0
    finally:
        loop.close()
    assert out.error_code == "IMG_FETCH_BUDGET"
    assert elapsed < 0.5


def test_failed_partial_reads_count_against_the_product_byte_budget():
    hits: list[int] = []

    def handler(request):
        return httpx.Response(200, content=partial_stream(100, hits)())

    urls = [f"https://cdn.example.com/{i}.jpg" for i in range(12)]
    outs = run(fetch_many(urls, resolve=public, client=client(handler), concurrency=1, retries=0, max_total_bytes=1000))
    assert outs[-1].error_code == "IMG_FETCH_BUDGET"
    assert sum(o.received for o in outs) <= 1000
    assert len(hits) <= 10  # 100 bytes each: the budget allows ten reads at most


def test_retried_partial_reads_are_all_charged():
    hits: list[int] = []

    def handler(request):
        return httpx.Response(200, content=partial_stream(100, hits)())

    out = run(fetch_image(URL, resolve=public, client=client(handler), retries=2, backoff=0))
    assert out.error_code == "IMG_FETCH_FAILED"
    assert len(hits) == 3 and out.received == 300


def test_net_guard_reports_bytes_received_on_a_failed_read():
    from brickfill.net_guard import FetchRefused, fetch_public

    hits: list[int] = []

    def handler(request):
        return httpx.Response(200, content=partial_stream(100, hits)())

    try:
        run(fetch_public(URL, 10_000, 5.0, frozenset({"jpeg"}), resolve=public, client=client(handler)))
    except FetchRefused as exc:
        assert exc.received == 100
    else:
        raise AssertionError("a dropped connection must be refused")
    assert FetchRefused("plain").received == 0  # backward compatible: existing raisers need no change
