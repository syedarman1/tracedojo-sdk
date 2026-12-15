# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""The tracedojo command line, run as a subprocess like CI runs it."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from tracedojo import parse_batch

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / "src" / "tracedojo" / "templates" / "booking"


def cli(*args: str, cwd: Path, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    environment = {**os.environ, "PYTHONPATH": str(ROOT / "src"), **(env or {})}
    return subprocess.run(
        [sys.executable, "-m", "tracedojo", *args], cwd=cwd, capture_output=True, text=True, env=environment, timeout=120
    )


@pytest.fixture()
def dojo(tmp_path: Path) -> Path:
    (tmp_path / "dojo").mkdir()
    shutil.copy(TEMPLATE / "workflow.json", tmp_path / "dojo" / "workflow.json")
    shutil.copy(TEMPLATE / "adapter.py", tmp_path / "dojo" / "adapter.py")
    return tmp_path


def break_adapter(path: Path) -> None:
    source = path.read_text()
    source = source.replace(
        '{"customerId": "customer_7", "slot": "slot_42", "operationKey": operation_key}',
        '{"customerId": "customer_7", "slot": "slot_42", "operationKey": str(_attempt)}',
    )
    path.write_text(source)


def test_help_and_unknown_commands(tmp_path: Path):
    assert cli("--help", cwd=tmp_path).returncode == 0
    result = cli("launch", cwd=tmp_path)
    assert result.returncode == 2 and "Unknown command" in result.stderr
    result = cli("test", "--bogus", "x", cwd=tmp_path)
    assert result.returncode == 2 and "Unsupported arguments" in result.stderr


def test_test_passes_writes_private_report_and_summary(dojo: Path):
    result = cli("test", "--out", "report.json", "--summary", "summary.md", "--trials", "2", "--commit", "a" * 40, cwd=dojo)
    assert result.returncode == 0, result.stderr
    assert "Control: passed" in result.stdout
    assert "Completed 10/10 fault trials." in result.stdout
    report = dojo / "report.json"
    assert stat.S_IMODE(report.stat().st_mode) == 0o600
    batch = parse_batch(json.loads(report.read_text()))
    assert batch["baseline"]["execution"]["commitSha"] == "a" * 40
    assert (dojo / "summary.md").read_text().startswith("## TraceDojo: Passed")


def test_test_fails_on_a_duplicate_booking_and_never_overwrites(dojo: Path):
    break_adapter(dojo / "dojo" / "adapter.py")
    result = cli("test", "--out", "report.json", cwd=dojo)
    assert result.returncode == 1, result.stderr
    assert "Booking succeeds, confirmation is lost: failed" in result.stdout
    # Failed checks show their numbers, not just "does not match".
    assert "expected 1, observed 2." in result.stdout
    before = (dojo / "report.json").read_text()
    again = cli("test", "--out", "report.json", cwd=dojo)
    assert again.returncode == 2 and "never overwrites a saved report" in again.stderr
    assert (dojo / "report.json").read_text() == before


def test_invalid_inputs_exit_2_without_leaking_or_leaving_files(dojo: Path):
    assert cli("test", "--trials", "0", cwd=dojo).returncode == 2
    assert cli("test", "--commit", "HEAD", cwd=dojo).returncode == 2
    (dojo / "dojo" / "adapter.py").write_text("def broken(:\n")
    result = cli("test", "--out", "report.json", cwd=dojo)
    assert result.returncode == 2 and "Could not load the adapter" in result.stderr
    assert not (dojo / "report.json").exists()
    (dojo / "dojo" / "workflow.json").write_text('{"schemaVersion": "workflow/1", "secret": "s3cr3t"}')
    result = cli("test", cwd=dojo)
    assert result.returncode == 2 and "s3cr3t" not in result.stderr


def test_compare_gates_regressions_and_incomplete_evidence(dojo: Path):
    assert cli("test", "--out", "base.json", cwd=dojo).returncode == 0
    break_adapter(dojo / "dojo" / "adapter.py")
    assert cli("test", "--out", "head.json", cwd=dojo).returncode == 1
    same = cli("compare", "--base", "base.json", "--candidate", "base.json", "--out", "same.json", cwd=dojo)
    assert same.returncode == 0, same.stderr
    regressed = cli(
        "compare", "--base", "base.json", "--candidate", "head.json", "--out", "cmp.json", "--summary", "cmp.md",
        "--base-sha", "a" * 40, "--head-sha", "b" * 40, cwd=dojo,
    )
    assert regressed.returncode == 1
    result = json.loads((dojo / "cmp.json").read_text())
    assert result["status"] == "regressed" and result["source"] == {"baseSha": "a" * 40, "headSha": "b" * 40}
    assert (dojo / "cmp.md").read_text().startswith("## TraceDojo: Regressions found")
    missing = cli("compare", "--base", "base.json", "--candidate", "nope.json", "--out", "missing.json", cwd=dojo)
    assert missing.returncode == 3


def test_demo_reproduces_the_failure_and_fix(tmp_path: Path):
    result = cli("demo", "--out", "demo", cwd=tmp_path)
    assert result.returncode == 0, result.stderr
    assert "Before: failed" in result.stdout and "After:  passed" in result.stdout
    for name in ("before.json", "after.json"):
        parse_batch(json.loads((tmp_path / "demo" / name).read_text()))
    assert cli("demo", "--out", "demo", cwd=tmp_path).returncode == 2


def test_upload_requires_a_token_and_https(tmp_path: Path):
    (tmp_path / "r.json").write_text("{}")
    result = cli("upload", "r.json", "--url", "https://tracedojo.com", "--project", "x", cwd=tmp_path, env={"TRACEDOJO_UPLOAD_TOKEN": ""})
    assert result.returncode == 2 and "valid project ID" in result.stderr


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")
def test_ctrl_c_cancels_and_saves_partial_evidence(dojo: Path):
    import signal
    import time

    (dojo / "dojo" / "adapter.py").write_text(
        "import asyncio\n"
        "from tracedojo.templates.booking.adapter import tools\n"
        "class Agent:\n"
        "    id = 'slow'\n"
        "    version = '1'\n"
        "    async def run(self, context):\n"
        "        open('started', 'w').close()\n"
        "        await asyncio.sleep(3)\n"
        "        return {'status': 'completed', 'message': 'late'}\n"
        "def create_agent():\n"
        "    return Agent()\n"
    )
    environment = {**os.environ, "PYTHONPATH": str(ROOT / "src")}
    process = subprocess.Popen(
        [sys.executable, "-m", "tracedojo", "test", "--out", "report.json"],
        cwd=dojo, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    deadline = time.time() + 30
    while not (dojo / "started").exists() and time.time() < deadline:
        time.sleep(0.05)
    process.send_signal(signal.SIGINT)
    stdout, stderr = process.communicate(timeout=60)
    assert process.returncode == 3, stderr
    assert "Control: cancelled" in stdout
    batch = parse_batch(json.loads((dojo / "report.json").read_text()))
    assert batch["baseline"]["issue"] == "cancelled" and batch["runs"] == []


def test_init_copies_the_starter_and_it_passes(tmp_path: Path):
    created = cli("init", cwd=tmp_path)
    assert created.returncode == 0, created.stderr
    assert (tmp_path / "dojo" / "workflow.json").is_file()
    assert (tmp_path / "dojo" / "adapter.py").is_file()
    readme = (tmp_path / "dojo" / "README.md").read_text()
    assert "## No model key yet" in readme
    assert "https://tracedojo.com/docs#run-without-a-model-key" in readme
    assert "dojo/README.md" in created.stdout
    result = cli("test", "--out", "report.json", cwd=tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    again = cli("init", cwd=tmp_path)
    assert again.returncode == 2 and "already exists" in again.stderr


def test_inconclusive_trials_say_which_call_never_happened(tmp_path: Path):
    assert cli("init", cwd=tmp_path).returncode == 0
    config = tmp_path / "dojo" / "workflow.json"
    workflow = json.loads(config.read_text())
    workflow["scenarios"][0]["fault"]["occurrence"] = 5
    config.write_text(json.dumps(workflow))
    result = cli("test", "--out", "report.json", cwd=tmp_path)
    assert result.returncode == 3, result.stdout + result.stderr
    assert "The agent never made call 5 to reserve_slot, so this fault was not tested." in result.stdout


def test_a_failed_control_names_its_failing_checks(tmp_path: Path):
    assert cli("init", cwd=tmp_path).returncode == 0
    config = tmp_path / "dojo" / "workflow.json"
    workflow = json.loads(config.read_text())
    next(c for c in workflow["checks"] if c["id"] == "one-booking")["expected"] = 2
    config.write_text(json.dumps(workflow))
    result = cli("test", "--out", "report.json", cwd=tmp_path)
    assert result.returncode == 3, result.stdout + result.stderr
    assert "Control attempt 3: failed\n  Exactly one booking: expected 2, observed 1." in result.stdout


def test_version_prints_the_package_version(tmp_path: Path):
    import tracedojo

    for flag in ("--version", "-v"):
        result = cli(flag, cwd=tmp_path)
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == f"tracedojo {tracedojo.__version__}"


def test_demo_points_to_explain_and_explain_needs_no_account(tmp_path: Path):
    demo = cli("demo", "--out", "demo", cwd=tmp_path)
    assert demo.returncode == 0, demo.stderr
    assert "sign-in required" not in demo.stdout
    assert "tracedojo explain demo/before.json" in demo.stdout
    assert "tracedojo explain demo/after.json" in demo.stdout
    before = cli("explain", "demo/before.json", cwd=tmp_path)
    assert before.returncode == 0, before.stderr
    assert "Failed checks:" in before.stdout and "What changed:" in before.stdout
    assert "The agent received this result." in before.stdout
    after = cli("explain", "demo/after.json", cwd=tmp_path)
    assert after.returncode == 0, after.stderr
    assert "All 2 runs passed: 1 control and 1 fault run." in after.stdout
    assert "What the agent saw:" in after.stdout and "What changed:" in after.stdout
    assert "Failed checks:" not in after.stdout
    assert cli("explain", cwd=tmp_path).returncode == 2
    assert cli("explain", "demo/before.json", "--out", "x", cwd=tmp_path).returncode == 2


def test_failure_line_names_the_extra_item_in_long_lists():
    from tracedojo.cli import _failure_line

    existing = {"id": "order_existing", "customerId": "customer_8", "totalCents": 900}
    order = {"id": "order_1", "customerId": "customer_7", "totalCents": 500}
    assert _failure_line({"label": "Refunds", "detail": "x", "expected": 1, "actual": 2}) == (
        "Refunds: expected 1, observed 2."
    )
    assert _failure_line(
        {"label": "Rows", "detail": "x", "expected": [existing, order], "actual": [existing, order, order]}
    ) == 'Rows: expected 2 items, observed 3. Extra: {"id":"order_1","customerId":"customer_7","totalCents":500}.'
    assert _failure_line({"label": "Rows", "detail": "x", "expected": [existing, order], "actual": [existing]}) == (
        'Rows: expected 2 items, observed 1. Missing: {"id":"order_1","customerId":"customer_7","totalCents":500}.'
    )


def _as_uvx(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> str:
    import tracedojo

    monkeypatch.setenv("UV", "/usr/local/bin/uv")
    monkeypatch.setattr(sys, "prefix", "/home/me/.cache/uv/archive-v0/abc123")
    monkeypatch.chdir(tmp_path)
    return f"uvx tracedojo@{tracedojo.__version__}"


def test_hints_use_the_uvx_command_when_run_through_uvx(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys):
    from tracedojo.cli import main

    uvx = _as_uvx(monkeypatch, tmp_path)
    assert main(["demo", "--out", "demo"]) == 0
    printed = capsys.readouterr().out
    assert f"  {uvx} explain demo/before.json" in printed
    assert main(["init"]) == 0
    assert f"Run it: {uvx} test" in capsys.readouterr().out


def test_uvx_scripted_starter_without_openai_says_with_openai(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys):
    from tracedojo import cli as module

    uvx = _as_uvx(monkeypatch, tmp_path)
    monkeypatch.setattr(module, "_importable", lambda name: False)
    assert module.main(["init", "--template", "scripted-model"]) == 0
    printed = capsys.readouterr().out
    assert "pip install" not in printed
    assert f"Run it: {uvx.replace('uvx ', 'uvx --with openai ')} test" in printed


def test_hints_stay_plain_outside_uvx(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys):
    from tracedojo.cli import main

    monkeypatch.delenv("UV", raising=False)
    monkeypatch.chdir(tmp_path)
    assert main(["init"]) == 0
    assert "Run it: tracedojo test" in capsys.readouterr().out


def test_a_report_with_control_checks_says_python_cannot_read_it(tmp_path: Path):
    # matches_control and extra_calls come from the JavaScript SDK's invariants.
    for name, value in {
        "workflow.json": {"schemaVersion": "workflow/1", "invariants": True},
        "report.json": {"reports": [{"checks": [{"id": "x", "type": "matches_control"}]}]},
        "calls.json": {"checks": [{"id": "y", "type": "extra_calls", "max": 3}]},
    }.items():
        (tmp_path / name).write_text(json.dumps(value), "utf-8")
        result = cli("explain", name, cwd=tmp_path)
        assert result.returncode == 2
        assert result.stderr.strip() == (
            "This file uses invariants (matches_control or extra_calls), which the Python "
            "package does not read yet. Use the JavaScript CLI for it: npx tracedojo."
        ), name


def test_server_commands_point_to_the_javascript_cli(tmp_path: Path):
    for args in (("server", "demo"), ("server", "scan", "--", "node", "server.mjs"), ("server",)):
        result = cli(*args, cwd=tmp_path)
        assert result.returncode == 2
        assert "The server checks run in the JavaScript CLI: npx tracedojo server" in result.stderr
        assert "Unknown command" not in result.stderr
