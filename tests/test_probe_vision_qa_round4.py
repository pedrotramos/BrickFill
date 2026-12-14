from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("probe_vision_qa_round4", ROOT / "scripts" / "probe_vision.py")
assert SPEC and SPEC.loader
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


def test_hostile_string_subclass_from_class_name_cannot_escape_the_allowlist(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # fake value assembled at runtime: no literal for the repository secret scanner (gitleaks) to flag
    secret = "qa" + "Secret_" + "0123456789"

    class HostileName(str):
        def __hash__(self) -> int:
            raise LeakingError(f"Authorization: Bearer {secret}")

    class HostileMeta(type):
        def __getattribute__(cls, name: str) -> Any:
            if name == "__name__":
                return HostileName("AuthenticationError")
            return super().__getattribute__(name)

    class LeakingError(Exception, metaclass=HostileMeta):
        pass

    def factory(profile: str) -> Any:
        raise LeakingError("safe message")

    assert probe.main(["--profile", "stub"], factory) == 2
    captured = capsys.readouterr()
    assert secret not in captured.out + captured.err
    assert "Authorization" not in captured.out + captured.err
    assert "Traceback" not in captured.err
