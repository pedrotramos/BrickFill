"""Offline tests of the vision probe (scripts/probe_vision.py, IMG-0) with a stub OpenAI-style client.

Nothing here reaches a workspace: the client is a stub that records every request and answers like FMAPI.
"""

from __future__ import annotations

import base64
import importlib.util
import io
import json
import re
import sys
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("probe_vision", ROOT / "scripts" / "probe_vision.py")
assert SPEC and SPEC.loader
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)

ENDPOINT = "databricks-claude-sonnet-5-5"
# Fake credentials assembled at runtime (no literal for the secret scanner to flag; none of them is real).
SECRET = "dap" + "i" + "0123456789abcdef" * 2
JWT = ".".join(
    base64.urlsafe_b64encode(part.encode()).decode().rstrip("=")
    for part in ('{"alg":"none"}', '{"sub":"stub"}', "signature-of-the-stub")
)
VALID_ANSWER = json.dumps({"images": [{"index": 0, "role": "FRONT", "background": "STUDIO", "watermark": False}]})


def _images(kwargs: dict[str, Any]) -> list[str]:
    urls = []
    for message in kwargs["messages"]:
        content = message.get("content")
        if isinstance(content, list):
            urls += [part["image_url"]["url"] for part in content if part.get("type") == "image_url"]
    return urls


def _has_cache_control(kwargs: dict[str, Any]) -> bool:
    return any(
        isinstance(message.get("content"), list) and any("cache_control" in part for part in message["content"])
        for message in kwargs["messages"]
    )


def _first_text(kwargs: dict[str, Any]) -> str:
    content = kwargs["messages"][0]["content"]
    if isinstance(content, str):
        return content
    return next((part["text"] for part in content if part.get("type") == "text"), "")


def _is_cache_call(kwargs: dict[str, Any]) -> bool:
    """The cache probe is the only call that carries the long rubric."""
    return len(_first_text(kwargs)) >= 16000


def _response(content: str | None, **usage: Any) -> Any:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(**usage) if usage else None,
    )


def default_handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
    """FMAPI-like: 1500 tokens per image over a 100-token text prompt; cache read on the second cached call."""
    images = len(_images(kwargs))
    if _is_cache_call(kwargs):
        cached_before = sum(1 for call in seen[:-1] if _is_cache_call(call))
        if cached_before == 0:
            return _response(
                VALID_ANSWER,
                prompt_tokens=40 + 1500 * images,
                completion_tokens=30,
                cache_creation_input_tokens=4600,
                cache_read_input_tokens=0,
            )
        return _response(
            VALID_ANSWER,
            prompt_tokens=40 + 1500 * images,
            completion_tokens=30,
            cache_creation_input_tokens=0,
            cache_read_input_tokens=4600,
        )
    content = VALID_ANSWER if "response_format" in kwargs else "mug"
    return _response(content, prompt_tokens=100 + 1500 * images, completion_tokens=5)


class StubClient:
    def __init__(self, handler: Callable[[dict[str, Any], list[dict[str, Any]]], Any] = default_handler) -> None:
        self.calls: list[dict[str, Any]] = []
        self.api_key = SECRET
        self.default_headers = {"Authorization": f"Bearer {SECRET}"}
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))
        self._handler = handler

    def _create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        return self._handler(kwargs, self.calls)


class BadRequest(Exception):
    pass


def _decode(url: str) -> Image.Image:
    assert url.startswith("data:image/jpeg;base64,")
    return Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1])))


# --- synthetic images ---------------------------------------------------------------------------------------------


def test_synthetic_images_are_1024px_jpegs_and_deterministic() -> None:
    first = probe.synthetic_image(0)
    assert first == probe.synthetic_image(0)
    assert first != probe.synthetic_image(1)
    for variant in (0, 1):
        with Image.open(io.BytesIO(probe.synthetic_image(variant))) as image:
            assert image.format == "JPEG"
            assert max(image.size) == 1024


# --- criterion: image input accepted -------------------------------------------------------------------------------


def test_image_input_is_sent_as_a_base64_image_url_part_and_recorded_accepted() -> None:
    client = StubClient()
    results = probe.run_probe(client, ENDPOINT)
    image_call = client.calls[0]
    assert image_call["model"] == ENDPOINT
    urls = _images(image_call)
    assert len(urls) == 1
    with _decode(urls[0]) as image:
        assert max(image.size) == 1024
    assert results["image_input"]["accepted"] is True
    assert results["image_input"]["error"] is None


def test_rejected_image_input_is_recorded_and_decides_no_vision() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if _images(kwargs):
            raise BadRequest("Error code: 400 - this model does not support image input")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["image_input"]["accepted"] is False
    assert results["image_input"]["error_category"] == "IMAGE_UNSUPPORTED"
    assert results["image_input"]["status_code"] == 400
    assert "this model" not in results["image_input"]["error"], "the exception text is never recorded"
    assert results["image_input"]["error_type"] == "BadRequest"
    assert results["decision"] == "NO_VISION"


# --- criterion: response_format strict schema WITH images ----------------------------------------------------------


def test_structured_call_sends_strict_schema_together_with_images() -> None:
    client = StubClient()
    results = probe.run_probe(client, ENDPOINT)
    structured = [call for call in client.calls if "response_format" in call]
    assert structured, "no response_format call"
    for call in structured:
        assert call["response_format"]["type"] == "json_schema"
        assert call["response_format"]["json_schema"]["strict"] is True
        assert _images(call), "response_format must be probed with images"
        assert "tools" not in call
    assert results["structured_with_images"]["accepted"] is True
    assert results["structured_with_images"]["valid_json"] is True
    assert results["decision"] == "STRUCTURED"


def test_refused_response_format_with_images_decides_the_tolerant_path() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if "response_format" in kwargs:
            raise BadRequest("response_format is not supported with image inputs")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["image_input"]["accepted"] is True
    assert results["structured_with_images"]["accepted"] is False
    assert results["decision"] == "TOLERANT"


def test_accepted_but_invalid_json_also_decides_the_tolerant_path() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if "response_format" in kwargs:
            return _response('Sure! ```json {"images": [] ```', prompt_tokens=10, completion_tokens=5)
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["structured_with_images"]["accepted"] is True
    assert results["structured_with_images"]["valid_json"] is False
    assert results["decision"] == "TOLERANT"


# --- criterion: cache read tokens on the 2nd call ------------------------------------------------------------------


def test_two_cached_calls_share_a_byte_identical_prefix_and_record_the_cache_read() -> None:
    client = StubClient()
    results = probe.run_probe(client, ENDPOINT)
    cached = [call for call in client.calls if _is_cache_call(call)]
    assert len(cached) == 2
    assert all(map(_has_cache_control, cached))
    first, second = (call["messages"][0]["content"][0] for call in cached)
    assert first == second
    assert first["cache_control"] == {"type": "ephemeral"}
    assert len(first["text"]) >= 16000, "rubric must exceed the largest Claude minimum cacheable prefix"
    assert results["cache"]["first"]["cache_write_tokens"] == 4600
    assert results["cache"]["second"]["cache_read_tokens"] == 4600
    assert results["cache"]["hit"] is True


def test_cache_reads_reported_in_prompt_tokens_details_are_recognised() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        details = SimpleNamespace(
            cached_tokens=4096 if _is_cache_call(kwargs) and sum(map(_is_cache_call, seen)) == 2 else 0
        )
        return _response(VALID_ANSWER, prompt_tokens=5000, completion_tokens=5, prompt_tokens_details=details)

    client = StubClient(handler)
    results = probe.run_probe(client, "databricks-gemini-3-8-flash")
    assert sum(map(_is_cache_call, client.calls)) == 2
    assert not any(map(_has_cache_control, client.calls)), "cache_control is only sent to Claude endpoints"
    assert results["cache"]["second"]["cache_read_tokens"] == 4096
    assert results["cache"]["hit"] is True


def test_no_cache_read_is_recorded_as_a_miss() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        return _response(VALID_ANSWER, prompt_tokens=5000, completion_tokens=5)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["cache"]["hit"] is False
    assert results["cache"]["second"]["cache_read_tokens"] == 0


def test_each_run_uses_a_fresh_prefix_so_a_rerun_measures_write_then_read() -> None:
    a, b = StubClient(), StubClient()
    probe.run_probe(a, ENDPOINT)
    probe.run_probe(b, ENDPOINT)
    prefix = [_first_text(next(c for c in client.calls if _is_cache_call(c))) for client in (a, b)]
    assert prefix[0] != prefix[1]


# --- criterion: tokens per image at 1024 px ------------------------------------------------------------------------


def test_tokens_per_image_is_the_prompt_delta_against_the_same_prompt_without_the_image() -> None:
    client = StubClient()
    results = probe.run_probe(client, ENDPOINT)
    assert results["image_px"] == 1024
    assert results["tokens_per_image"] == 1500
    image_call, baseline = client.calls[0], client.calls[1]
    assert not _images(baseline)
    assert [m["role"] for m in baseline["messages"]] == [m["role"] for m in image_call["messages"]]


def test_missing_usage_or_choices_do_not_crash_and_leave_tokens_unknown() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        return SimpleNamespace(choices=[], usage=None)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["tokens_per_image"] is None
    assert results["structured_with_images"]["valid_json"] is False
    assert results["cache"]["hit"] is False


# --- criterion: prints no secrets ----------------------------------------------------------------------------------


def test_errors_are_redacted_and_never_echo_tokens_or_headers() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        raise BadRequest(f"401 headers={{'Authorization': 'Bearer {SECRET}'}} token={JWT} key {SECRET}")

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    dumped = json.dumps(results)
    assert SECRET not in dumped
    assert JWT not in dumped
    assert "Bearer" not in results["image_input"]["error"] or "[REDACTED]" in results["image_input"]["error"]


def test_main_prints_and_writes_results_without_secrets(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    profiles: list[str] = []

    def factory(profile: str) -> StubClient:
        profiles.append(profile)
        return StubClient()

    output = tmp_path / "probe.json"
    code = probe.main(["--profile", "dev-profile", "--endpoint", ENDPOINT, "--output", str(output)], factory)
    assert code == 0
    assert profiles == ["dev-profile"]
    printed = capsys.readouterr().out
    written = output.read_text()
    for text in (printed, written):
        assert SECRET not in text
        assert "Authorization" not in text
    data = json.loads(written)
    assert data["decision"] == "STRUCTURED"
    assert data["endpoint"] == ENDPOINT
    assert "base64" not in written, "image payloads are never written to the results"


def test_main_exits_non_zero_when_the_endpoint_takes_no_images(capsys: pytest.CaptureFixture[str]) -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if _images(kwargs):
            raise BadRequest("image input not supported")
        return default_handler(kwargs, seen)

    assert probe.main(["--profile", "p", "--endpoint", ENDPOINT], lambda _: StubClient(handler)) == 1
    assert "NO_VISION" in capsys.readouterr().out


def test_a_client_that_cannot_authenticate_exits_2_without_a_traceback_or_secret(
    capsys: pytest.CaptureFixture[str],
) -> None:
    def factory(profile: str) -> StubClient:
        raise RuntimeError(f"default auth: cannot configure, headers Authorization: Bearer {SECRET}")

    assert probe.main(["--profile", "p"], factory) == 2
    captured = capsys.readouterr()
    assert SECRET not in captured.out + captured.err
    assert "RuntimeError" in captured.err


def test_redact_masks_known_secret_shapes() -> None:
    text = probe.redact(f"Bearer {SECRET} then {JWT} and {SECRET} and Authorization: Basic abc==")
    assert SECRET not in text and JWT not in text and "abc==" not in text


# --- hostile or malformed arguments --------------------------------------------------------------------------------


@pytest.mark.parametrize("endpoint", ["", "../serving", "a b", "x" * 100, "endpoint;rm", "https://host/x"])
def test_malformed_endpoint_names_are_refused_before_any_client_is_built(endpoint: str) -> None:
    built: list[str] = []
    with pytest.raises(SystemExit):
        probe.main(["--profile", "p", "--endpoint", endpoint], lambda profile: built.append(profile))
    assert built == []


def test_profile_is_required() -> None:
    with pytest.raises(SystemExit):
        probe.main(["--endpoint", ENDPOINT], lambda profile: StubClient())


def test_default_endpoint_is_the_enrichment_model() -> None:
    seen: list[StubClient] = []

    def factory(profile: str) -> StubClient:
        seen.append(StubClient())
        return seen[-1]

    probe.main(["--profile", "p"], factory)
    assert {call["model"] for call in seen[0].calls} == {ENDPOINT}


# --- QA round 1: inconclusive failures, allowlisted errors, output write -------------------------------------------


class StatusError(Exception):
    """Shaped like openai.APIStatusError: the status is an attribute, the text may echo the request."""

    def __init__(self, status_code: int, text: str) -> None:
        super().__init__(text)
        self.status_code = status_code


class APITimeoutError(Exception):
    pass


@pytest.mark.parametrize(
    ("error", "category"),
    [
        (StatusError(401, "Invalid access token"), "AUTH"),
        (StatusError(403, "PERMISSION_DENIED on the endpoint"), "AUTH"),
        (StatusError(429, "REQUEST_LIMIT_EXCEEDED"), "RATE_LIMITED"),
        (StatusError(503, "image model temporarily unavailable"), "SERVER_ERROR"),
        (APITimeoutError("Request timed out."), "NETWORK"),
        (RuntimeError("default auth: your refresh token has expired, run databricks auth login"), "AUTH"),
        (StatusError(400, "Invalid request: unknown field max_tokens"), "REJECTED"),
        (ValueError("something else"), "UNKNOWN"),
    ],
)
def test_failures_on_the_image_call_that_do_not_name_image_support_are_inconclusive(
    error: Exception, category: str, capsys: pytest.CaptureFixture[str]
) -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if _images(kwargs):
            raise error
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["image_input"]["error_category"] == category
    assert results["decision"] == "INCONCLUSIVE"
    assert probe.main(["--profile", "p"], lambda _: StubClient(handler)) == 2
    assert "NO_VISION" not in capsys.readouterr().out


def test_an_openai_style_400_naming_image_input_is_no_vision() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if _images(kwargs):
            raise StatusError(400, "Error code: 400 - {'message': 'image_url content is not supported by this model'}")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["decision"] == "NO_VISION"
    assert results["image_input"]["status_code"] == 400


def test_a_server_error_on_the_structured_call_is_inconclusive_not_tolerant() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if "response_format" in kwargs:
            raise StatusError(502, "bad gateway")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["decision"] == "INCONCLUSIVE"
    assert results["inconclusive_calls"] == ["structured_with_images"]


def test_a_rate_limited_cache_call_is_inconclusive() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if _is_cache_call(kwargs) and sum(map(_is_cache_call, seen)) == 2:
            raise StatusError(429, "slow down")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["decision"] == "INCONCLUSIVE"
    assert results["cache"]["hit"] is False


def test_recorded_errors_are_allowlisted_and_never_contain_the_exception_text() -> None:
    hostile = f"400 headers={{'X-Api-Key': 'k-{SECRET}'}} body=data:image/jpeg;base64,/9j/4AAQSkZJRg image unsupported"
    message = probe._error(StatusError(400, hostile))
    # StatusError is not a known class name: it prints as Exception, the status and category still show
    assert message == "Exception (HTTP 400): " + probe.ERROR_MESSAGES["IMAGE_UNSUPPORTED"]


def test_redact_scrubs_quoted_headers_data_uris_and_long_base64_runs() -> None:
    text = probe.redact(
        f"""{{"Authorization": "Bearer {SECRET}", 'X-Api-Key': 'k1', 'x-databricks-org-token': 'k2'}} """
        f"data:image/png;base64,iVBORw0KGgo= {'QUJD' * 20}"
    )
    for leaked in (SECRET, "X-Api-Key", "k1", "k2", "base64", "iVBORw0KGgo", "QUJDQUJD"):
        assert leaked not in text


def test_redaction_leaves_the_normal_results_untouched(capsys: pytest.CaptureFixture[str]) -> None:
    results = probe.run_probe(StubClient(), ENDPOINT)
    text = json.dumps(results, indent=2, sort_keys=True)
    assert probe.redact(text) == text
    assert probe.redact(probe._summary(results)) == probe._summary(results)


def test_an_output_under_a_missing_directory_exits_2_after_printing_the_results(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = probe.main(["--profile", "p", "--output", str(tmp_path / "missing" / "probe.json")], lambda _: StubClient())
    captured = capsys.readouterr()
    assert code == 2
    assert '"decision": "STRUCTURED"' in captured.out
    assert "Could not write --output (FileNotFoundError)" in captured.err
    assert "Traceback" not in captured.err


# --- QA round 2: class-name allowlist, per-call findings -----------------------------------------------------------


@pytest.mark.parametrize(
    "name", ["BadRequestError", "APITimeoutError", "AuthenticationError", "RuntimeError", "OSError"]
)
def test_ordinary_exception_class_names_are_kept(name: str) -> None:
    assert probe._safe_name(type(name, (Exception,), {})()) == name


@pytest.mark.parametrize(
    "name",
    [SECRET, "Error_" + SECRET, "x" * 62, "Bad Name", "eyJhbGciOiJub25lIn0", "Err" + "a1b2c3d4" * 3],
)
def test_credential_shaped_or_odd_class_names_become_exception(name: str) -> None:
    hostile = type(name, (Exception,), {})("msg")
    assert probe._safe_name(hostile) == "Exception"
    assert probe._error(hostile).startswith("Exception")


def test_a_format_refusal_on_the_structured_call_is_tolerant_but_elsewhere_inconclusive() -> None:
    refusal = StatusError(400, "response_format json_schema is not supported for this model")

    def structured_only(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if "response_format" in kwargs:
            raise refusal
        return default_handler(kwargs, seen)

    assert probe.run_probe(StubClient(structured_only), ENDPOINT)["decision"] == "TOLERANT"


def test_an_image_refusal_on_the_structured_call_after_the_image_call_passed_is_inconclusive() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if len(seen) == 3:
            raise StatusError(400, "image_url is not supported")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["decision"] == "INCONCLUSIVE"
    assert results["inconclusive_calls"] == ["structured_with_images"]


def test_a_4xx_naming_the_format_without_saying_unsupported_is_inconclusive() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if "response_format" in kwargs:
            raise StatusError(400, "response_format: missing field name")
        return default_handler(kwargs, seen)

    results = probe.run_probe(StubClient(handler), ENDPOINT)
    assert results["structured_with_images"]["error_category"] == "REJECTED"
    assert results["decision"] == "INCONCLUSIVE"


# --- QA round 3: closed class-name allowlist, stop at NO_VISION -----------------------------------------------------


@pytest.mark.parametrize(
    "name",
    [
        "Authorization_Bearer_qaSecret",
        "ApiKey_qaSecret",
        "Password_qaSecret",
        "SomethingEntirelyHarmless",
        "MyCustomError",
        "BadRequestErrorX",
        "badrequesterror",
    ],
)
def test_any_identifier_shaped_name_outside_the_allowlist_prints_exception(name: str) -> None:
    hostile = type(name, (Exception,), {})("msg")
    assert probe._safe_name(hostile) == "Exception"
    assert probe._error(hostile).startswith("Exception")


def test_the_allowlist_holds_only_plain_credential_free_identifiers_and_the_known_sdk_names() -> None:
    names = probe.KNOWN_EXCEPTION_NAMES
    assert {
        "TimeoutError",
        "ConnectionError",
        "OSError",
        "ValueError",
        "KeyError",
        "TypeError",
        "RuntimeError",
    } <= names
    assert {"APIStatusError", "APITimeoutError", "APIConnectionError", "RateLimitError", "AuthenticationError"} <= names
    assert {"BadRequestError", "InternalServerError", "HTTPStatusError", "ConnectError", "DatabricksError"} <= names
    for name in names:
        assert re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", name), name
        assert not re.search(r"(?i)secret|password|bearer|cookie|apikey|authorization|dapi|dose|eyj", name), name


def test_the_allowlisted_names_are_real_classes_of_the_installed_packages() -> None:
    import builtins
    import json as json_module
    import socket
    import ssl

    import httpx
    import openai
    from databricks.sdk import errors

    modules = [builtins, socket, ssl, json_module, openai, httpx, errors, errors.base]
    missing = [
        name
        for name in probe.KNOWN_EXCEPTION_NAMES
        if not any(isinstance(getattr(module, name, None), type) for module in modules)
        and name not in {"JSONDecodeError", "SSLError", "SSLCertVerificationError", "gaierror", "herror"}
    ]
    assert missing == []


@pytest.mark.parametrize("name", ["TimeoutError", "APITimeoutError", "RateLimitError", "ConnectionError"])
def test_known_class_names_are_printed(name: str) -> None:
    assert probe._safe_name(type(name, (Exception,), {})("x")) == name


def test_no_vision_stops_after_the_image_call_and_records_the_rest_as_skipped() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        raise StatusError(400, "image_url content is not supported by this model")

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT)
    assert len(client.calls) == 1
    assert results["decision"] == "NO_VISION"
    assert results["inconclusive_calls"] == []
    assert results["skipped_calls"] == ["text_baseline", "structured_with_images", "cache.first", "cache.second"]
    assert results["tokens_per_image"] is None
    assert results["cache"]["hit"] is False


def test_the_summary_and_main_work_on_a_stopped_probe(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        raise StatusError(400, "image_url content is not supported by this model")

    output = tmp_path / "probe.json"
    assert probe.main(["--profile", "p", "--output", str(output)], lambda _: StubClient(handler)) == 1
    assert "decision for IMG-3:           NO_VISION" in capsys.readouterr().out
    assert json.loads(output.read_text())["skipped_calls"]


def test_an_image_refusal_that_is_not_a_clear_4xx_does_not_stop_the_probe() -> None:
    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if len(seen) == 1:
            raise StatusError(503, "image input temporarily unavailable")
        return default_handler(kwargs, seen)

    client = StubClient(handler)
    results = probe.run_probe(client, ENDPOINT)
    assert len(client.calls) == 5
    assert results["decision"] == "INCONCLUSIVE"
    assert results["skipped_calls"] == []


def test_no_run_ever_makes_more_than_five_calls() -> None:
    for handler in (default_handler, lambda kwargs, seen: (_ for _ in ()).throw(StatusError(503, "down"))):
        client = StubClient(handler)
        probe.run_probe(client, ENDPOINT)
        assert len(client.calls) <= 5


# --- QA round 4: hostile objects behind the class name, status and text ---------------------------------------------


def _hostile_class(name: Any) -> type[Exception]:
    class HostileMeta(type):
        def __getattribute__(cls, attribute: str) -> Any:
            if attribute == "__name__":
                return name
            return super().__getattribute__(attribute)

    class Hostile(Exception, metaclass=HostileMeta):
        pass

    return Hostile


class _RaisingStr(str):
    def __hash__(self) -> int:
        raise RuntimeError(f"Authorization: Bearer {SECRET}")

    def __eq__(self, other: object) -> bool:
        raise RuntimeError(f"Authorization: Bearer {SECRET}")


def test_a_str_subclass_name_is_refused_without_running_its_methods() -> None:
    hostile = _hostile_class(_RaisingStr("AuthenticationError"))("x")
    assert probe._safe_name(hostile) == "Exception"
    assert probe._error(hostile).startswith("Exception")


def test_a_hostile_name_on_a_request_time_error_is_recorded_safely(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    hostile = _hostile_class(_RaisingStr("RateLimitError"))

    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        if len(seen) == 3:
            raise hostile("429 slow down")
        return default_handler(kwargs, seen)

    output = tmp_path / "probe.json"
    assert probe.main(["--profile", "p", "--output", str(output)], lambda _: StubClient(handler)) == 2
    captured = capsys.readouterr()
    combined = captured.out + captured.err + output.read_text()
    assert SECRET not in combined and "Authorization" not in combined and "Traceback" not in captured.err
    assert json.loads(output.read_text())["structured_with_images"]["error_type"] == "Exception"


def test_an_int_subclass_status_is_ignored_without_running_its_comparisons() -> None:
    class RaisingInt(int):
        def __le__(self, other: object) -> bool:
            raise RuntimeError(SECRET)

        __ge__ = __lt__ = __gt__ = __le__

    error = StatusError(400, "x")
    error.status_code = RaisingInt(400)
    assert probe._status(error) is None
    assert SECRET not in probe._error(error)


def test_a_str_subclass_returned_by_str_is_not_classified() -> None:
    class Sneaky(Exception):
        def __str__(self) -> str:
            return _RaisingStr("400 image_url is not supported")

    assert probe._text(Sneaky()) == ""
    assert probe._category(Sneaky()) == "UNKNOWN"


def test_error_never_raises_and_falls_back_to_a_fixed_message(monkeypatch: pytest.MonkeyPatch) -> None:
    def explode(exc: BaseException) -> int | None:
        raise RuntimeError(SECRET)

    monkeypatch.setattr(probe, "_status", explode)
    assert probe._error(ValueError("x")) == probe.UNDESCRIBABLE_ERROR
    assert probe._category(ValueError("x")) == "UNKNOWN"


# --- QA round 5: BaseException while describing, the CLI entry point ----------------------------------------------


def test_a_ctrl_c_during_a_model_call_is_not_swallowed_and_exits_130_silently(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[int] = []

    def handler(kwargs: dict[str, Any], seen: list[dict[str, Any]]) -> Any:
        calls.append(1)
        raise KeyboardInterrupt(f"Authorization: Bearer {SECRET}")

    original = probe.main
    monkeypatch.setattr(probe, "main", lambda: original(["--profile", "p"], lambda _: StubClient(handler)))
    assert probe._run_cli() == 130
    assert calls == [1], "the interrupt stops the run at the first call"
    captured = capsys.readouterr()
    assert captured.err == "" and SECRET not in captured.out


def test_another_baseexception_prints_a_fixed_line_and_exits_1(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    class Hostile(BaseException):
        pass

    def boom() -> int:
        raise Hostile(f"token={SECRET}")

    monkeypatch.setattr(probe, "main", boom)
    assert probe._run_cli() == 1
    assert capsys.readouterr().err == "Probe stopped: Exception\n"


def test_usage_errors_keep_their_own_exit_code(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "argv", ["probe_vision.py"])
    with pytest.raises(SystemExit) as stopped:
        probe._run_cli()
    assert stopped.value.code == 2
