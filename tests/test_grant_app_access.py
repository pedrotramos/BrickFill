"""IMG-5: the app's service principal may start the images job (uploads), like the enrichment job."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def grant():
    spec = importlib.util.spec_from_file_location("grant_app_access", ROOT / "scripts" / "grant_app_access.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _workspace():
    calls: list[tuple[str, list]] = []
    jobs = SimpleNamespace(
        update_permissions=lambda job_id, access_control_list: calls.append((job_id, access_control_list))
    )
    return SimpleNamespace(jobs=jobs), calls


def test_the_images_job_gets_can_manage_run_for_the_app(grant, monkeypatch):
    workspace, calls = _workspace()
    monkeypatch.setenv("IMAGES_JOB_ID", "4242")
    grant.grant_images_job(workspace, "app-sp")
    [(job_id, acl)] = calls
    assert job_id == "4242"
    assert acl[0].service_principal_name == "app-sp" and acl[0].permission_level.value == "CAN_MANAGE_RUN"


@pytest.mark.parametrize("value", ["", "none", "None", "  "])
def test_an_unset_images_job_is_left_alone(grant, monkeypatch, value, capsys):
    workspace, calls = _workspace()
    monkeypatch.setenv("IMAGES_JOB_ID", value)
    grant.grant_images_job(workspace, "app-sp")
    assert calls == [] and "image uploads stay off" in capsys.readouterr().out


def test_the_enrichment_job_grant_is_unchanged(grant, monkeypatch):
    workspace, calls = _workspace()
    monkeypatch.setenv("ENRICHMENT_JOB_ID", "7")
    grant.grant_enrichment_job(workspace, "app-sp")
    assert [job_id for job_id, _ in calls] == ["7"]
