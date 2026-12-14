"""Every cell of every notebook is either a magic cell or valid Python.

A Databricks source notebook (`.py`) is split into cells by `# COMMAND ----------`. A cell whose lines start with
`# MAGIC` is a magic cell and must open with `# MAGIC %md` (or another `%` magic); without that header Databricks runs
the text as Python and fails with a SyntaxError at run time, after earlier cells already did their work (a run once
stayed open in the app for that reason). Nothing else catches it before a deploy, so this guard reads every notebook.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

NOTEBOOKS = sorted((Path(__file__).resolve().parents[1] / "notebooks").glob("*.py"))
SEPARATOR = "# COMMAND ----------"
MAGIC = "# MAGIC"


def cells(source: str) -> list[tuple[int, list[str]]]:
    """(first line number, lines) of each cell; the header line `# Databricks notebook source` is not a cell."""
    found: list[tuple[int, list[str]]] = []
    current: list[str] = []
    start = 1
    for number, line in enumerate(source.splitlines(), start=1):
        if line.strip() == SEPARATOR:
            found.append((start, current))
            current, start = [], number + 1
        else:
            current.append(line)
    found.append((start, current))
    return [(number, lines) for number, lines in found if any(line.strip() for line in lines)]


def is_magic(lines: list[str]) -> bool:
    return any(line.startswith(MAGIC) for line in lines)


def problems(path: Path) -> list[str]:
    found: list[str] = []
    for number, lines in cells(path.read_text(encoding="utf-8")):
        body = [line for line in lines if line.strip() and line.strip() != "# Databricks notebook source"]
        if not body:
            continue
        where = f"{path.name}:{number}"
        if is_magic(body):
            first = body[0]
            if not first.startswith(MAGIC + " %") or any(not line.startswith(MAGIC) for line in body):
                found.append(f"{where}: a MAGIC cell must start with '# MAGIC %md' (or another %magic): {first!r}")
            continue
        try:
            ast.parse("\n".join(lines))
        except SyntaxError as error:
            found.append(f"{where}: the cell does not compile: {error.msg} (cell line {error.lineno})")
    return found


def test_the_notebooks_are_found() -> None:
    assert {path.name for path in NOTEBOOKS} >= {"11_enrich.py", "12_load_lakebase.py"}


@pytest.mark.parametrize("path", NOTEBOOKS, ids=lambda path: path.name)
def test_every_cell_is_a_magic_cell_with_its_header_or_compiles(path: Path) -> None:
    assert problems(path) == []


def test_the_guard_rejects_a_magic_cell_without_its_header(tmp_path: Path) -> None:
    broken = tmp_path / "broken.py"
    broken.write_text(
        "# Databricks notebook source\nx = 1\n\n# COMMAND ----------\n\n# MAGIC ## Title\n# MAGIC Field by field: a > b\n"
    )
    assert len(problems(broken)) == 1


def test_the_guard_rejects_a_python_cell_that_does_not_compile(tmp_path: Path) -> None:
    broken = tmp_path / "broken.py"
    broken.write_text("# Databricks notebook source\nx = 1\n\n# COMMAND ----------\n\nField by field: a > b\n")
    assert len(problems(broken)) == 1


def test_the_guard_accepts_magic_and_python_cells(tmp_path: Path) -> None:
    fine = tmp_path / "fine.py"
    fine.write_text("# Databricks notebook source\n# MAGIC %md\n# MAGIC ## Title\n\n# COMMAND ----------\n\nx = 1\n")
    assert problems(fine) == []
