from __future__ import annotations

import contextlib
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("probe_vision_qa", ROOT / "scripts" / "probe_vision.py")
assert SPEC and SPEC.loader
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


class StubClient:
    def __init__(self, handler: Any) -> None:
        self.calls: list[dict[str, Any]] = []
        self.handler = handler
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        return self.handler(kwargs, self.calls)


def response(content: str) -> Any:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=1),
    )


def successful_handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
    content = (
        json.dumps({"images": [{"index": 0, "role": "FRONT", "background": "STUDIO", "watermark": False}]})
        if "response_format" in kwargs
        else "mug"
    )
    return response(content)


def test_probe_never_exceeds_the_documented_five_calls() -> None:
    client = StubClient(successful_handler)
    probe.run_probe(client, probe.DEFAULT_ENDPOINT, nonce="qa")
    assert len(client.calls) == 5


def test_error_redaction_removes_quoted_api_key_headers_and_image_payloads() -> None:
    key = "not-a-real-key-123456789"
    payload = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD"
    error = probe._error(RuntimeError(f"400 headers={{'X-Api-Key': '{key}'}} body={payload}"))
    assert key not in error
    assert "X-Api-Key" not in error
    assert "base64" not in error
    assert "/9j/" not in error


def test_request_time_auth_failure_is_exit_2_not_no_vision() -> None:
    def fail(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        raise RuntimeError("401 unauthorized")

    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = probe.main(["--profile", "stub"], lambda _: StubClient(fail))
    assert code == 2
    assert "NO_VISION" not in stdout.getvalue()


def test_json_schema_boolean_index_uses_tolerant_decision() -> None:
    invalid = json.dumps({"images": [{"index": True, "role": "FRONT", "background": "STUDIO", "watermark": False}]})

    def handler(kwargs: dict[str, Any], calls: list[dict[str, Any]]) -> Any:
        return response(invalid if "response_format" in kwargs else "mug")

    result = probe.run_probe(StubClient(handler), probe.DEFAULT_ENDPOINT, nonce="qa")
    assert result["structured_with_images"]["valid_json"] is False
    assert result["decision"] == "TOLERANT"


def test_output_write_failure_returns_exit_2_without_traceback(tmp_path: Path) -> None:
    output_directory = tmp_path / "output"
    output_directory.mkdir()
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr):
        code = probe.main(
            ["--profile", "stub", "--output", str(output_directory)],
            lambda _: StubClient(successful_handler),
        )
    assert code == 2
    assert "Traceback" not in stderr.getvalue()
