# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""The scripted-model starter: a real OpenAI-client agent that runs with no key."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# The documented one-line break and its fix, as the starter's README shows them.
FIXED = 'operation_key = f"book-{args[\'customerId\']}-{args[\'slot\']}"'
BROKEN = "operation_key = str(uuid.uuid4())"
MODEL_ENV = ("OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL")


def cli(*args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    env = {key: value for key, value in os.environ.items() if key not in MODEL_ENV}
    env["PYTHONPATH"] = str(ROOT / "src")
    return subprocess.run(
        [sys.executable, "-m", "tracedojo", *args], cwd=cwd, capture_output=True, text=True, env=env, timeout=120
    )


def test_scripted_model_starter_passes_with_no_key_and_its_documented_break_fails(tmp_path: Path):
    created = cli("init", "--template", "scripted-model", "--out", "dojo", cwd=tmp_path)
    assert created.returncode == 0, created.stderr
    assert "uses the official openai client" in created.stdout
    assert "pip install openai" not in created.stdout

    dojo = tmp_path / "dojo"
    assert json.loads((dojo / "workflow.json").read_text())["model"] == {"script": "model-script.json"}
    assert (dojo / "model-script.json").is_file()
    adapter = (dojo / "adapter.py").read_text()
    assert "from openai import AsyncOpenAI" in adapter
    assert "AsyncOpenAI()" in adapter
    assert "context.call(" in adapter
    assert FIXED in adapter
    readme = (dojo / "README.md").read_text()
    assert "pip install openai" in readme
    assert FIXED in readme and BROKEN in readme

    args = ("test", "--config", "dojo/workflow.json", "--adapter", "dojo/adapter.py")
    passed = cli(*args, "--out", "pass.json", cwd=tmp_path)
    assert passed.returncode == 0, passed.stdout + passed.stderr
    assert "scripted stand-in" in passed.stdout

    (dojo / "adapter.py").write_text(adapter.replace(FIXED, BROKEN))
    failed = cli(*args, "--out", "fail.json", cwd=tmp_path)
    assert failed.returncode == 1, failed.stdout + failed.stderr
    assert "Exactly one booking: expected 1, observed 2." in failed.stdout

    (dojo / "adapter.py").write_text(adapter)
    restored = cli(*args, "--out", "restored.json", cwd=tmp_path)
    assert restored.returncode == 0, restored.stdout + restored.stderr


def test_init_rejects_an_unknown_template(tmp_path: Path):
    result = cli("init", "--template", "nope", cwd=tmp_path)
    assert result.returncode == 2
    assert "booking, scripted-model" in result.stderr
    assert not (tmp_path / "dojo").exists()


def test_a_missing_openai_package_says_to_pip_install_it(tmp_path: Path):
    # Hide openai even where it is installed: a None entry makes `import openai`
    # raise ModuleNotFoundError, just as a missing package does.
    shadow = tmp_path / "shadow"
    shadow.mkdir()
    (shadow / "sitecustomize.py").write_text("import sys\nsys.modules['openai'] = None\n")
    env = {key: value for key, value in os.environ.items() if key not in MODEL_ENV}
    env["PYTHONPATH"] = os.pathsep.join([str(shadow), str(ROOT / "src")])
    created = subprocess.run(
        [sys.executable, "-m", "tracedojo", "init", "--template", "scripted-model", "--out", "dojo"],
        cwd=tmp_path, capture_output=True, text=True, env=env, timeout=120,
    )
    assert created.returncode == 0, created.stderr
    assert "Install it with: pip install openai" in created.stdout
    result = subprocess.run(
        [sys.executable, "-m", "tracedojo", "test", "--config", "dojo/workflow.json", "--adapter", "dojo/adapter.py"],
        cwd=tmp_path, capture_output=True, text=True, env=env, timeout=120,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "imports openai, which is not installed" in result.stderr
    assert "pip install openai" in result.stderr
