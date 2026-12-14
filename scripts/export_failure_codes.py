"""Write app/brickfill/config/failure-codes.json from src/brickfill/failures.py.

The app bundle does not sync src/, so the app reads this copy. Run after changing the registry (a test fails while the
copy is stale):

    uv run python scripts/export_failure_codes.py
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "brickfill" / "failures.py"
GENERATED = ROOT / "app" / "brickfill" / "config" / "failure-codes.json"


def _registry() -> list[dict]:
    # loaded from its file: the module has no runtime imports, so the script needs neither Spark nor an installed package
    spec = importlib.util.spec_from_file_location("brickfill_failures", SOURCE)
    module = importlib.util.module_from_spec(spec)
    import sys

    sys.modules[spec.name] = module  # dataclasses and Enum look the module up by name
    try:
        spec.loader.exec_module(module)
    finally:
        sys.modules.pop(spec.name, None)
    return module.registry()


def render() -> str:
    return json.dumps(_registry(), indent=2, ensure_ascii=False) + "\n"


def main() -> None:
    GENERATED.parent.mkdir(parents=True, exist_ok=True)
    GENERATED.write_text(render(), encoding="utf-8")
    print(f"Wrote {GENERATED.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
