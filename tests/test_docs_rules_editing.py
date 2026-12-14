"""Documentation regression: rules editing has been fail-closed since 1.0 (design F4, CHANGELOG "Breaking changes").

An empty ``settings_editors`` used to mean "every app user may edit Settings". It now means nobody until an administrator
exists (``app_admins``). These tests read the documentation text, so the stale wording cannot come back unnoticed.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
EDITOR_VARIABLES = re.compile(
    r"settings_editors|SETTINGS_EDITORS|agent_instructions_editors|AGENT_INSTRUCTIONS_EDITORS"
)
# Wording that gives "everyone" the right to edit, or tells an operator to open editing by setting the variable to none.
OPEN_BY_DEFAULT = re.compile(
    r"every\s+(app\s+)?user|all\s+(app\s+)?users|everyone|anyone|any\s+(app\s+)?user|set the variable to `?none`?",
    re.IGNORECASE,
)


def _tracked(*patterns: str) -> list[Path]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *patterns], cwd=ROOT, check=True, capture_output=True, text=True
    ).stdout
    return [ROOT / name for name in out.split("\0") if name]


def _markdown() -> list[Path]:
    # The CHANGELOG keeps the history ("an empty settings_editors meant every app user"), so it is the one exception.
    return [p for p in _tracked("*.md") if p.name != "CHANGELOG.md" and "node_modules" not in p.parts]


def test_no_document_says_an_empty_editor_list_opens_editing():
    offenders = []
    for path in _markdown():
        for number, line in enumerate(path.read_text().splitlines(), start=1):
            if EDITOR_VARIABLES.search(line) and OPEN_BY_DEFAULT.search(line):
                # threat-model.md describes the old behavior it closed, in the past tense
                if path.name == "threat-model.md" and "when the editors list was empty" in line:
                    continue
                offenders.append(f"{path.relative_to(ROOT)}:{number}: {line.strip()[:120]}")
    assert not offenders, "stale open-by-default wording:\n" + "\n".join(offenders)


def test_the_bundle_descriptions_say_nobody_until_an_administrator_exists():
    variables = yaml.safe_load((ROOT / "app" / "brickfill" / "databricks.yml").read_text())["variables"]
    for name in ("settings_editors", "agent_instructions_editors"):
        description = variables[name]["description"].lower()
        assert not OPEN_BY_DEFAULT.search(description), name
    assert "app_admins" in variables["settings_editors"]["description"]


def test_the_app_readme_and_the_setup_guide_document_app_admins():
    for relative in ("app/brickfill/README.md", "docs/setup-guide.md", "docs/configuration.md"):
        text = (ROOT / relative).read_text()
        assert "app_admins" in text, f"{relative} does not mention app_admins"


def test_no_tracked_file_names_a_personal_workspace_or_profile():
    """The repository is public: the owner's workspace profile and project names stay out of every tracked text file."""
    # The words are built from pieces so that this file does not contain them.
    words = ("loj" + "inha", "fe-" + "vm-", "tio-" + "pedro")
    offenders = []
    for path in _tracked("*"):
        if not path.is_file():
            continue
        try:
            text = path.read_text()
        except (UnicodeDecodeError, OSError):
            continue  # a binary file (images, fonts)
        for number, line in enumerate(text.splitlines(), start=1):
            if any(word in line.lower() for word in words):
                offenders.append(f"{path.relative_to(ROOT)}:{number}")
    assert not offenders, "a personal workspace or profile name is in tracked files:\n" + "\n".join(offenders)
