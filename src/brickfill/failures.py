"""The failure registry (design 4.4): one table of every way a product, a run or an image can fail.

The job writes ``work_item.error_code`` (and ``error_params``) from this table; the app groups open exceptions by it and
offers the action through the plan dialog (a retry is always a new plan, never a hidden spend). ``scripts/
export_failure_codes.py`` writes the table to ``app/brickfill/config/failure-codes.json`` (a test fails while that copy
is stale) and the app renders each code from ``errors.json`` in every language.

The catalog of validation findings (``issues.py``, ``quality.py``) is a separate catalog on purpose: those are content
findings about a result that exists, not failures to produce one.

No runtime imports (no Spark, no model client): the classifier recognizes errors by their attributes, so the module
loads in the tests and in the app's tooling.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

PARAM_MESSAGE_LIMIT = 300


class Scope(str, Enum):
    PRODUCT = "PRODUCT"
    RUN = "RUN"
    IMAGE = "IMAGE"


class Action(str, Enum):
    RETRY = "RETRY"
    ATTACH_EVIDENCE = "ATTACH_EVIDENCE"
    LEAVE_EMPTY = "LEAVE_EMPTY"
    NOTIFY_ADMIN = "NOTIFY_ADMIN"
    NONE = "NONE"


class FailureCode(Enum):
    """The code is the member's name and value; its attributes (``scope``, ``severity``, ``retryable``,
    ``retry_credits``, ``action``) come from the table below. ``retry_credits`` is what a retry costs on top (None: a
    whole product run, which the plan estimates)."""

    # product scope
    BLANK_SCREENSHOT = "BLANK_SCREENSHOT"
    NO_REFERENCE = "NO_REFERENCE"
    SOURCE_BLOCKED = "SOURCE_BLOCKED"
    NO_SOURCES_FOUND = "NO_SOURCES_FOUND"
    PAGE_TIMEOUT = "PAGE_TIMEOUT"
    EDITORIAL_RULE_FAILED = "EDITORIAL_RULE_FAILED"
    # run scope
    CREDITS_EXHAUSTED = "CREDITS_EXHAUSTED"
    BUDGET_EXHAUSTED = "BUDGET_EXHAUSTED"
    MODEL_UNAVAILABLE = "MODEL_UNAVAILABLE"
    MODEL_INCOMPATIBLE = "MODEL_INCOMPATIBLE"
    RUN_CANCELLED = "RUN_CANCELLED"
    JOB_FAILED = "JOB_FAILED"
    JOB_ENDED_OPEN = "JOB_ENDED_OPEN"
    # image scope (design 4.10); an image failure never fails the product's text enrichment
    IMG_FETCH_BLOCKED = "IMG_FETCH_BLOCKED"
    IMG_FETCH_FAILED = "IMG_FETCH_FAILED"
    IMG_TOO_LARGE = "IMG_TOO_LARGE"
    IMG_NOT_IMAGE = "IMG_NOT_IMAGE"
    IMG_DECODE_FAILED = "IMG_DECODE_FAILED"
    IMG_TOO_SMALL = "IMG_TOO_SMALL"
    IMG_DUPLICATE = "IMG_DUPLICATE"
    IMG_WATERMARK = "IMG_WATERMARK"
    IMG_WRONG_PRODUCT = "IMG_WRONG_PRODUCT"
    IMG_ROLE_EXCLUDED = "IMG_ROLE_EXCLUDED"
    IMG_BG_NOT_NORMALIZABLE = "IMG_BG_NOT_NORMALIZABLE"
    IMG_VISION_FAILED = "IMG_VISION_FAILED"
    IMG_NO_CANDIDATES = "IMG_NO_CANDIDATES"

    @property
    def code(self) -> str:
        return self.name

    @property
    def scope(self) -> Scope:
        return _TABLE[self.name][0]

    @property
    def severity(self) -> str:
        return _TABLE[self.name][1]

    @property
    def retryable(self) -> bool:
        return _TABLE[self.name][2]

    @property
    def retry_credits(self) -> int | None:
        return _TABLE[self.name][3]

    @property
    def action(self) -> Action:
        return _TABLE[self.name][4]


_P, _R, _I = Scope.PRODUCT, Scope.RUN, Scope.IMAGE
# code: (scope, severity, retryable, retry_credits, action)
_TABLE: dict[str, tuple[Scope, str, bool, int | None, Action]] = {
    "BLANK_SCREENSHOT": (_P, "WARNING", True, 1, Action.RETRY),
    "NO_REFERENCE": (_P, "WARNING", False, 0, Action.ATTACH_EVIDENCE),
    "SOURCE_BLOCKED": (_P, "WARNING", False, 0, Action.NONE),  # the next source is tried automatically
    "NO_SOURCES_FOUND": (_P, "ERROR", False, 0, Action.ATTACH_EVIDENCE),
    "PAGE_TIMEOUT": (_P, "WARNING", True, 1, Action.RETRY),
    "EDITORIAL_RULE_FAILED": (_P, "ERROR", False, 0, Action.NONE),  # raised by publish
    "CREDITS_EXHAUSTED": (_R, "ERROR", False, 0, Action.NOTIFY_ADMIN),  # Firecrawl 402 / credit error
    "BUDGET_EXHAUSTED": (_R, "ERROR", False, 0, Action.NOTIFY_ADMIN),  # our monthly budget (app_limit)
    "MODEL_UNAVAILABLE": (_R, "ERROR", True, None, Action.RETRY),
    "MODEL_INCOMPATIBLE": (_R, "ERROR", False, 0, Action.NOTIFY_ADMIN),  # a check_model / check_search failure
    "RUN_CANCELLED": (_R, "INFO", True, None, Action.RETRY),
    "JOB_FAILED": (_R, "ERROR", True, None, Action.RETRY),  # unknown
    # set by the app's reconciler: the Jobs run is over and the item was never closed by the job
    "JOB_ENDED_OPEN": (_R, "ERROR", True, None, Action.RETRY),
    "IMG_FETCH_BLOCKED": (_I, "WARNING", False, 0, Action.NONE),  # the guard refused the address
    "IMG_FETCH_FAILED": (_I, "WARNING", True, 0, Action.RETRY),
    "IMG_TOO_LARGE": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_NOT_IMAGE": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_DECODE_FAILED": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_TOO_SMALL": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_DUPLICATE": (_I, "INFO", False, 0, Action.NONE),
    "IMG_WATERMARK": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_WRONG_PRODUCT": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_ROLE_EXCLUDED": (_I, "INFO", False, 0, Action.NONE),
    "IMG_BG_NOT_NORMALIZABLE": (_I, "WARNING", False, 0, Action.NONE),
    "IMG_VISION_FAILED": (_I, "WARNING", True, 0, Action.RETRY),
    "IMG_NO_CANDIDATES": (_I, "INFO", False, 0, Action.LEAVE_EMPTY),
}


def registry() -> list[dict[str, Any]]:
    """The table as the app reads it (``failure-codes.json``), in declaration order."""
    return [
        {
            "code": code.code,
            "scope": code.scope.value,
            "severity": code.severity,
            "retryable": code.retryable,
            "retryCredits": code.retry_credits,
            "action": code.action.value,
        }
        for code in FailureCode
    ]


class RunCancelled(Exception):  # a signal, not an error: the app asked to stop this product
    """Raised between stages when ``work_item.cancel_requested`` is set."""


@dataclass(frozen=True)
class Failure:
    code: FailureCode
    params: dict[str, Any] = field(default_factory=dict)


# Firecrawl and the source pages report a status in the text of the error ("the page answered HTTP 403", "402 Payment
# Required", "statusCode: 504"); the agent builds that text, so the classifier reads it back.
_STATUS = re.compile(r"(?:\bHTTP\s*|status(?:\s*code)?\W{1,3})([45]\d\d)\b", re.IGNORECASE)
_CREDITS = re.compile(
    r"insufficient credits|out of credits|credits? (?:exhausted|exceeded|limit)|payment required", re.IGNORECASE
)
_TIMEOUT = re.compile(r"timed? ?out|timeout", re.IGNORECASE)
_BLANK = re.compile(r"blank screenshot", re.IGNORECASE)
_MODEL_SHAPE = re.compile(
    r"unsupported|not supported|invalid (?:tool|schema|parameter)|response_format|web_search", re.IGNORECASE
)
_TIMEOUT_STATUSES = {408, 504}


def _text(error: BaseException | str | None) -> str:
    return "" if error is None else str(error) if isinstance(error, str) else f"{type(error).__name__}: {error}"


def _status_of(error: BaseException | str | None) -> int | None:
    attribute = getattr(error, "status_code", None)
    if isinstance(attribute, int):
        return attribute
    match = _STATUS.search(_text(error))
    return int(match.group(1)) if match else None


def _is_model_error(error: BaseException | str | None) -> bool:
    module = type(error).__module__ if isinstance(error, BaseException) else ""
    return module.split(".")[0] == "openai"


def _params(error: BaseException | str | None, status: int | None = None) -> dict[str, Any]:
    params: dict[str, Any] = {}
    if status is not None:
        params["status"] = status
    message = _text(error)[:PARAM_MESSAGE_LIMIT]
    if message:
        params["message"] = message
    return params


def classify_failure(error: BaseException | str | None, *, model_check: bool = False) -> Failure:
    """What went wrong, as a registry code plus the facts worth showing (``status``, a bounded ``message``).

    ``model_check`` is set for the failures of the checks that run before any paid request (``check_model`` and
    ``check_search``): there an endpoint that refuses the request shape is incompatible (an admin changes it) and
    anything else is unavailable (a retry may work).
    """
    if isinstance(error, RunCancelled):
        return Failure(FailureCode.RUN_CANCELLED, {})
    text = _text(error)
    status = _status_of(error)
    if _BLANK.search(text):
        return Failure(FailureCode.BLANK_SCREENSHOT, {})
    if status == 402 or _CREDITS.search(text):
        return Failure(FailureCode.CREDITS_EXHAUSTED, _params(error, 402 if status == 402 else None))
    if model_check or _is_model_error(error):
        shaped = status in (400, 422) or (status is None and bool(_MODEL_SHAPE.search(text)))
        return Failure(
            FailureCode.MODEL_INCOMPATIBLE if shaped else FailureCode.MODEL_UNAVAILABLE, _params(error, status)
        )
    if status in _TIMEOUT_STATUSES or _TIMEOUT.search(text):
        return Failure(FailureCode.PAGE_TIMEOUT, _params(error, status))
    if status is not None:
        return Failure(FailureCode.SOURCE_BLOCKED, {"status": status})
    return Failure(FailureCode.JOB_FAILED, _params(error))
