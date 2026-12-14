from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("probe_vision_qa_round3", ROOT / "scripts" / "probe_vision.py")
assert SPEC and SPEC.loader
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)

ENDPOINT = probe.DEFAULT_ENDPOINT
VALID_ANSWER = json.dumps({"images": [{"index": 0, "role": "FRONT", "background": "STUDIO", "watermark": False}]})


def response(content: str = "mug") -> Any:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=1),
    )


class StubClient:
    def __init__(self, handler: Any) -> None:
        self.calls: list[dict[str, Any]] = []
        self.handler = handler
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        return self.handler(kwargs, self.calls)


def successful_handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
    return response(VALID_ANSWER if "response_format" in kwargs else "mug")


class StatusError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code


@pytest.mark.parametrize(
    "class_name",
    [
        "Authorization_Bearer_qaSecret",
        "ApiKey_qaSecret",
        "AccessToken_qaSecret",
        "ClientSecret_qaSecret",
        "Password_qaSecret",
        "Cookie_sessionSecret",
        "Bearer_qaSecret",
        "Token_qaSecret",
    ],
)
def test_identifier_shaped_credential_class_names_are_not_emitted(
    class_name: str, capsys: pytest.CaptureFixture[str]
) -> None:
    hostile_error = type(class_name, (Exception,), {})

    def factory(profile: str) -> Any:
        raise hostile_error("safe message")

    assert probe.main(["--profile", "stub"], factory) == 2
    captured = capsys.readouterr()
    combined = captured.out + captured.err
    assert class_name not in combined
    assert "qaSecret" not in combined
    assert "sessionSecret" not in combined
    assert "Traceback" not in captured.err


def test_identifier_shaped_credential_class_name_never_reaches_stdout_or_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    class_name = "Authorization_Bearer_fileSecret"
    hostile_error = type(class_name, (Exception,), {})

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 3:
            raise hostile_error("400 unknown request field")
        return successful_handler(kwargs, calls)

    output = tmp_path / "probe.json"
    client = StubClient(handler)
    assert probe.main(["--profile", "stub", "--output", str(output)], lambda _: client) == 2
    captured = capsys.readouterr()
    combined = captured.out + captured.err + output.read_text()
    assert class_name not in combined
    assert "fileSecret" not in combined
    assert "Traceback" not in captured.err
    assert len(client.calls) == 5


def test_hostile_metaclass_name_accessor_is_contained(capsys: pytest.CaptureFixture[str]) -> None:
    credential = "meta-user:meta-password"
    hostile_error = type(f"MetaFailure https://{credential}@example.invalid", (Exception,), {})

    class HostileMeta(type):
        def __getattribute__(cls, name: str) -> Any:
            if name == "__name__":
                raise hostile_error("safe message")
            return super().__getattribute__(name)

    class BrokenName(Exception, metaclass=HostileMeta):
        pass

    assert probe.main(["--profile", "stub"], lambda _: (_ for _ in ()).throw(BrokenName("safe"))) == 2
    captured = capsys.readouterr()
    assert credential not in captured.out + captured.err
    assert "meta-password" not in captured.out + captured.err
    assert "Traceback" not in captured.err


@pytest.mark.parametrize("call_number", [1, 2, 3, 4, 5])
@pytest.mark.parametrize(
    "error",
    [
        StatusError(400, "unknown field max_tokens"),
        StatusError(401, "unauthorized"),
        StatusError(403, "forbidden"),
        StatusError(429, "rate limited"),
        StatusError(503, "temporarily unavailable"),
        TimeoutError("connection timed out"),
        ValueError("unexpected failure"),
    ],
)
def test_every_non_finding_failure_on_every_call_is_inconclusive(call_number: int, error: Exception) -> None:
    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == call_number:
            raise error
        return successful_handler(kwargs, calls)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "INCONCLUSIVE"
    assert probe.EXIT_CODES[results["decision"]] == 2
    assert len(results["inconclusive_calls"]) == 1
    assert len(client.calls) == 5


@pytest.mark.parametrize("call_number", [2, 3, 4, 5])
def test_image_unsupported_is_only_a_finding_on_the_image_call(call_number: int) -> None:
    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == call_number:
            raise StatusError(400, "image_url input is not supported")
        return successful_handler(kwargs, calls)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "INCONCLUSIVE"
    assert probe.EXIT_CODES[results["decision"]] == 2
    assert len(client.calls) == 5


@pytest.mark.parametrize("call_number", [1, 2, 4, 5])
def test_format_unsupported_is_only_a_finding_on_the_structured_call(call_number: int) -> None:
    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == call_number:
            raise StatusError(400, "response_format json_schema is unsupported")
        return successful_handler(kwargs, calls)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "INCONCLUSIVE"
    assert probe.EXIT_CODES[results["decision"]] == 2
    assert len(client.calls) == 5


def test_the_two_documented_findings_keep_their_decisions_and_exit_codes() -> None:
    def no_vision(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 1:
            raise StatusError(400, "image_url input is not supported")
        return successful_handler(kwargs, calls)

    no_vision_client = StubClient(no_vision)
    no_vision_results = probe.run_probe(no_vision_client, ENDPOINT, nonce="qa")
    assert no_vision_results["decision"] == "NO_VISION"
    assert probe.EXIT_CODES[no_vision_results["decision"]] == 1
    assert len(no_vision_client.calls) == 1  # NO_VISION stops the probe after the image call

    def no_format(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 3:
            raise StatusError(400, "response_format json_schema is unsupported")
        return successful_handler(kwargs, calls)

    no_format_client = StubClient(no_format)
    no_format_results = probe.run_probe(no_format_client, ENDPOINT, nonce="qa")
    assert no_format_results["decision"] == "TOLERANT"
    assert probe.EXIT_CODES[no_format_results["decision"]] == 0
    assert len(no_format_client.calls) == 5


@pytest.mark.parametrize("other_call", [2, 3, 4, 5])
def test_image_finding_stops_the_probe_so_no_later_failure_can_sit_next_to_it(
    other_call: int, capsys: pytest.CaptureFixture[str]
) -> None:
    """Ported from QA round 3: the structural fix makes the finding + unrelated failure combination unreachable."""

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 1:
            raise StatusError(400, "image_url input is not supported")
        raise StatusError(503, "temporarily unavailable")  # never reached

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "NO_VISION"
    assert results["inconclusive_calls"] == []
    assert results["skipped_calls"] == ["text_baseline", "structured_with_images", "cache.first", "cache.second"]
    assert len(client.calls) == 1

    main_client = StubClient(handler)
    assert probe.main(["--profile", "stub"], lambda _: main_client) == 1
    assert '"decision": "NO_VISION"' in capsys.readouterr().out
    assert len(main_client.calls) == 1


@pytest.mark.parametrize("other_call", [1, 2, 4, 5])
def test_format_finding_plus_any_unrelated_failure_is_inconclusive(other_call: int) -> None:
    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 3:
            raise StatusError(400, "response_format json_schema is unsupported")
        if len(calls) == other_call:
            raise StatusError(503, "temporarily unavailable")
        return successful_handler(kwargs, calls)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "INCONCLUSIVE"
    assert probe.EXIT_CODES[results["decision"]] == 2
    assert len(client.calls) == 5
