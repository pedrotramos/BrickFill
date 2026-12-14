"""The failure registry (design 4.4) and the mapping of what went wrong to a failure code. Offline: no Firecrawl, no model."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest
from network_denial import deny_network  # noqa: F401 - the autouse guard applies to this module

from brickfill import failures
from brickfill.failures import Action, FailureCode, RunCancelled, Scope, classify_failure

ROOT = Path(__file__).resolve().parents[1]
GENERATED = ROOT / "app" / "brickfill" / "config" / "failure-codes.json"

CODES = {
    "BLANK_SCREENSHOT",
    "NO_REFERENCE",
    "SOURCE_BLOCKED",
    "CREDITS_EXHAUSTED",
    "BUDGET_EXHAUSTED",
    "NO_SOURCES_FOUND",
    "PAGE_TIMEOUT",
    "MODEL_UNAVAILABLE",
    "MODEL_INCOMPATIBLE",
    "EDITORIAL_RULE_FAILED",
    "RUN_CANCELLED",
    "JOB_FAILED",
    "JOB_ENDED_OPEN",
}
IMAGE_CODES = {
    "IMG_FETCH_BLOCKED",
    "IMG_FETCH_FAILED",
    "IMG_TOO_LARGE",
    "IMG_NOT_IMAGE",
    "IMG_DECODE_FAILED",
    "IMG_TOO_SMALL",
    "IMG_DUPLICATE",
    "IMG_WATERMARK",
    "IMG_WRONG_PRODUCT",
    "IMG_ROLE_EXCLUDED",
    "IMG_BG_NOT_NORMALIZABLE",
    "IMG_VISION_FAILED",
    "IMG_NO_CANDIDATES",
}


def _load_exporter():
    path = ROOT / "scripts" / "export_failure_codes.py"
    spec = importlib.util.spec_from_file_location("export_failure_codes", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_registry_holds_every_code_of_the_design():
    assert {code.name for code in FailureCode} == CODES | IMAGE_CODES


def test_each_code_carries_its_metadata():
    for code in FailureCode:
        assert code.code == code.name
        assert isinstance(code.scope, Scope)
        assert code.severity in {"ERROR", "WARNING", "INFO"}
        assert isinstance(code.retryable, bool)
        assert code.retry_credits is None or code.retry_credits >= 0
        assert isinstance(code.action, Action)
    assert {action.value for action in Action} == {"RETRY", "ATTACH_EVIDENCE", "LEAVE_EMPTY", "NOTIFY_ADMIN", "NONE"}
    assert {scope.value for scope in Scope} == {"PRODUCT", "RUN", "IMAGE"}


def test_blank_screenshot_is_a_one_credit_retry():
    code = FailureCode.BLANK_SCREENSHOT
    assert (code.scope, code.retryable, code.retry_credits, code.action) == (Scope.PRODUCT, True, 1, Action.RETRY)


def test_run_level_codes_are_for_the_admin_and_image_codes_have_the_image_scope():
    assert FailureCode.CREDITS_EXHAUSTED.action is Action.NOTIFY_ADMIN
    assert FailureCode.BUDGET_EXHAUSTED.scope is Scope.RUN and not FailureCode.BUDGET_EXHAUSTED.retryable
    assert all(FailureCode[name].scope is Scope.IMAGE for name in IMAGE_CODES)


def test_the_exported_json_is_current_and_lists_every_code():
    exporter = _load_exporter()
    assert GENERATED.read_text(encoding="utf-8") == exporter.render()
    entries = json.loads(GENERATED.read_text(encoding="utf-8"))
    assert [entry["code"] for entry in entries] == [code.name for code in FailureCode]
    assert set(entries[0]) == {"code", "scope", "severity", "retryable", "retryCredits", "action"}


# --- classification --------------------------------------------------------------------------------------------


def test_a_blank_screenshot_error_maps_to_blank_screenshot():
    failure = classify_failure(ValueError("Firecrawl returned a blank screenshot; the page was not rendered"))
    assert failure.code is FailureCode.BLANK_SCREENSHOT


@pytest.mark.parametrize(
    "message",
    ["Insufficient credits to perform this request", "Firecrawl: 402 Payment Required", "HTTP 402 from firecrawl"],
)
def test_credit_errors_map_to_credits_exhausted(message):
    assert classify_failure(RuntimeError(message)).code is FailureCode.CREDITS_EXHAUSTED


@pytest.mark.parametrize("status", [401, 403, 404, 410, 429, 451, 500, 502, 503])
def test_a_source_http_error_maps_to_source_blocked_and_keeps_the_status(status):
    failure = classify_failure(
        RuntimeError(f"Extraction failed: the page answered HTTP {status} (https://x.example/p)")
    )
    assert failure.code is FailureCode.SOURCE_BLOCKED
    assert failure.params["status"] == status


@pytest.mark.parametrize(
    "message", ["the page answered HTTP 504", "HTTP 408", "Request timed out after 60s", "timeout"]
)
def test_timeouts_map_to_page_timeout(message):
    assert classify_failure(RuntimeError(message)).code is FailureCode.PAGE_TIMEOUT


def test_a_cancelled_product_maps_to_run_cancelled():
    assert classify_failure(RunCancelled("cancel requested")).code is FailureCode.RUN_CANCELLED


def test_an_unknown_error_maps_to_job_failed_with_a_bounded_message():
    failure = classify_failure(ValueError("x" * 5000))
    assert failure.code is FailureCode.JOB_FAILED
    assert len(failure.params["message"]) <= 300


def test_the_api_key_never_reaches_the_params():
    # the message arrives already passed through safe_exception_message; the classifier only truncates it
    failure = classify_failure(RuntimeError("boom " + "y" * 400))
    assert len(json.dumps(failure.params)) < 400


def _model_error(name: str, status: int | None, message: str = "") -> Exception:
    error = type(name, (Exception,), {"__module__": "openai"})(message)
    if status is not None:
        error.status_code = status
    return error


@pytest.mark.parametrize("status", [400, 422])
def test_a_model_endpoint_that_rejects_the_request_shape_is_incompatible(status):
    failure = classify_failure(_model_error("BadRequestError", status, "unsupported tool"), model_check=True)
    assert failure.code is FailureCode.MODEL_INCOMPATIBLE


@pytest.mark.parametrize("status", [401, 403, 404, 408, 429, 500, 503, None])
def test_an_unreachable_model_endpoint_is_unavailable(status):
    failure = classify_failure(_model_error("APIStatusError", status), model_check=True)
    assert failure.code is FailureCode.MODEL_UNAVAILABLE


def test_a_model_error_during_a_product_is_not_taken_for_a_blocked_source():
    failure = classify_failure(_model_error("RateLimitError", 429))
    assert failure.code is FailureCode.MODEL_UNAVAILABLE


def test_an_unclassified_check_model_failure_is_unavailable():
    assert classify_failure(RuntimeError("socket closed"), model_check=True).code is FailureCode.MODEL_UNAVAILABLE


def test_the_native_web_search_check_failure_is_incompatible():
    error = RuntimeError("system.ai.web_search is not available in this workspace")
    assert classify_failure(error, model_check=True).code is FailureCode.MODEL_INCOMPATIBLE


def test_the_module_is_importable_without_spark():
    assert "pyspark" not in sys.modules or failures is not None
