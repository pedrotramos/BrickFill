"""Autouse guard for the tests of the runs feature: any request that leaves this machine fails at once.

These tests must never reach Firecrawl, a model endpoint or Databricks (not even the SDK's workspace discovery that
``databricks.sdk.runtime`` starts when it is imported). Import ``deny_network`` into a test module to apply it there;
the throwaway Postgres stays reachable (a unix socket, loopback or ``BRICKFILL_TEST_PG_HOST``).
"""

from __future__ import annotations

import os
import socket
from typing import Any

import pytest

_LOOPBACK = {"127.0.0.1", "::1", "localhost", "0.0.0.0", ""}


class NetworkDenied(RuntimeError):
    """A test tried to open a connection to a host outside this machine."""


def _allowed_hosts() -> set[str]:
    configured = os.environ.get("BRICKFILL_TEST_PG_HOST", "")
    return _LOOPBACK | ({configured} if configured else set())


def _check(host: Any) -> None:
    if isinstance(host, bytes):
        host = host.decode()
    if host not in _allowed_hosts():
        raise NetworkDenied(f"the tests of this feature are offline: refused a connection to {host!r}")


@pytest.fixture(autouse=True)
def deny_network(monkeypatch: pytest.MonkeyPatch) -> None:
    real_getaddrinfo = socket.getaddrinfo
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def getaddrinfo(host: Any, *args: Any, **kwargs: Any):
        _check(host)
        return real_getaddrinfo(host, *args, **kwargs)

    def connect(self: socket.socket, address: Any):
        if self.family != socket.AF_UNIX:
            _check(address[0])
        return real_connect(self, address)

    def connect_ex(self: socket.socket, address: Any):
        if self.family != socket.AF_UNIX:
            _check(address[0])
        return real_connect_ex(self, address)

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(socket.socket, "connect_ex", connect_ex)
