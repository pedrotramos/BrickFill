from __future__ import annotations

import subprocess
import sys
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_hostile_class_name_cannot_leak_through_a_baseexception() -> None:
    secret = "qa" + "Header_" + "2468013579"
    program = textwrap.dedent(
        """
        import importlib.util
        from pathlib import Path
        from typing import Any

        spec = importlib.util.spec_from_file_location("probe", Path("scripts/probe_vision.py"))
        assert spec and spec.loader
        probe = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(probe)
        secret = "qa" + "Header_" + "2468013579"

        class HostileMeta(type):
            def __getattribute__(cls, name: str) -> Any:
                if name == "__name__":
                    raise KeyboardInterrupt(secret)
                return super().__getattribute__(name)

        class HostileError(Exception, metaclass=HostileMeta):
            pass

        def factory(profile: str) -> Any:
            raise HostileError("safe")

        raise SystemExit(probe.main(["--profile", "stub"], factory))
        """
    )
    completed = subprocess.run(
        [sys.executable, "-c", program],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    combined = completed.stdout + completed.stderr
    assert secret not in combined
    assert "Traceback" not in completed.stderr
    assert completed.returncode == 2
