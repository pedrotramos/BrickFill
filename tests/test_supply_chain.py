"""Static checks of the supply-chain scans (design F14): Dependabot, security.yml, pinned actions, SECURITY.md."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
GITHUB = ROOT / ".github"
WORKFLOWS = sorted((GITHUB / "workflows").glob("*.yml"))
SHA = re.compile(r"^[0-9a-f]{40}$")


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text())


def _steps(workflow: dict):
    for job in workflow["jobs"].values():
        yield from job.get("steps", [])


def test_dependabot_covers_npm_uv_and_actions():
    config = _load(GITHUB / "dependabot.yml")
    assert config["version"] == 2
    by_eco = {u["package-ecosystem"]: u for u in config["updates"]}
    # uv (not pip): the Python side is managed by uv.lock, which only the uv ecosystem updates.
    assert set(by_eco) == {"npm", "uv", "github-actions"}
    assert by_eco["npm"]["directory"] == "/app/brickfill"
    assert by_eco["uv"]["directory"] == "/"
    # pyproject.toml keeps bounded ranges (>=X,<next major): in-range updates touch only uv.lock.
    assert by_eco["uv"]["versioning-strategy"] == "increase-if-necessary"
    assert by_eco["github-actions"]["directory"] == "/"
    for update in config["updates"]:
        assert update["schedule"]["interval"] in {"daily", "weekly", "monthly"}


def test_dependabot_never_rewrites_registry_hosts_silently():
    # Lock files must stay on registry.npmjs.org: updates are grouped and capped, never auto-merged.
    text = (GITHUB / "dependabot.yml").read_text()
    assert "auto-merge" not in text
    assert "open-pull-requests-limit" in text


def test_security_workflow_runs_audits_and_codeql():
    workflow = _load(GITHUB / "workflows" / "security.yml")
    triggers = workflow.get("on", workflow.get(True))
    assert {"pull_request", "push", "schedule"} <= set(triggers)
    assert workflow["permissions"] == {"contents": "read"}
    jobs = workflow["jobs"]
    assert {"npm-audit", "pip-audit", "codeql"} <= set(jobs)
    npm_run = " ".join(s.get("run", "") for s in jobs["npm-audit"]["steps"])
    assert "npm audit --omit=dev --audit-level=high" in npm_run
    assert jobs["npm-audit"]["steps"][0]  # checkout first
    pip_run = " ".join(s.get("run", "") for s in jobs["pip-audit"]["steps"])
    assert "pip-audit" in pip_run
    assert "uv export" in pip_run and "--frozen" in pip_run  # audits the locked set, adds no dependency
    languages = jobs["codeql"]["strategy"]["matrix"]["language"]
    assert set(languages) == {"javascript-typescript", "python"}
    assert jobs["codeql"]["permissions"]["security-events"] == "write"


def test_security_jobs_are_not_required_checks_yet():
    # ci-ok stays the only required check; the new scans start non-required and are promoted later.
    ci = _load(GITHUB / "workflows" / "ci.yml")
    assert ci["jobs"]["ci-ok"]["needs"] == ["python", "app", "bundles", "security"]
    security = _load(GITHUB / "workflows" / "security.yml")
    assert "ci-ok" not in security["jobs"]
    ruleset = (GITHUB / "rulesets" / "main.json").read_text()
    assert ruleset.count('"context"') == 1 and '"ci-ok"' in ruleset


def test_every_third_party_action_is_pinned_to_a_sha():
    unpinned = []
    for path in WORKFLOWS:
        for step in _steps(_load(path)):
            uses = step.get("uses")
            if not uses or uses.startswith("./"):
                continue
            ref = uses.split("@", 1)[1] if "@" in uses else ""
            if not SHA.match(ref):
                unpinned.append(f"{path.name}: {uses}")
    assert not unpinned, unpinned


def test_pinned_actions_keep_a_version_comment():
    for path in WORKFLOWS:
        for line in path.read_text().splitlines():
            if re.search(r"uses: [^./\s]\S+@[0-9a-f]{40}", line):
                assert re.search(r"# v\d", line), f"{path.name}: {line.strip()}"


def test_security_md_lists_the_checks():
    text = (ROOT / "SECURITY.md").read_text()
    for needle in ("Dependabot", "npm audit", "pip-audit", "CodeQL", "gitleaks", "SHA"):
        assert needle in text, needle


def test_every_audit_ignore_is_justified_in_security_md_and_expires():
    """An ignored advisory needs a reason in SECURITY.md and a date after which the audit fails again."""
    workflow = _load(GITHUB / "workflows" / "security.yml")
    runs = [s["run"] for s in workflow["jobs"]["pip-audit"]["steps"] if "run" in s]
    text = " ".join(runs)
    ignored = re.findall(r"--ignore-vuln\s+(\S+)", text)
    security = (ROOT / "SECURITY.md").read_text()
    for advisory in ignored:
        assert advisory in security, f"{advisory} is ignored in security.yml but not justified in SECURITY.md"
    if ignored:
        expiry = re.search(r"\[\[ \"\$\(date -u \+%F\)\" < \"(\d{4}-\d{2}-\d{2})\" \]\]", text)
        assert expiry, "an ignore needs an expiry check: [[ \"$(date -u +%F)\" < \"YYYY-MM-DD\" ]]"
        assert expiry.group(1) in security, "SECURITY.md must state the expiry date of the ignores"
