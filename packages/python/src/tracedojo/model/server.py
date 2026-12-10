# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""A scripted stand-in model served on 127.0.0.1 for the OpenAI and Anthropic chat APIs."""

from __future__ import annotations

import os
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .._json import loads
from .protocols import error_response, protocol_for_path, read_request, write_response
from .script import decide_turn, parse_model_script, script_sha256

MODEL_UNUSED = (
    "The agent never called the scripted model. "
    "Point its model client at OPENAI_BASE_URL or ANTHROPIC_BASE_URL."
)
SCRIPTED_MODEL_LABEL = (
    "Model: scripted stand-in. This tests your agent's code, not a real model's judgment."
)
PLACEHOLDER_KEY = "tracedojo-scripted-model"
_MAX_BODY = 8 * 1024 * 1024


def used_scripted_model(batch: dict[str, Any]) -> bool:
    """True when any report in the batch ran against the scripted stand-in."""
    reports = [batch["baseline"], *batch.get("runs", []), *batch.get("failedControls", [])]
    return any("model" in (report.get("execution") or {}) for report in reports)


def load_model_script(path: str) -> dict[str, Any]:
    """Read and validate a model-script/1 file. Errors name the file."""
    file = Path(path)
    try:
        raw = file.read_text("utf-8")
    except OSError:
        raise ValueError(f"Could not read the model script {path}.") from None
    try:
        data = loads(raw)
    except ValueError:
        raise ValueError(f"{file.name} is not a valid model script: invalid JSON") from None
    try:
        return parse_model_script(data)
    except ValueError as error:
        raise ValueError(f"{file.name} is not a valid model script: {error}") from None


class ScriptedModel:
    def __init__(self, server: ThreadingHTTPServer, sha256: str, counter: list[int]) -> None:
        self._server = server
        self._counter = counter
        host, port = server.server_address[:2]
        self.url = f"http://{host}:{port}"
        self.sha256 = sha256

    def requests(self) -> int:
        """Well-formed chat requests answered so far."""
        return self._counter[0]

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def start_scripted_model(script: dict[str, Any], port: int = 0, host: str = "127.0.0.1") -> ScriptedModel:
    counter = [0]
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args: Any) -> None:  # quiet
            pass

        def _send(self, out: dict[str, Any]) -> None:
            body = out["body"].encode("utf-8")
            self.send_response(out["status"])
            for key, value in out["headers"].items():
                self.send_header(key, value)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _handle(self) -> None:
            protocol = protocol_for_path(self.command, self.path)
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if 0 < length <= _MAX_BODY else b""
            if not protocol:
                return self._send(error_response(None, 404, "The scripted model serves chat completions, responses and messages only."))
            try:
                if length > _MAX_BODY:
                    raise ValueError
                body = loads(raw.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                return self._send(error_response(protocol, 400, "The request body is not valid JSON."))
            read = read_request(protocol, body)
            turn = decide_turn(script, read["offered_tools"], read["history"])
            with lock:
                counter[0] += 1
                number = counter[0]
            self._send(write_response(protocol, turn, model=read["model"], stream=read["stream"], id=f"tracedojo_{number}"))

        do_POST = do_GET = do_PUT = do_DELETE = do_PATCH = _handle

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return ScriptedModel(server, script_sha256(script), counter)


def apply_model_env(model: ScriptedModel) -> Callable[[], None]:
    """Point model SDKs at the stand-in; placeholder keys only where unset. Returns a restore function."""
    values = {
        "OPENAI_BASE_URL": f"{model.url}/v1",
        # LangChain's ChatOpenAI reads OPENAI_API_BASE before OPENAI_BASE_URL.
        "OPENAI_API_BASE": f"{model.url}/v1",
        "ANTHROPIC_BASE_URL": model.url,
        "OPENAI_API_KEY": os.environ.get("OPENAI_API_KEY", PLACEHOLDER_KEY),
        "ANTHROPIC_API_KEY": os.environ.get("ANTHROPIC_API_KEY", PLACEHOLDER_KEY),
    }
    previous: dict[str, str | None] = {key: os.environ.get(key) for key in values}
    os.environ.update(values)

    def restore() -> None:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    return restore
