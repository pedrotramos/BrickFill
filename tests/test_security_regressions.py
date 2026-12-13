"""QA-3 security regressions for the job side: the SSRF closure (net_guard F3/T-01) and hostile image bytes (F16/T-03).

Each test name says which control it protects and would fail if that control were removed. Offline and deterministic:
a loopback ``http.server`` that counts its hits proves a refusal really refuses, fake DNS and ``httpx.MockTransport``
drive the protocol cases (redirects, rebinding) and count the requests that reach the "network".
"""

from __future__ import annotations

import asyncio
import http.server
import io
import threading
from typing import ClassVar

import httpx
import pytest
from PIL import Image

from brickfill.images.fetch import IMG_FETCH_FAILED, fetch_image
from brickfill.images.measure import MAX_PIXELS, ImageRejected, decode_image
from brickfill.net_guard import FetchRefused, fetch_public

IMAGES = frozenset({"jpeg", "png", "webp"})
PUBLIC_IP = "93.184.215.14"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64


def run(coro):
    return asyncio.run(coro)


async def public_dns(host, port):
    return [PUBLIC_IP]


async def loopback_dns(host, port):
    return ["127.0.0.1"]


def real_png(size=(8, 8)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, "white").save(out, "PNG")
    return out.getvalue()


# --- a counting loopback server: a refused request must never reach it ---------------------------------------


class _Counter(http.server.BaseHTTPRequestHandler):
    hits: ClassVar[list[str]] = []

    def do_GET(self):
        type(self).hits.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.end_headers()
        self.wfile.write(PNG)

    def log_message(self, *args):
        pass


@pytest.fixture
def loopback():
    handler = type("Handler", (_Counter,), {"hits": []})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server.server_address[1], handler.hits
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


def real_fetch(url, resolve=None):
    # no client injected: the real transport would reach the loopback server if the guard let the request through
    return run(fetch_public(url, max_bytes=10_000, timeout=2, allow_content_types=IMAGES, resolve=resolve))


def test_net_guard_never_contacts_loopback_private_or_metadata_hosts_over_a_real_socket(loopback):
    port, hits = loopback
    cases = [
        f"https://127.0.0.1:{port}/a.png",  # loopback literal (and non-443 port)
        "https://127.0.0.1/a.png",
        "https://[::1]/a.png",
        "https://[::ffff:127.0.0.1]/a.png",  # IPv4-mapped loopback
        "https://10.1.2.3/a.png",
        "https://172.16.0.9/a.png",
        "https://192.168.0.10/a.png",
        "https://169.254.169.254/latest/meta-data/",  # cloud metadata
        "https://metadata.google.internal/computeMetadata/v1/",  # metadata host name
        "https://localhost/a.png",
        "https://printer.local/a.png",
        "https://0x7f.0.0.1/a.png",  # non-canonical IPv4 spellings
        "https://2130706433/a.png",
        "https://127.1/a.png",
    ]
    for url in cases:
        with pytest.raises(FetchRefused):
            real_fetch(url)
    assert hits == []


def test_net_guard_refuses_a_name_that_resolves_to_loopback_even_when_it_looks_public(loopback):
    _port, hits = loopback
    with pytest.raises(FetchRefused):
        real_fetch("https://cdn.example.com/a.png", resolve=loopback_dns)
    assert hits == []


@pytest.mark.parametrize(
    "url",
    [
        "http://cdn.example.com/a.png",  # non-https
        "ftp://cdn.example.com/a.png",
        "file:///etc/passwd",
        "gopher://cdn.example.com/",
        "//cdn.example.com/a.png",
        "https://cdn.example.com:8443/a.png",  # non-443 port
        "https://cdn.example.com:80/a.png",
        "https://user:pw@cdn.example.com/a.png",  # userinfo
        "https://user@cdn.example.com/a.png",
        "https://cdn.example.com@127.0.0.1/a.png",  # userinfo that hides the real host
        "https://cdn.example.com\\@127.0.0.1/a.png",  # backslash confusion
        "https://exämple.com/a.png",  # IDN must arrive as punycode
        "https://ехample.com/a.png",  # Cyrillic homoglyph
        "https://cdn.example.com/a\r\nHost: evil.example/",  # header injection through the URL
        "https://cdn.example.com/a b.png",
        "",
    ],
)
def test_net_guard_refuses_the_url_before_any_dns_or_request(url):
    calls: list[str] = []

    async def spy(host, port):
        calls.append(host)
        return [PUBLIC_IP]

    def handler(request):
        calls.append("request")
        return httpx.Response(200, content=PNG)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                url, max_bytes=1000, timeout=2, allow_content_types=IMAGES, resolve=spy, client=http_client
            )

    with pytest.raises(FetchRefused):
        run(go())
    assert calls == []


@pytest.mark.parametrize(
    "answers",
    [
        ["10.0.0.5"],
        ["127.0.0.1"],
        ["169.254.169.254"],
        ["::1"],
        ["fe80::1"],
        ["::ffff:10.0.0.1"],
        [PUBLIC_IP, "10.0.0.5"],  # one private answer among public ones is enough to refuse (dns rebinding mix)
        ["10.0.0.5", PUBLIC_IP],
        [],
    ],
)
def test_net_guard_requires_every_dns_answer_to_be_public(answers):
    seen: list[str] = []

    async def resolve(host, port):
        return answers

    def handler(request):
        seen.append(str(request.url))
        return httpx.Response(200, content=PNG)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=resolve,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())
    assert seen == []


@pytest.mark.parametrize(
    "target",
    [
        "https://127.0.0.1/secret.png",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.7/a.png",
        "http://cdn.example.com/a.png",  # downgrade
        "https://cdn.example.com:8443/a.png",
        "https://user:pw@cdn.example.com/a.png",
        "https://localhost/a.png",
    ],
)
def test_net_guard_revalidates_every_redirect_hop_so_a_redirect_cannot_reach_a_private_target(target):
    hops: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hops.append(request.url.host)
        if request.url.host == PUBLIC_IP:
            return httpx.Response(302, headers={"location": target})
        return httpx.Response(200, content=PNG)  # only reached if the guard failed

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=public_dns,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())
    assert hops == [PUBLIC_IP]  # the first hop was made, the second never


def test_net_guard_redirect_to_a_name_that_now_resolves_privately_is_refused_dns_rebinding():
    answers = {"cdn.example.com": [PUBLIC_IP], "rebind.example.com": ["192.168.1.20"]}
    hops: list[str] = []

    async def resolve(host, port):
        return answers[host]

    def handler(request: httpx.Request) -> httpx.Response:
        hops.append(request.url.host)
        return httpx.Response(302, headers={"location": "https://rebind.example.com/a.png"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=resolve,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())
    assert hops == [PUBLIC_IP]


def test_net_guard_connects_to_the_validated_ip_not_to_a_second_dns_answer():
    calls = {"n": 0}
    connected: list[str] = []

    async def resolve(host, port):
        calls["n"] += 1
        return [PUBLIC_IP] if calls["n"] == 1 else ["127.0.0.1"]  # rebinding: the second lookup is hostile

    def handler(request: httpx.Request) -> httpx.Response:
        connected.append(request.url.host)
        assert request.headers["host"] == "cdn.example.com"  # the name stays in Host/SNI
        return httpx.Response(200, content=PNG)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=resolve,
                client=http_client,
            )

    content, _ = run(go())
    assert content == PNG and connected == [PUBLIC_IP] and calls["n"] == 1


def test_net_guard_more_than_three_redirects_is_refused():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "https://cdn.example.com/next"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=public_dns,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())


def test_net_guard_ignores_the_environment_proxy(monkeypatch, loopback):
    port, hits = loopback
    for name in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{port}")
    with pytest.raises(FetchRefused):
        run(fetch_public("https://127.0.0.1/a.png", 1000, 2, IMAGES))
    assert hits == []  # nothing was sent to the "proxy" either


# --- upload / download type confusion: magic bytes, size cap, zero bytes ---------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        b"",  # zero bytes
        b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
        b"<!doctype html><html><script>alert(1)</script></html>",
        b"GIF89a" + b"\x00" * 32,
        b"\x00\x00\x00\x20ftypavif" + b"\x00" * 32,
        b"PK\x03\x04" + b"\x00" * 32,  # zip
        b"MZ" + b"\x00" * 32,  # executable
        b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 32,  # RIFF that is not WebP
        b"  \xff\xd8\xff\xe0" + b"\x00" * 16,  # a JPEG signature that is not at byte 0
    ],
)
def test_net_guard_sniffs_magic_bytes_so_a_declared_image_type_cannot_smuggle_other_content(body):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body, headers={"content-type": "image/png"})  # the header lies

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=public_dns,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())


def test_net_guard_size_cap_stops_an_oversized_body_even_when_it_lies_about_its_length():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=PNG + b"\x00" * 50_000, headers={"content-length": "10"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
            return await fetch_public(
                "https://cdn.example.com/a.png",
                max_bytes=1000,
                timeout=2,
                allow_content_types=IMAGES,
                resolve=public_dns,
                client=http_client,
            )

    with pytest.raises(FetchRefused):
        run(go())


def test_fetch_image_turns_every_refusal_into_img_fetch_failed_and_never_raises(loopback):
    port, hits = loopback
    for url in (f"https://127.0.0.1:{port}/a.png", "http://cdn.example.com/a.png", "https://u:p@cdn.example.com/a.png"):
        out = run(fetch_image(url, retries=0))
        assert out.error_code == IMG_FETCH_FAILED and out.content is None
    assert hits == []


def test_decoder_refuses_a_decompression_bomb_by_its_header_before_decoding():
    side = int(MAX_PIXELS**0.5) + 100
    out = io.BytesIO()
    Image.new("1", (side, side)).save(out, "PNG")  # 1-bit, tiny on the wire, over the pixel cap when decoded
    with pytest.raises(ImageRejected) as caught:
        decode_image(out.getvalue())
    assert caught.value.code == "IMG_TOO_MANY_PIXELS"


@pytest.mark.parametrize(
    "body",
    [b"", b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"GIF89a\x01\x00\x01\x00\x00\x00\x00;", real_png()[:20]],
)
def test_decoder_refuses_empty_non_image_and_truncated_bytes(body):
    with pytest.raises(ImageRejected):
        decode_image(body)


def test_decoder_refuses_an_animated_image():
    frames = [Image.new("RGB", (16, 16), colour) for colour in ("red", "blue")]
    out = io.BytesIO()
    frames[0].save(out, "WEBP", save_all=True, append_images=frames[1:], duration=50)
    with pytest.raises(ImageRejected) as caught:
        decode_image(out.getvalue())
    assert caught.value.code == "IMG_ANIMATED"
