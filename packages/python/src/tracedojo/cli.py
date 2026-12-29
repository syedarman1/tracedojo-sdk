# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""``tracedojo`` command line: init, test, demo, explain, compare, upload.

Flags, console output, never-overwrite behavior, and exit codes follow the
JavaScript CLI so CI scripts work the same in either language.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import re
import signal as os_signal
import sys
import threading
import uuid
from pathlib import Path
from types import ModuleType
from typing import Any, Optional, Sequence

from ._json import bounded_json, dumps, loads
from .compare import compare_workflow_batches, comparison_exit_code, comparison_summary
from .demo import run_demo
from .errors import TracedojoError
from .explain import explain_failures
from .model import (
    SCRIPTED_MODEL_LABEL,
    apply_model_env,
    load_model_script,
    start_scripted_model,
    used_scripted_model,
)
from .privacy import sanitize_batch
from .runner import run_workflow
from .schema import is_commit_sha, parse_workflow, workflow_exit_code
from .signal import Signal
from .summary import workflow_summary
from .upload import upload_message, upload_workflow_reports

HELP = """TraceDojo for Python - test your agent while its tools fail on purpose

  tracedojo demo
  tracedojo explain report.json   what failed, what the agent saw, what changed
  tracedojo init                  copy the booking starter to dojo/ (--out to choose)
  tracedojo init --template scripted-model   an OpenAI-client agent, no key needed
  tracedojo test
  tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py --out dojo-report.json
  tracedojo compare --base main-report.json --candidate pr-report.json --out comparison.json --summary comparison.md
  tracedojo upload dojo-report.json --url https://tracedojo.com --project PROJECT_UUID
  tracedojo model-stub --script model-script.json   a stand-in model, no key needed

Uploads use TRACEDOJO_UPLOAD_TOKEN from your environment; credentials stay local.

test first runs your agent with no fault (the control), then runs every scenario.
  --trials How many times to run each scenario, 1-20 (default 1)
  --out    New JSON file; a saved report is never overwritten
           Default: .tracedojo/reports/<unique-id>.json
  --summary  Optional new Markdown summary file for CI
  --commit   Full lowercase Git SHA to label reports for trends

The adapter is your own Python file (.py) that connects your agent and its simulated
tools to TraceDojo. It defines `tools` and `create_agent`. It runs with your
permissions, so it can use your environment and network. Simulated tools may be async
and must change only the copy of the data they are given. Time limits cannot stop
code that never yields. Model API calls in your adapter may cost money; the example
agent makes none.

Reports use the same format as the JavaScript SDK (@tracedojo/sdk). The dashboard,
`compare`, and the pull request check accept reports from either SDK.

Exit codes: 0 pass, 1 failed checks, 2 invalid input, 3 incomplete
(something did not run or could not be tested, so there is no pass or fail).
demo exits 0 when it shows both the expected failure and the working fix.
"""

_OPTIONS = (
    "config",
    "adapter",
    "out",
    "trials",
    "summary",
    "commit",
    "url",
    "project",
    "base",
    "candidate",
    "base_sha",
    "head_sha",
    "script",
    "port",
    "template",
)

# init --template ids, matching the JavaScript SDK's names. Each maps to a package
# under tracedojo.templates, the files it holds, and a package its agent imports.
_TEMPLATES = {
    "booking": ("booking", ("workflow.json", "adapter.py", "README.md"), None),
    "scripted-model": (
        "scripted_model",
        ("workflow.json", "model-script.json", "adapter.py", "README.md"),
        "openai",
    ),
}



def _importable(name: str) -> bool:
    """Whether `import name` would succeed here, without importing it."""
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False

def _read_json(path: str | Path) -> Any:
    file = Path(path)
    if file.stat().st_size > 5_000_000:
        raise TracedojoError("JSON exceeds the 5 MB limit.")
    value = loads(file.read_text("utf-8"))
    bounded_json(value)
    if _uses_control_checks(value):
        raise TracedojoError(
            "This file uses invariants (matches_control or extra_calls), which the Python "
            "package does not read yet. Use the JavaScript CLI for it: npx tracedojo."
        )
    return value


def _uses_control_checks(value: Any) -> bool:
    """Whether a config or report uses the JavaScript SDK's control comparison checks."""
    if isinstance(value, list):
        return any(_uses_control_checks(item) for item in value)
    if not isinstance(value, dict):
        return False
    if value.get("invariants") is True or value.get("type") in ("matches_control", "extra_calls"):
        return True
    return any(_uses_control_checks(item) for item in value.values())


def _reserve(path: Path) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)


def _write(fd: int, text: str) -> None:
    data = text.encode("utf-8")
    while data:
        written = os.write(fd, data)
        data = data[written:]


def load_adapter(path: str | Path) -> ModuleType:
    """Import a trusted local adapter module that defines ``tools`` and ``create_agent``."""
    file = Path(path).resolve()
    name = f"tracedojo_adapter_{uuid.uuid4().hex}"
    spec = importlib.util.spec_from_file_location(name, file)
    if spec is None or spec.loader is None:
        raise TracedojoError("Could not load the adapter. Check its syntax and installed dependencies.")
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(file.parent))
    try:
        sys.modules[name] = module
        # Compile from source every time. The bytecode cache is keyed on whole-second
        # mtime and size, so an adapter edited right after a run could load stale code.
        code = compile(file.read_bytes(), str(file), "exec", dont_inherit=True)
        exec(code, module.__dict__)
    except ModuleNotFoundError as error:
        sys.modules.pop(name, None)
        package = (error.name or "").split(".")[0]
        if not package or (file.parent / package).exists() or (file.parent / f"{package}.py").exists():
            raise TracedojoError(
                "Could not load the adapter. Check its syntax and installed dependencies."
            ) from None
        raise TracedojoError(
            f"Could not load the adapter: it imports {package}, which is not installed. "
            + (
                f"Run it with: {_command(package.replace('_', '-'))} test"
                if _uvx()
                else f"Install it, for example: pip install {package.replace('_', '-')}"
            )
        ) from None
    except Exception:
        sys.modules.pop(name, None)
        raise TracedojoError(
            "Could not load the adapter. Check its syntax and installed dependencies."
        ) from None
    finally:
        try:
            sys.path.remove(str(file.parent))
        except ValueError:
            pass
    return module


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="tracedojo", add_help=False, allow_abbrev=False)
    parser.add_argument("positionals", nargs="*")
    parser.add_argument("-h", "--help", action="store_true")
    parser.add_argument("-v", "--version", action="store_true")
    for option in _OPTIONS:
        parser.add_argument("--" + option.replace("_", "-"), dest=option)
    return parser


def _given(values: argparse.Namespace) -> set[str]:
    return {key for key in _OPTIONS if getattr(values, key) is not None}


def _install_cancel(signal: Signal) -> None:
    loop = asyncio.get_running_loop()
    for sig in (os_signal.SIGINT, os_signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, signal.abort)
        except (NotImplementedError, RuntimeError):  # Windows event loops
            pass


def _remove_cancel() -> None:
    loop = asyncio.get_running_loop()
    for sig in (os_signal.SIGINT, os_signal.SIGTERM):
        try:
            loop.remove_signal_handler(sig)
        except (NotImplementedError, RuntimeError):
            pass


async def _test(values: argparse.Namespace) -> int:
    if values.commit is not None and not is_commit_sha(values.commit):
        raise TracedojoError("--commit must be a full lowercase Git SHA.")
    config = values.config or "dojo/workflow.json"
    adapter_path = values.adapter or "dojo/adapter.py"
    workflow = parse_workflow(_read_json(config))
    try:
        trials = int(values.trials) if values.trials is not None else 1
    except ValueError:
        trials = 0
    if not 1 <= trials <= 20:
        raise TracedojoError("--trials must be from 1 to 20.")
    if not adapter_path.endswith(".py") or not Path(adapter_path).is_file():
        raise TracedojoError("--adapter must be a local .py file.")
    destination = Path(values.out or f".tracedojo/reports/{uuid.uuid4()}.json").resolve()
    # Reserve every destination before invoking customer code or a paid model.
    output = _reserve(destination)
    summary_path = Path(values.summary).resolve() if values.summary else None
    summary_fd: Optional[int] = None
    saved = False
    cancel = Signal()
    _install_cancel(cancel)
    model = None
    restore_env = None
    try:
        if summary_path:
            summary_fd = _reserve(summary_path)
        if "model" in workflow:
            script_path = Path(config).resolve().parent / workflow["model"]["script"]
            try:
                model = start_scripted_model(load_model_script(str(script_path)))
            except ValueError as error:
                raise TracedojoError(str(error)) from None
            # Before the adapter loads: model clients often read their base URL when built.
            restore_env = apply_model_env(model)
        adapter = load_adapter(adapter_path)
        batch = sanitize_batch(
            await run_workflow(
                workflow, adapter, trials=trials, signal=cancel, commit_sha=values.commit, model=model
            )
        )
        _write(output, dumps(batch, 2) + "\n")
        saved = True
        if summary_fd is not None:
            _write(summary_fd, workflow_summary(batch))
        if used_scripted_model(batch):
            print(SCRIPTED_MODEL_LABEL)
        failed_controls = batch.get("failedControls", [])
        for i, run in enumerate(failed_controls, 1):
            print(f"Control attempt {i}: {run['status']}")
            _print_issue(run)
            for check in run["assertions"]:
                if not check["passed"]:
                    print(f"  {_failure_line(check)}")
        print(
            f"Control attempt {len(failed_controls) + 1}: {batch['baseline']['status']}"
            if failed_controls
            else f"Control: {batch['baseline']['status']}"
        )
        _print_issue(batch["baseline"])
        for check in batch["baseline"].get("assertions", []):
            if not check["passed"]:
                print(f"  {_failure_line(check)}")
        for run in batch["runs"]:
            print(f"{run['scenario']['title']}: {run['status']}")
            untested = _unreached_line(run)
            if untested:
                print(f"  {untested}")
            _print_issue(run)
            for check in run["assertions"]:
                if not check["passed"]:
                    print(f"  {_failure_line(check)}")
        if batch.get("skippedReason"):
            print(batch["skippedReason"])
        print(f"Completed {len(batch['runs'])}/{batch['planned']} fault trials. Report: {destination}")
        return workflow_exit_code(batch)
    finally:
        _remove_cancel()
        if restore_env:
            restore_env()
        if model:
            model.close()
        os.close(output)
        if summary_fd is not None:
            os.close(summary_fd)
        if not saved:
            destination.unlink(missing_ok=True)
            if summary_fd is not None and summary_path:
                summary_path.unlink(missing_ok=True)


def _compare(values: argparse.Namespace) -> int:
    if values.base_sha or values.head_sha:
        if not is_commit_sha(values.base_sha or "") or not is_commit_sha(values.head_sha or ""):
            raise TracedojoError("Provide both --base-sha and --head-sha as full commit hashes.")

    def read_optional(path: str) -> Any:
        try:
            return _read_json(path)
        except FileNotFoundError:
            return None

    result = compare_workflow_batches(read_optional(values.base), read_optional(values.candidate))
    destination = Path(values.out or f".tracedojo/comparisons/{uuid.uuid4()}.json").resolve()
    output = _reserve(destination)
    summary_path = Path(values.summary).resolve() if values.summary else None
    summary_fd: Optional[int] = None
    saved = False
    try:
        if summary_path:
            summary_fd = _reserve(summary_path)
        document = dict(result)
        if values.base_sha:
            document["source"] = {"baseSha": values.base_sha, "headSha": values.head_sha}
        _write(output, dumps(document, 2) + "\n")
        if summary_fd is not None:
            _write(summary_fd, comparison_summary(result))
        saved = True
        print(result["reason"])
        return comparison_exit_code(result)
    finally:
        os.close(output)
        if summary_fd is not None:
            os.close(summary_fd)
        if not saved:
            destination.unlink(missing_ok=True)
            if summary_fd is not None and summary_path:
                summary_path.unlink(missing_ok=True)


async def _demo(values: argparse.Namespace) -> int:
    directory = Path(values.out or f".tracedojo/demo-{uuid.uuid4()}").resolve()
    directory.parent.mkdir(parents=True, exist_ok=True)
    before, after = await run_demo(directory)
    print("A booking succeeded. Its confirmation timed out. The agent retried.")
    print(
        f"Before: {before['runs'][0]['status']}. {before['runs'][0]['metrics']['mutations']} "
        "bookings saved, so the customer was booked twice."
    )
    print(
        f"After:  {after['runs'][0]['status']}. {after['runs'][0]['metrics']['mutations']} "
        "booking saved. The retry found the first booking and reused it."
    )
    print("Both versions pass when nothing goes wrong. Scripted example; no model calls.")

    def shown(name: str) -> str:
        try:
            return os.path.relpath(directory / name)
        except ValueError:  # Windows: another drive has no relative path.
            return str(directory / name)

    print(
        "See what the agent saw and what changed (no account needed):\n"
        f"  {_command()} explain {shown('before.json')}\n"
        f"  {_command()} explain {shown('after.json')}\n"
        "To browse the reports in a dashboard, see https://tracedojo.com/docs#inspect-and-save-reports"
    )
    return 0


def _explain(path: str) -> int:
    text = explain_failures(_read_json(path))
    # Like console.log, show a clipped half of a surrogate pair as U+FFFD.
    print(_LONE_SURROGATE.sub("\ufffd", text))
    return 0


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


_LIMIT = 80


def _short(value: object) -> str:
    text = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    return text if len(text) <= _LIMIT else text[: _LIMIT - 3] + "..."


def _unmatched(source: list, against: list) -> list:
    """Items of `source` with no match in `against`, counting duplicates."""
    pool = list(against)
    left = []
    for item in source:
        if item in pool:
            pool.remove(item)
        else:
            left.append(item)
    return left


def _listed(name: str, items: list) -> str:
    if not items:
        return ""
    more = f" and {len(items) - 1} more" if len(items) > 1 else ""
    return f" {name}: {_short(items[0])}{more}."


def _failure_line(check: dict) -> str:
    """A failed check with its numbers, e.g. "Refunds: expected 1, observed 2."."""
    if "expected" not in check or "actual" not in check:
        return f"{check['label']}: {check['detail']}"
    expected, actual = check["expected"], check["actual"]
    full = json.dumps(expected, separators=(",", ":")) + json.dumps(actual, separators=(",", ":"))
    # Long lists cut off at the same point look identical, so say what differs.
    if isinstance(expected, list) and isinstance(actual, list) and len(full) > _LIMIT:
        extra = _unmatched(actual, expected)
        missing = _unmatched(expected, actual)
        if extra or missing:
            return (
                f"{check['label']}: expected {len(expected)} items, observed {len(actual)}."
                f"{_listed('Extra', extra)}{_listed('Missing', missing)}"
            )
    return f"{check['label']}: expected {_short(expected)}, observed {_short(actual)}."


def _print_issue(run: dict) -> None:
    """Why a run stopped early or tested nothing, as its last error or limit event says."""
    if not run.get("issue"):
        return
    events = [e for e in run.get("events", []) if e["kind"] in ("error", "limit")]
    detail = events[-1]["detail"] if events else f"Run stopped: {run['issue']}."
    print(f"  {detail}")


def _unreached_line(run: dict) -> str:
    """Why an inconclusive trial tested nothing: the fault's tool was never called."""
    if run["status"] != "inconclusive" or run.get("issue") or run["fault"]["triggered"]:
        return ""
    fault = run["scenario"]["fault"]
    tool = fault.get("tool")
    if not tool:
        return "The fault never fired, so this scenario was not tested."
    occurrence = fault.get("occurrence", 1)
    reached = f"never made call {occurrence} to {tool}" if occurrence > 1 else f"never called {tool}"
    return (
        f"The agent {reached}, so this fault was not tested. "
        "Remove the scenario or point it at a call your agent makes."
    )


def _uvx() -> bool:
    """True when uvx launched this CLI from its cache, so a bare `tracedojo` is not installed."""
    return bool(os.environ.get("UV")) and "archive-v0" in Path(sys.prefix).parts


def _command(with_package: Optional[str] = None) -> str:
    """The command a user should type to run tracedojo again, the way they ran it now."""
    if not _uvx():
        return "tracedojo"
    from . import __version__

    extra = f"--with {with_package} " if with_package else ""
    return f"uvx {extra}tracedojo@{__version__}"


def _init(values: argparse.Namespace) -> int:
    """Copy a bundled starter (by default the booking one) to a new folder."""
    from importlib import resources

    name = values.template or "booking"
    if name not in _TEMPLATES:
        raise TracedojoError(f"Unknown template. Choose: {', '.join(_TEMPLATES)}.")
    package, files, needs = _TEMPLATES[name]
    target = Path(values.out or "dojo")
    if target.exists():
        raise TracedojoError(f"{target} already exists. Choose a new folder with --out.")
    source = resources.files(f"tracedojo.templates.{package}")
    target.mkdir(parents=True)
    for file in files:
        (target / file).write_text(source.joinpath(file).read_text(encoding="utf-8"), encoding="utf-8")
    print(f"Created {target}/workflow.json and {target}/adapter.py from the {name} starter.")
    missing = bool(needs) and not _importable(needs)
    command = _command(needs if missing and _uvx() else None)
    if needs:
        install = f" Install it with: pip install {needs}" if missing and not _uvx() else ""
        print(f"Its agent uses the official {needs} client.{install}")
        print(f"No key needed: {command} test runs it against a scripted stand-in model.")
    flags = "" if values.out is None else f" --config {target}/workflow.json --adapter {target}/adapter.py"
    print(f"Run it: {command} test{flags}")
    print(f"Then replace the simulated tools and agent in {target}/adapter.py with your own.")
    if not needs:
        print(f"No model key yet? See {target}/README.md.")
    return 0


def _model_stub(values: argparse.Namespace) -> int:
    port = values.port or "0"
    if not port.isdigit() or int(port) > 65535:
        raise TracedojoError("--port must be a whole number from 0 to 65535.")
    try:
        model = start_scripted_model(load_model_script(values.script), port=int(port))
    except ValueError as error:
        raise TracedojoError(str(error)) from None
    print(f"OPENAI_BASE_URL={model.url}/v1\nANTHROPIC_BASE_URL={model.url}", flush=True)
    print(
        "Scripted model running. It tests your agent's code, not a real model's judgment. "
        "Press Ctrl-C to stop.",
        file=sys.stderr,
    )
    stop = threading.Event()
    for sig in (os_signal.SIGINT, os_signal.SIGTERM):
        os_signal.signal(sig, lambda *_: stop.set())
    while not stop.wait(0.5):
        pass
    model.close()
    return 0


def _run(argv: Sequence[str]) -> int:
    parser = _parser()
    try:
        values = parser.parse_args(list(argv))
    except SystemExit:
        raise TracedojoError("Unsupported arguments. See --help.") from None
    positionals = values.positionals
    command = positionals[0] if positionals else None
    if values.version and not command:
        from . import __version__

        print(f"tracedojo {__version__}")
        return 0
    if not command or values.help:
        print(HELP)
        return 0
    given = _given(values)
    if values.version:
        raise TracedojoError("Unsupported arguments. See --help.")
    if command == "explain":
        if given or len(positionals) != 2:
            raise TracedojoError("Usage: tracedojo explain report.json")
        return _explain(positionals[1])
    if command == "upload":
        if len(positionals) != 2 or given - {"url", "project"}:
            raise TracedojoError("upload takes one report file and --url/--project.")
        receipt = upload_workflow_reports(
            _read_json(positionals[1]),
            url=values.url or os.environ.get("TRACEDOJO_URL", ""),
            project=values.project or os.environ.get("TRACEDOJO_PROJECT_ID", ""),
            token=os.environ.get("TRACEDOJO_UPLOAD_TOKEN", ""),
        )
        print(upload_message(receipt))
        return 0
    if command == "compare":
        allowed = {"base", "candidate", "out", "summary", "base_sha", "head_sha"}
        if len(positionals) != 1 or not values.base or not values.candidate or given - allowed:
            raise TracedojoError("compare requires --base and --candidate report files.")
        return _compare(values)
    if command == "model-stub":
        if len(positionals) != 1 or not values.script or given - {"script", "port"}:
            raise TracedojoError("Use: tracedojo model-stub --script model-script.json [--port N]")
        return _model_stub(values)
    if command == "init":
        if given - {"out", "template"} or len(positionals) != 1:
            raise TracedojoError("init takes only --out and --template. See --help.")
        return _init(values)
    allowed_by_command = {
        "test": {"config", "adapter", "out", "trials", "summary", "commit"},
        "demo": {"out"},
    }
    if command == "server":
        raise TracedojoError(
            "The server checks run in the JavaScript CLI: npx tracedojo server <init|scan|retry|demo>. "
            "They test any MCP server, whatever language it is written in."
        )
    if command not in allowed_by_command:
        raise TracedojoError("Unknown command. See --help.")
    if given - allowed_by_command[command] or len(positionals) != 1:
        raise TracedojoError("Unsupported arguments. See --help.")
    runner = _test if command == "test" else _demo
    return asyncio.run(runner(values))


def main(argv: Optional[Sequence[str]] = None) -> int:
    try:
        code = _run(sys.argv[1:] if argv is None else argv)
    except TracedojoError as error:
        print(str(error), file=sys.stderr)
        code = 2
    except FileExistsError as error:
        name = os.path.relpath(error.filename) if error.filename else "The output file"
        print(
            f"{name} already exists, and TraceDojo never overwrites a saved report. "
            "Pass a new --out path, or delete the old file and run again.",
            file=sys.stderr,
        )
        code = 2
    except FileNotFoundError as error:
        print(f"File not found: {error.filename}", file=sys.stderr)
        code = 2
    except Exception:
        # Schema errors can contain customer inputs; never print them.
        print(
            "Invalid input or output. Check the file paths, JSON, and workflow contract.",
            file=sys.stderr,
        )
        code = 2
    return code


def entrypoint() -> None:
    sys.exit(main())


if __name__ == "__main__":
    entrypoint()

