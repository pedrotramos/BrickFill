from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("probe_vision_qa_round2", ROOT / "scripts" / "probe_vision.py")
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


def test_hostile_exception_class_name_never_reaches_startup_stderr(capsys: pytest.CaptureFixture[str]) -> None:
    credential = "qa-user:qa-password"
    token = "dapi" + "0123456789abcdef" * 2
    hostile_name = (
        f"StartupFailure https://{credential}@example.invalid\n"
        f"{{'Authorization': 'Bearer {token}'}} data:image/jpeg;base64,{'QUJD' * 20}"
    )
    hostile_error = type(hostile_name, (Exception,), {})

    def factory(profile: str) -> Any:
        raise hostile_error("safe message")

    assert probe.main(["--profile", "stub"], factory) == 2
    captured = capsys.readouterr()
    combined = captured.out + captured.err
    for leaked in (credential, "qa-password", token, "Authorization", "QUJDQUJD"):
        assert leaked not in combined
    assert "Traceback" not in captured.err


def test_hostile_exception_class_name_never_reaches_stdout_or_json_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    credential = "file-user:file-password"
    hostile_name = f"RequestFailure https://{credential}@example.invalid"
    hostile_error = type(hostile_name, (Exception,), {})

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 3:
            raise hostile_error("400 unknown request field")
        return successful_handler(kwargs, calls)

    output = tmp_path / "probe.json"
    client = StubClient(handler)
    code = probe.main(["--profile", "stub", "--output", str(output)], lambda _: client)
    captured = capsys.readouterr()
    combined = captured.out + captured.err + output.read_text()
    for leaked in (credential, "file-password"):
        assert leaked not in combined
    assert "Traceback" not in captured.err
    assert code == 2
    assert len(client.calls) == 5


def test_exception_attributes_and_cause_never_reach_any_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    token = "dapi" + "fedcba9876543210" * 2
    jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJxYSJ9.signature"
    payload = "data:image/jpeg;base64," + "QUJD" * 20
    error = StatusError(
        400,
        "\n".join(
            [
                "image_url is not supported by this model",
                f"headers={{'Authorization': 'Bearer {token}', 'X-Api-Key': '{token}'}}",
                json.dumps({"access_token": token, "jwt": jwt, "image": payload}),
                f"https://message-user:message-password@example.invalid {payload}",
            ]
        ),
    )
    error.response = SimpleNamespace(status_code=400, text=json.dumps({"token": token, "image": payload}))
    error.request = SimpleNamespace(headers={"Authorization": f"Bearer {token}", "X-Api-Key": token})
    error.__cause__ = RuntimeError(f"https://cause-user:cause-password@example.invalid {token} {payload}")

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == 1:
            raise error
        return successful_handler(kwargs, calls)

    output = tmp_path / "probe.json"
    client = StubClient(handler)
    assert probe.main(["--profile", "stub", "--output", str(output)], lambda _: client) == 1
    captured = capsys.readouterr()
    combined = captured.out + captured.err + output.read_text()
    for leaked in (
        token,
        jwt,
        "Authorization",
        "X-Api-Key",
        "message-password",
        "cause-password",
        "QUJDQUJD",
    ):
        assert leaked not in combined
    assert "Traceback" not in captured.err
    assert len(client.calls) == 1  # NO_VISION stops the probe after the image call


def test_hostile_status_property_failure_is_safely_inconclusive(capsys: pytest.CaptureFixture[str]) -> None:
    credential = "property-user:property-password"
    hostile_error = type(f"PropertyFailure https://{credential}@example.invalid", (Exception,), {})

    class BrokenStatus(Exception):
        @property
        def status_code(self) -> int:
            raise hostile_error("safe message")

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        raise BrokenStatus("safe message")

    assert probe.main(["--profile", "stub"], lambda _: StubClient(handler)) == 2
    captured = capsys.readouterr()
    assert credential not in captured.out + captured.err
    assert "property-password" not in captured.out + captured.err
    assert "Traceback" not in captured.err


@pytest.mark.parametrize(
    ("call_number", "call_name"),
    [
        (2, "text_baseline"),
        (3, "structured_with_images"),
        (4, "cache.first"),
        (5, "cache.second"),
    ],
)
def test_unexplained_4xx_on_any_non_image_call_is_inconclusive(
    call_number: int, call_name: str, capsys: pytest.CaptureFixture[str]
) -> None:
    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        if len(calls) == call_number:
            raise StatusError(400, "unknown field max_tokens")
        return successful_handler(kwargs, calls)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT, nonce="qa")
    assert results["decision"] == "INCONCLUSIVE"
    assert results["inconclusive_calls"] == [call_name]
    assert len(client.calls) == 5

    main_client = StubClient(handler)
    assert probe.main(["--profile", "stub"], lambda _: main_client) == 2
    captured = capsys.readouterr()
    assert '"decision": "INCONCLUSIVE"' in captured.out
    assert len(main_client.calls) == 5
