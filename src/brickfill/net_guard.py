"""Guarded downloads of attacker-influenced URLs (SSRF closure, design F3/T-01).

Everything the job fetches from a URL that a web page, a model or a vendor chose (PDF data sheets, screenshots,
product photos) goes through :func:`fetch_public`:

* HTTPS on port 443 only, no credentials in the URL, no single-label or local-looking host names;
* the name is resolved **once per hop** (A and AAAA) and **every** answer must be a global address (IPv4-mapped,
  NAT64, 6to4 and IPv4-compatible forms are unwrapped and judged by the embedded IPv4);
* the connection goes to the validated IP itself, with the original ``Host`` header and TLS SNI/certificate name,
  so a second DNS answer (rebinding) can never be used;
* redirects are followed by hand, at most :data:`MAX_REDIRECTS`, each hop validated like the first;
* the body is streamed and cut at ``max_bytes``; the content is identified by magic bytes, never by the headers.
"""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from collections.abc import Awaitable, Callable
from urllib.parse import urljoin, urlsplit

import httpx

MAX_REDIRECTS = 3
CONNECT_TIMEOUT = 5.0
DEFAULT_DEADLINE = 60.0  # the whole download, redirects included (a slow trickle never holds a worker)
BLOCKED_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home", ".corp", ".intranet", ".arpa")
SNIFF_BYTES = 1024
REDIRECT_STATUSES = (301, 302, 303, 307, 308)

Resolver = Callable[[str, int], Awaitable[list[str]]]


class FetchRefused(ValueError):
    """The download was refused or failed (blocked address, redirect loop, too large, wrong content...).

    ``received`` is the number of body bytes read off the wire before the failure, all hops included (0 when nothing was
    read), so a caller with a byte budget can charge failed and partial downloads too.
    """

    received: int = 0


async def resolve_host(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_NON_PUBLIC_V6 = (ipaddress.ip_network("64:ff9b:1::/48"), ipaddress.ip_network("2001::/32"))  # local NAT64, Teredo


def _embedded_ipv4(address: ipaddress.IPv6Address) -> ipaddress.IPv4Address | None:
    if address.ipv4_mapped:
        return address.ipv4_mapped
    value = int(address)
    if address in _NAT64:
        return ipaddress.IPv4Address(value & 0xFFFFFFFF)
    if value >> 112 == 0x2002:  # 6to4 2002::/16
        return ipaddress.IPv4Address((value >> 80) & 0xFFFFFFFF)
    if value >> 32 == 0:  # IPv4-compatible ::a.b.c.d (and :: and ::1)
        return ipaddress.IPv4Address(value & 0xFFFFFFFF)
    return None


def is_public_address(address: str) -> bool:
    """True only for a globally routable address; embedded IPv4 forms are judged by the IPv4 inside."""
    if "%" in address:
        return False  # scoped (zone) addresses are link-local by nature
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return False
    if isinstance(parsed, ipaddress.IPv6Address):
        if any(parsed in network for network in _NON_PUBLIC_V6):
            return False
        embedded = _embedded_ipv4(parsed)
        if embedded is not None:
            return embedded.is_global
    return parsed.is_global and not parsed.is_multicast


def _validate_url(url: str) -> tuple[str, str]:
    """(host, literal-or-empty): raises for anything but https/443 to a public-looking name or address."""
    # Fail closed on anything the URL parser, httpx and the resolver could read differently: whitespace, control and
    # format characters anywhere, backslashes anywhere (browsers treat them as "/"), non-ASCII in the authority
    # (homoglyphs, IDN: callers must pass punycode, "xn--...").
    if any(ord(char) <= 0x20 or ord(char) == 0x7F or not char.isprintable() or char.isspace() for char in url):
        raise FetchRefused("Whitespace and control characters are not accepted in the address")
    if "\\" in url:
        raise FetchRefused("Backslashes are not accepted in the address")
    try:
        parts = urlsplit(url)
        port = parts.port or 443
    except ValueError as exc:  # includes UnicodeError
        raise FetchRefused("Invalid address") from exc
    if not parts.netloc.isascii():
        raise FetchRefused("Only ASCII hosts are accepted (use punycode, xn--...)")
    if parts.scheme != "https":
        raise FetchRefused("Download only over HTTPS")
    if port != 443:
        raise FetchRefused("Download only on port 443")
    if parts.username is not None or parts.password is not None:
        raise FetchRefused("Credentials in the address are not accepted")
    if "%" in parts.netloc:
        raise FetchRefused("Zone identifiers and percent-encoded hosts are not accepted")
    raw = (parts.hostname or "").casefold()
    host = raw.rstrip(".")
    try:
        literal = str(ipaddress.ip_address(host)) if host else ""
    except ValueError:
        literal = ""
    if literal and raw != literal:
        raise FetchRefused("Host is not a canonical address")  # e.g. a trailing dot
    # a DNS name or a canonical IP literal only: "001.001.001.001", "1.1.1", "0x7f.0.0.1" are IPv4 spellings
    # (numeric last label) that resolvers and URL parsers read differently
    if not literal and host and (host.rsplit(".", 1)[-1].isdigit() or host.startswith("0x") or ".0x" in host):
        raise FetchRefused("Host is not a canonical address")
    if not literal and (not host or "." not in host or host == "localhost" or host.endswith(BLOCKED_SUFFIXES)):
        raise FetchRefused("Host is not a public name")
    return host, literal


async def check_public_url(url: str, resolve: Resolver | None = None) -> tuple[str, list[str]]:
    """Validate the URL and resolve its host; returns (host, validated addresses). Every answer must be global."""
    host, literal = _validate_url(url)
    try:
        addresses = [literal] if literal else await (resolve or resolve_host)(host, 443)
    except OSError as exc:  # socket.gaierror: the name does not resolve
        raise FetchRefused("Host does not resolve") from exc
    if not addresses:
        raise FetchRefused("Host does not resolve")
    for address in addresses:
        if not is_public_address(address):
            raise FetchRefused("Host resolves to a non-public address")
    return host, addresses


def sniff(content: bytes) -> str | None:
    """Content kind by magic bytes: jpeg, png, webp or pdf; anything else (SVG, GIF, AVIF, HTML) is None."""
    if content.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "webp"
    if b"%PDF-" in content[:SNIFF_BYTES]:  # a few servers send whitespace or a byte order mark first
        return "pdf"
    return None


KINDS = frozenset({"jpeg", "png", "webp", "pdf"})


def _pinned(url: str, address: str) -> httpx.URL:
    try:
        return httpx.URL(url).copy_with(host=address, fragment=None)
    except (httpx.InvalidURL, ValueError) as exc:  # never let a URL-construction error escape the guard
        raise FetchRefused("Invalid address") from exc


async def _fetch(
    url: str,
    max_bytes: int,
    timeout: float,
    allow: frozenset[str],
    resolve: Resolver | None,
    client: httpx.AsyncClient | None,
    accept: str,
    received: list[int] | None = None,
) -> tuple[bytes, str]:
    # Never the caller's client itself: a client built with trust_env=True mounts the environment proxy, which would
    # carry the request to the proxy instead of the pinned address. Ours reuses only its base transport (the direct
    # one; tests inject a MockTransport there) and ignores the environment. httpx has no public accessor for it, so
    # this reads the private ``_transport``: httpx is pinned <1 in pyproject (locked 0.28.1) and
    # tests/test_net_guard.py fails loudly if the attribute ever disappears.
    http = httpx.AsyncClient(
        transport=client._transport if client is not None else None,
        trust_env=False,
        follow_redirects=False,
        timeout=httpx.Timeout(timeout, connect=min(CONNECT_TIMEOUT, timeout)),
    )
    try:
        current = url
        for _hop in range(MAX_REDIRECTS + 1):
            host, addresses = await check_public_url(current, resolve)
            pinned = _pinned(current, addresses[0])
            try:
                async with http.stream(
                    "GET",
                    pinned,
                    headers={"Host": host, "Accept": accept, "Connection": "close"},
                    extensions={"sni_hostname": host},
                    timeout=httpx.Timeout(timeout, connect=min(CONNECT_TIMEOUT, timeout)),
                    follow_redirects=False,
                ) as response:
                    if response.status_code in REDIRECT_STATUSES:
                        location = response.headers.get("location")
                        if not location:
                            raise FetchRefused("Redirect without a location")
                        try:
                            current = urljoin(current, location)
                        except ValueError as exc:
                            raise FetchRefused("Invalid redirect address") from exc
                        continue
                    if response.status_code >= 400:
                        raise FetchRefused(f"Download answered HTTP {response.status_code}")
                    declared = response.headers.get("content-length")
                    if declared and declared.isdigit() and int(declared) > max_bytes:
                        raise FetchRefused("Download exceeds the size limit")
                    parts: list[bytes] = []
                    total = 0
                    checked = False
                    async for part in response.aiter_bytes():
                        total += len(part)
                        if received is not None:
                            received[0] += len(part)
                        if total > max_bytes:
                            raise FetchRefused("Download exceeds the size limit")
                        parts.append(part)
                        if not checked and total >= SNIFF_BYTES:
                            _check_kind(b"".join(parts), allow)  # stop early on an HTML page
                            checked = True
                    content = b"".join(parts)
                    _check_kind(content, allow)
                    return content, current
            except httpx.HTTPError as exc:
                raise FetchRefused(f"Download failed: {type(exc).__name__}") from exc
        raise FetchRefused("Too many redirects")
    finally:
        if client is None:  # a borrowed transport belongs to the caller
            await http.aclose()


def _check_kind(content: bytes, allow: frozenset[str]) -> None:
    if sniff(content) not in allow:
        raise FetchRefused("The address does not serve an allowed content type")


async def fetch_public(
    url: str,
    max_bytes: int,
    timeout: float,
    allow_content_types: frozenset[str] | set[str],
    *,
    resolve: Resolver | None = None,
    client: httpx.AsyncClient | None = None,
    accept: str = "*/*",
    deadline: float = DEFAULT_DEADLINE,
) -> tuple[bytes, str]:
    """Download ``url`` and return ``(content, final_url)``; raises :class:`FetchRefused` on anything unsafe.

    ``allow_content_types`` is a subset of ``{"jpeg", "png", "webp", "pdf"}`` checked against the magic bytes.
    ``timeout`` is the per-read timeout (connect is capped at 5 s); ``deadline`` bounds the whole download.
    ``client`` lends its transport (tests inject a MockTransport); its proxy mounts are dropped and it is never closed.
    """
    allow = frozenset(allow_content_types)
    if not allow or not allow <= KINDS:
        raise ValueError(f"allow_content_types must be a non-empty subset of {sorted(KINDS)}")
    received = [0]  # body bytes read so far; survives the cancellation wait_for does on a timeout
    try:
        return await asyncio.wait_for(
            _fetch(url, max_bytes, timeout, allow, resolve, client, accept, received), deadline
        )
    except FetchRefused as exc:
        exc.received = received[0]
        raise
    except TimeoutError as exc:
        refused = FetchRefused("Download timed out")
        refused.received = received[0]
        raise refused from exc
    except UnicodeError as exc:  # a name no resolver or URL parser could encode
        refused = FetchRefused("Invalid address")
        refused.received = received[0]
        raise refused from exc
