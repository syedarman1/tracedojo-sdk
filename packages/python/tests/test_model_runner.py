# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from tracedojo import run_workflow_sync
from tracedojo.compare import (
    compare_workflow_batches,
    comparison_exit_code,
    comparison_summary,
)
from tracedojo.model import (
    MODEL_UNUSED,
    SCRIPTED_MODEL_LABEL,
    apply_model_env,
    load_model_script,
    start_scripted_model,
)
from tracedojo.summary import workflow_summary

HERE = Path(__file__).parent / "scripted"
NOTE = "Baseline and candidate used different models; differences may come from the model, not the agent."
# Recorded from the JS SDK for tests/fixtures/scripted-model/workflow.json.
FINGERPRINT = "b87e9b5888e4a72742aef7e7b503e6a46de84b3882e7ebabdece0e21d268f37e"
SCRIPT = load_model_script(str(HERE / "model-script.json"))
WORKFLOW = json.loads((HERE / "workflow.json").read_text("utf-8"))
SCRIPTED = {**WORKFLOW, "model": {"script": "model-script.json"}}


def _adapter():
    spec = importlib.util.spec_from_file_location("scripted_adapter", HERE / "adapter.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ADAPTER = _adapter()


def scripted(reply=None, mode="http"):
    model = start_scripted_model({**SCRIPT, "reply": reply or SCRIPT["reply"]})
    ADAPTER.MODE["value"] = mode
    try:
        return run_workflow_sync(SCRIPTED, ADAPTER, model=model), model.sha256
    finally:
        ADAPTER.MODE["value"] = "http"
        model.close()


def live():
    batch, _ = scripted()
    for report in [batch["baseline"], *batch["runs"]]:
        del report["execution"]["model"]
    return batch


def test_fingerprint_matches_js_and_ignores_model():
    batch, _ = scripted()
    assert batch["baseline"]["suiteFingerprint"] == FINGERPRINT


def test_workflow_with_model_needs_a_started_model():
    with pytest.raises(Exception, match="start_scripted_model"):
        run_workflow_sync(SCRIPTED, ADAPTER)


def test_labels_every_report_and_sets_model_url():
    batch, sha = scripted()
    assert batch["baseline"]["status"] == "passed"
    assert batch["runs"][0]["completion"]["message"] == "Booked booking_1."
    for report in [batch["baseline"], *batch["runs"]]:
        assert report["execution"]["model"] == {"source": "scripted", "scriptSha256": sha}
    assert list(batch["baseline"]["execution"])[:2] == ["id", "model"]


def test_no_model_no_label():
    ADAPTER.MODE["value"] = "skip"
    try:
        batch = run_workflow_sync(WORKFLOW, ADAPTER)
    finally:
        ADAPTER.MODE["value"] = "http"
    assert "model" not in batch["baseline"]["execution"]


def test_completed_trial_without_model_calls_is_model_unused():
    batch, _ = scripted(mode="skip")
    assert batch["baseline"]["status"] == "inconclusive"
    assert batch["baseline"]["issue"] == "model_unused"
    assert any(event["detail"] == MODEL_UNUSED for event in batch["baseline"]["events"])


def test_apply_model_env_overrides_and_restores(monkeypatch):
    monkeypatch.setenv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setenv("OPENAI_API_BASE", "https://gateway.example/v1")
    monkeypatch.delenv("ANTHROPIC_BASE_URL", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "mine")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    class Fake:
        url = "http://127.0.0.1:5555"

    restore = apply_model_env(Fake())
    assert os.environ["OPENAI_BASE_URL"] == "http://127.0.0.1:5555/v1"
    assert os.environ["OPENAI_API_BASE"] == "http://127.0.0.1:5555/v1"
    assert os.environ["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:5555"
    assert os.environ["OPENAI_API_KEY"] == "mine"
    assert os.environ["ANTHROPIC_API_KEY"] == "tracedojo-scripted-model"
    restore()
    assert os.environ["OPENAI_BASE_URL"] == "http://127.0.0.1:9/v1"
    assert os.environ["OPENAI_API_BASE"] == "https://gateway.example/v1"
    assert "ANTHROPIC_BASE_URL" not in os.environ
    assert "ANTHROPIC_API_KEY" not in os.environ


def _cli(tmp_path, config, mode):
    for name in ("adapter.py", "model-script.json"):
        shutil.copy(HERE / name, tmp_path / name)
    (tmp_path / "workflow.json").write_text(json.dumps(config))
    env = {**os.environ, "OPENAI_BASE_URL": "http://127.0.0.1:9/v1", "SCRIPTED_AGENT_MODE": mode,
           "PYTHONPATH": str(Path(__file__).parents[1] / "src")}
    env.pop("OPENAI_API_KEY", None)
    return subprocess.run(
        [sys.executable, "-m", "tracedojo", "test", "--config", "workflow.json", "--adapter", "adapter.py", "--out", "r.json"],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=120, check=False,
    )


def test_cli_overrides_base_url_for_a_langchain_agent(tmp_path):
    pytest.importorskip("langchain_openai")
    run = _cli(tmp_path, SCRIPTED, "langchain")
    assert run.returncode == 0, run.stdout + run.stderr
    assert run.stdout.count(SCRIPTED_MODEL_LABEL) == 1
    batch = json.loads((tmp_path / "r.json").read_text())
    output = batch["runs"][0]["completion"]["output"]
    assert output["base"].startswith("http://127.0.0.1:") and output["base"] != "http://127.0.0.1:9/v1"
    assert output["key"] == "tracedojo-scripted-model"
    assert batch["runs"][0]["execution"]["model"]["source"] == "scripted"


def test_cli_says_why_a_trial_that_skipped_the_model_is_inconclusive(tmp_path):
    from tracedojo.model import MODEL_UNUSED

    run = _cli(tmp_path, SCRIPTED, "skip")
    assert run.returncode == 3, run.stdout + run.stderr
    assert f"Control attempt 1: inconclusive\n  {MODEL_UNUSED}" in run.stdout
    assert run.stdout.count(MODEL_UNUSED) == 3


def test_cli_missing_script_exits_2_naming_it(tmp_path):
    run = _cli(tmp_path, {**WORKFLOW, "model": {"script": "missing-script.json"}}, "http")
    assert run.returncode == 2
    assert "missing-script.json" in run.stderr


def test_summary_label_for_scripted_batches_only():
    assert workflow_summary(scripted()[0]).count(SCRIPTED_MODEL_LABEL) == 1
    assert SCRIPTED_MODEL_LABEL not in workflow_summary(live())


def test_compare_note_and_unchanged_verdict():
    a, b, c = scripted()[0], scripted()[0], live()
    other = scripted({**SCRIPT["reply"], "completed": "Booked ${steps.book.result.data.id} again."})[0]
    assert NOTE in compare_workflow_batches(a, c)["reason"]
    assert NOTE in compare_workflow_batches(c, a)["reason"]
    assert NOTE in compare_workflow_batches(a, other)["reason"]
    assert NOTE in comparison_summary(compare_workflow_batches(a, c))
    assert NOTE not in compare_workflow_batches(a, b)["reason"]
    assert NOTE not in compare_workflow_batches(c, live())["reason"]
    mixed, same = compare_workflow_batches(a, c), compare_workflow_batches(live(), live())
    assert mixed["status"] == same["status"]
    assert comparison_exit_code(mixed) == comparison_exit_code(same)


def test_same_tool_in_two_steps_completes():
    from tracedojo.model import decide_turn, parse_model_script

    script = parse_model_script({
        "schemaVersion": "model-script/1",
        "steps": [{"id": "a", "tool": "add", "args": {"n": 1}}, {"id": "b", "tool": "add", "args": {"n": 2}}],
        "reply": {"completed": "Added ${steps.a.result} and ${steps.b.result}.", "blocked": "B ${error}"},
    })
    assert decide_turn(script, ["add"], [{"name": "add", "args": {}, "result": {"text": '"x"'}}]) == {
        "kind": "tool", "name": "add", "args": {"n": 2}}
    history = [
        {"name": "add", "args": {}, "result": {"text": "TIMEOUT: slow"}},
        {"name": "add", "args": {}, "result": {"text": '"x"'}},
        {"name": "add", "args": {}, "result": {"text": '"y"'}},
    ]
    assert decide_turn(script, ["add"], history) == {"kind": "text", "text": "Added x and y."}


def test_upload_of_scripted_report_rejected_says_upgrade():
    from tracedojo.errors import TracedojoError
    from tracedojo.upload import upload_workflow_reports

    batch, _ = scripted()

    def reject(url, headers, body, timeout):
        return 400, b""

    with pytest.raises(TracedojoError, match="does not support scripted-model reports yet"):
        upload_workflow_reports(
            batch, url="https://tracedojo.com", project="11111111-1111-4111-8111-111111111111",
            token="td_upload_" + "a" * 64, send=reject,
        )
