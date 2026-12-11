"""net_guard.fetch_public: SSRF guard (https/443, all-global DNS, pinned IP, hand-followed redirects, caps, sniffing).

Fake DNS and ``httpx.MockTransport`` for the protocol; a real loopback ``http.server`` proves a block really blocks.
"""

from __future__ import annotations

import asyncio
import http.server
import socket
import threading
from typing import ClassVar

import httpx
import pytest

from brickfill.net_guard import FetchRefused, fetch_public, is_public_address

PUBLIC_IP = "93.184.215.14"
PUBLIC_IP_6 = "2606:2800:220:1:248:1893:25c8:1946"
URL = "https://cdn.example.com/img/a.png"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 64
IMAGES = frozenset({"jpeg", "png", "webp"})


def run(coro):
    return asyncio.run(coro)


async def public_dns(host, port):
    return [PUBLIC_IP]


def fetch(handler, url=URL, resolve=public_dns, max_bytes=1_000_000, allow=IMAGES, **options):
    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await fetch_public(
                url, max_bytes=max_bytes, timeout=5, allow_content_types=allow, resolve=resolve, client=http, **options
            )

    return run(go())


def ok(request):
    return httpx.Response(200, content=PNG)


# --- what is public ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "127.1.2.3",
        "10.0.0.5",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "169.254.169.254",
        "169.254.0.1",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "::",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "64:ff9b::7f00:1",  # NAT64 of 127.0.0.1
        "64:ff9b::a9fe:a9fe",  # NAT64 of 169.254.169.254
        "2002:7f00:1::",  # 6to4 of 127.0.0.1
        "not-an-address",
        "",
    ],
)
def test_non_public_addresses(address):
    assert not is_public_address(address)


@pytest.mark.parametrize("address", [PUBLIC_IP, PUBLIC_IP_6, "8.8.8.8", "::ffff:93.184.215.14", "64:ff9b::5db8:d70e"])
def test_public_addresses(address):
    assert is_public_address(address)


# --- what is refused before any request -------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "http://cdn.example.com/a.png",
        "ftp://cdn.example.com/a.png",
        "file:///etc/passwd",
        "https://cdn.example.com:8443/a.png",
        "https://cdn.example.com:80/a.png",
        "https://user:pw@cdn.example.com/a.png",
        "https://localhost/a.png",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://metadata/computeMetadata/v1/",
        "https://printer.local/a.png",
        "https://host.corp/a.png",
        "https://127.0.0.1/a.png",
        "https://10.0.0.5/a.png",
        "https://169.254.169.254/latest/meta-data/",
        "https://[::1]/a.png",
        "https://[fc00::1]/a.png",
        "https://[::ffff:127.0.0.1]/a.png",
        "https://2130706433/a.png",
        "https:///a.png",
        "",
        "not a url",
    ],
)
def test_url_is_refused_without_a_request(url):
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, content=PNG)

    with pytest.raises(FetchRefused):
        fetch(handler, url)
    assert seen == []


def test_name_resolving_to_a_private_address_is_refused_even_when_one_answer_is_public():
    async def dns(host, port):
        return [PUBLIC_IP, "169.254.169.254"]

    seen = []
    with pytest.raises(FetchRefused, match="non-public"):
        fetch(lambda request: seen.append(request) or httpx.Response(200, content=PNG), resolve=dns)
    assert seen == []


@pytest.mark.parametrize("answer", ["::1", "fc00::1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "10.1.2.3"])
def test_ipv6_and_mapped_answers_are_checked_too(answer):
    async def dns(host, port):
        return [PUBLIC_IP_6, answer]

    with pytest.raises(FetchRefused, match="non-public"):
        fetch(ok, resolve=dns)


def test_name_that_does_not_resolve_or_resolves_to_nothing_is_refused():
    async def gone(host, port):
        raise socket.gaierror(8, "nodename nor servname provided, or not known")

    async def empty(host, port):
        return []

    for dns in (gone, empty):
        with pytest.raises(FetchRefused, match="does not resolve"):
            fetch(ok, resolve=dns)


# --- the connection is pinned to the validated address ----------------------------------------------------------


def test_connects_to_the_validated_ip_keeping_host_and_sni():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, content=PNG)

    assert fetch(handler)[0] == PNG
    (request,) = seen
    assert request.url.host == PUBLIC_IP and request.url.path == "/img/a.png"
    assert request.headers["host"] == "cdn.example.com"
    assert request.extensions["sni_hostname"] == "cdn.example.com"


def test_ipv6_answer_is_pinned_with_brackets():
    async def dns(host, port):
        return [PUBLIC_IP_6]

    seen = []
    fetch(lambda request: seen.append(request) or httpx.Response(200, content=PNG), resolve=dns)
    assert seen[0].url.host == PUBLIC_IP_6 and seen[0].headers["host"] == "cdn.example.com"


def test_rebinding_the_second_answer_is_never_used():
    """The resolver answers public once, then private: the request goes to the first answer and DNS is asked once."""
    calls = []

    async def rebinding(host, port):
        calls.append(host)
        return [PUBLIC_IP] if len(calls) == 1 else ["127.0.0.1"]

    seen = []
    assert fetch(lambda request: seen.append(request.url.host) or httpx.Response(200, content=PNG), resolve=rebinding)
    assert seen == [PUBLIC_IP] and calls == ["cdn.example.com"]


def test_rebinding_on_a_redirect_hop_is_caught_by_the_per_hop_validation():
    answers = {"cdn.example.com": [[PUBLIC_IP]], "other.example.net": [[PUBLIC_IP], ["127.0.0.1"]]}

    async def dns(host, port):
        return answers[host].pop(0)

    def handler(request):
        if request.headers["host"] == "cdn.example.com":
            return httpx.Response(302, headers={"location": "https://other.example.net/x.png"})
        return httpx.Response(200, content=PNG)

    assert fetch(handler, resolve=dns)[1] == "https://other.example.net/x.png"  # one lookup per host, the first answer


# --- redirects --------------------------------------------------------------------------------------------------


def test_redirects_are_followed_and_the_final_url_returned():
    def handler(request):
        if request.url.path == "/img/a.png":
            return httpx.Response(301, headers={"location": "/v2/a.png"})
        return httpx.Response(200, content=JPEG)

    content, final = fetch(handler)
    assert content == JPEG and final == "https://cdn.example.com/v2/a.png"


@pytest.mark.parametrize(
    "target",
    [
        "http://cdn.example.com/a.png",
        "https://internal.example.net/a.png",
        "https://169.254.169.254/latest/meta-data/",
        "https://cdn.example.com:8443/a.png",
        "file:///etc/passwd",
    ],
)
def test_redirect_to_a_forbidden_target_is_refused(target):
    async def dns(host, port):
        return ["192.168.0.10"] if host == "internal.example.net" else [PUBLIC_IP]

    def handler(request):
        if request.headers["host"] == "cdn.example.com" and request.url.path == "/img/a.png":
            return httpx.Response(302, headers={"location": target})
        raise AssertionError(f"the forbidden target was requested: {request.url}")

    with pytest.raises(FetchRefused):
        fetch(handler, resolve=dns)


def test_at_most_three_redirects():
    hops = []

    def handler(request):
        hops.append(request.url.path)
        return httpx.Response(302, headers={"location": f"/{len(hops)}"})

    with pytest.raises(FetchRefused, match="redirects"):
        fetch(handler)
    assert len(hops) == 4  # the first request plus three redirects

    chain = {"/img/a.png": "/1", "/1": "/2", "/2": "/3"}
    ok_after_three = lambda request: (
        httpx.Response(302, headers={"location": chain[request.url.path]})
        if request.url.path in chain
        else httpx.Response(200, content=PNG)
    )
    assert fetch(ok_after_three)[0] == PNG


def test_redirect_without_location_is_refused():
    with pytest.raises(FetchRefused, match="(?i)redirect"):
        fetch(lambda request: httpx.Response(302))


def test_http_errors_are_refused():
    with pytest.raises(FetchRefused, match="HTTP 404"):
        fetch(lambda request: httpx.Response(404))


# --- caps and sniffing ------------------------------------------------------------------------------------------


def test_declared_and_streamed_size_caps():
    with pytest.raises(FetchRefused, match="size limit"):
        fetch(lambda request: httpx.Response(200, headers={"content-length": str(10**9)}, content=PNG))
    with pytest.raises(FetchRefused, match="size limit"):
        fetch(lambda request: httpx.Response(200, content=PNG + b"0" * 5000), max_bytes=4096)


def test_streaming_stops_reading_at_the_cap():
    pulled = []

    class Endless(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield PNG
            for _ in range(10_000):
                pulled.append(1)
                yield b"0" * 1024

    with pytest.raises(FetchRefused, match="size limit"):
        fetch(lambda request: httpx.Response(200, stream=Endless()), max_bytes=8192)
    assert len(pulled) < 20


@pytest.mark.parametrize(
    "body",
    [
        b"<!doctype html><html>" + b" " * 3000,
        b"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>" + b" " * 2000,
        b"GIF89a" + b"\x00" * 100,
        b"\x00\x00\x00\x20ftypavif" + b"\x00" * 100,  # AVIF
        b"",
        b"%PDF-1.7\n" + b"0" * 2000,
    ],
)
def test_content_outside_the_allow_list_is_refused_by_magic_bytes(body):
    # the declared content-type lies: only the bytes count
    with pytest.raises(FetchRefused, match="does not serve"):
        fetch(lambda request: httpx.Response(200, content=body, headers={"content-type": "image/png"}))


def test_sniffing_accepts_jpeg_png_webp_whatever_the_declared_type():
    for body in (PNG, JPEG, WEBP):
        assert (
            fetch(lambda request, body=body: httpx.Response(200, content=body, headers={"content-type": "text/html"}))[
                0
            ]
            == body
        )


def test_pdf_allowed_only_when_asked_and_with_leading_whitespace_tolerance():
    pdf = b"\xef\xbb\xbf\n%PDF-1.7\n" + b"0" * 100
    assert fetch(lambda request: httpx.Response(200, content=pdf), allow=frozenset({"pdf"}))[0] == pdf
    with pytest.raises(FetchRefused, match="does not serve"):
        fetch(lambda request: httpx.Response(200, content=pdf))


def test_unknown_allow_list_entry_is_a_programming_error():
    with pytest.raises(ValueError):
        fetch(ok, allow=frozenset({"svg"}))


# --- a real loopback server proves the block --------------------------------------------------------------------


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


def test_a_real_loopback_server_is_never_contacted(loopback):
    port, hits = loopback
    run_hostile = []

    async def to_loopback(host, port_):
        return ["127.0.0.1"]

    async def go(url, resolve):
        # no client injected: the real transport would reach the server if the guard let it through
        return await fetch_public(url, max_bytes=10_000, timeout=2, allow_content_types=IMAGES, resolve=resolve)

    for url, resolve in (
        (f"https://127.0.0.1:{port}/a.png", None),
        (f"http://127.0.0.1:{port}/a.png", None),
        (f"https://localhost:{port}/a.png", None),
        ("https://rebind.example.com/a.png", to_loopback),
        (f"https://rebind.example.com:{port}/a.png", to_loopback),
    ):
        with pytest.raises(FetchRefused):
            run(go(url, resolve))
        run_hostile.append(url)
    assert hits == [] and len(run_hostile) == 5

    # control: the same server really answers when it is contacted directly
    with socket.create_connection(("127.0.0.1", port), timeout=2) as sock:
        sock.sendall(b"GET /control HTTP/1.0\r\n\r\n")
        sock.recv(1024)
    assert hits == ["/control"]


@pytest.fixture
def proxy_stub():
    """A local TCP listener that counts every connection (a proxy would get a CONNECT, not a GET)."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    listener.settimeout(0.1)
    connections: list[int] = []
    stop = threading.Event()

    def serve():
        while not stop.is_set():
            try:
                conn, _ = listener.accept()
            except OSError:
                continue
            connections.append(1)
            conn.close()

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    yield listener.getsockname()[1], connections
    stop.set()
    thread.join(timeout=5)
    listener.close()


def test_environment_proxies_are_never_honored_for_a_passed_client(proxy_stub, monkeypatch):
    """HTTPS_PROXY set and a default client (as the collector builds it, so it mounts the proxy): the proxy, a real
    local listener, never sees a connection; the request goes to the pinned address instead."""
    proxy_port, connections = proxy_stub
    for name in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{proxy_port}")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)

    async def go():
        async with httpx.AsyncClient(timeout=1) as http:
            assert http._mounts, "the test needs a client that honors the environment proxy"
            return await fetch_public(
                URL,
                max_bytes=10_000,
                timeout=0.2,
                allow_content_types=IMAGES,
                resolve=public_dns,
                client=http,
                deadline=1,
            )

    with pytest.raises(FetchRefused):  # nothing answers on the pinned (unroutable) address
        run(go())
    assert connections == []


def test_a_client_of_our_own_ignores_the_environment_proxy(proxy_stub, monkeypatch):
    port, hits = proxy_stub
    monkeypatch.setenv("HTTPS_PROXY", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("https_proxy", f"http://127.0.0.1:{port}")
    with pytest.raises(FetchRefused):  # nothing listens on the (unroutable) pinned address within the deadline
        run(
            fetch_public(URL, max_bytes=10_000, timeout=0.2, allow_content_types=IMAGES, resolve=public_dns, deadline=1)
        )
    assert hits == []


# --- QA round: noncanonical hosts, zone identifiers, the private httpx attribute --------------------------------


@pytest.mark.parametrize(
    "host",
    [
        "001.001.001.001",
        "1.1.1",
        "1.1.1.1.",
        "0x7f.0.0.1",
        "0177.0.0.1",
        "1.2.3.04",
        "01.1.1.1",
        "999.1.1.1",
        "1.1.1.256",
    ],
)
def test_noncanonical_ip_spellings_are_refused_with_no_request(host):
    seen = []

    async def dns(name, port):
        return ["1.1.1.1"]  # what a lenient resolver could answer for such a name

    with pytest.raises(FetchRefused):
        fetch(
            lambda request: seen.append(request) or httpx.Response(200, content=PNG),
            f"https://{host}/image.png",
            resolve=dns,
        )
    assert seen == []


def test_a_residual_url_construction_error_is_a_refusal(monkeypatch):
    """Whatever slips past the up-front check: httpx.InvalidURL never leaves fetch_public."""
    import httpx as httpx_module

    def boom(self, **kwargs):
        raise httpx_module.InvalidURL("boom")

    monkeypatch.setattr(httpx_module.URL, "copy_with", boom)
    with pytest.raises(FetchRefused):
        fetch(ok)


@pytest.mark.parametrize(
    "url",
    [
        "https://[2606:2800:220:1:248:1893:25c8:1946%25eth0]/a.png",
        "https://[fe80::1%25eth0]/a.png",
        "https://[fe80::1%eth0]/a.png",
        "https://cdn.example.com%25x/a.png",
    ],
)
def test_zone_identifiers_are_refused(url):
    seen = []
    with pytest.raises(FetchRefused):
        fetch(lambda request: seen.append(request) or httpx.Response(200, content=PNG), url)
    assert seen == []


@pytest.mark.parametrize("address", ["2606:2800:220:1:248:1893:25c8:1946%eth0", "fe80::1%eth0", "93.184.215.14%1"])
def test_scoped_addresses_are_not_public(address):
    assert not is_public_address(address)


def test_a_scoped_dns_answer_is_refused():
    async def dns(host, port):
        return [PUBLIC_IP_6 + "%eth0"]

    with pytest.raises(FetchRefused, match="non-public"):
        fetch(ok, resolve=dns)


def test_the_httpx_private_transport_attribute_still_exists():
    """net_guard borrows ``AsyncClient._transport`` (no public accessor; httpx is pinned <1, locked 0.28.1). If an
    upgrade removes it, this fails loudly instead of the guard silently losing its injected transport."""
    mock = httpx.MockTransport(ok)
    assert httpx.AsyncClient(transport=mock)._transport is mock
    assert httpx.AsyncClient()._transport is not None


# --- QA round 3: ASCII-only hosts, backslashes, control characters ----------------------------------------------


def counted_fetch(url, **options):
    lookups, requests = [], []

    async def dns(host, port):
        lookups.append(host)
        return ["1.1.1.1"]

    def handler(request):
        requests.append(request)
        return httpx.Response(200, content=PNG)

    try:
        return fetch(handler, url, resolve=dns, **options), lookups, requests
    except FetchRefused:
        assert lookups == [] and requests == [], "refused only after a DNS lookup or a request"
        raise


@pytest.mark.parametrize(
    "url",
    [
        "https://аpple.com/a.png",  # Cyrillic a
        "https://examplе.com/a.png",  # Cyrillic e
        "https://faßl.de/a.png",  # sharp s
        "https://faß.de/a.png",
        "https://bücher.example/a.png",  # Unicode IDN
        "https://①.example.com/a.png",
        "https://example.com／.evil.com/a.png",  # fullwidth solidus
        "https://example。com/a.png",  # ideographic full stop
        "https://K.example.com/a.png",  # Kelvin sign, casefolds to ascii k
        "https://exa\u200bmple.com/a.png",  # zero-width space
        "https://\ud800.example.com/a.png",  # lone surrogate
    ],
)
def test_non_ascii_hosts_are_refused_before_dns(url):
    with pytest.raises(FetchRefused):
        counted_fetch(url)


def test_punycode_hosts_still_work():
    (content, _final), lookups, requests = counted_fetch("https://xn--80ak6aa92e.com/a.png")
    assert content == PNG and lookups == ["xn--80ak6aa92e.com"] and len(requests) == 1


def test_ascii_forms_that_were_fine_stay_fine():
    for url in (
        "https://CDN.Example.COM/a.png",
        "https://cdn.example.com./a.png",
        "https://www2.census.gov/a.png",
        "https://cdn.example.com/a%2eb/%2e%2e/a.png",
        "https://cdn.example.com/café.png?q=ü",  # non-ASCII outside the host is encoded by httpx
    ):
        (content, _final), _lookups, _requests = counted_fetch(url)
        assert content == PNG


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com\\path/image.png",
        "https://example.com\\@evil.com/image.png",
        "https:\\\\example.com/image.png",
        "https://example.com/a\\b.png",
        "https://exam ple.com/a.png",
        "https://example.com/a b.png",
        "https://example.com/a.png\n",
        "https://example.com/a\r\nHost: evil.com",
        "https://example.com/a\tb.png",
        "https://example.com/\x00.png",
        "https://example.com/\x7f.png",
        "\thttps://example.com/a.png",
        "https://example.com/a b.png",
    ],
)
def test_backslashes_control_characters_and_whitespace_are_refused_before_dns(url):
    with pytest.raises(FetchRefused):
        counted_fetch(url)


def test_a_redirect_to_a_backslash_or_unicode_host_is_refused():
    for target in ("https://example.com\\evil.com/a.png", "https://аpple.com/a.png"):
        requests = []

        def handler(request, target=target, requests=requests):
            requests.append(request)
            return httpx.Response(302, headers={"location": target})

        with pytest.raises(FetchRefused):
            fetch(handler)
        assert len(requests) == 1  # the first hop only


def test_no_unicode_error_escapes_fetch_public():
    async def dns(host, port):
        raise UnicodeError("label too long")

    with pytest.raises(FetchRefused):
        fetch(ok, resolve=dns)
