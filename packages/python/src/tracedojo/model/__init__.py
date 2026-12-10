# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""A scripted stand-in model, so agent suites run without a model key."""

from .protocols import error_response, protocol_for_path, read_request, write_response
from .script import classify_result, decide_turn, parse_model_script, script_sha256
from .server import (
    MODEL_UNUSED,
    SCRIPTED_MODEL_LABEL,
    ScriptedModel,
    apply_model_env,
    load_model_script,
    start_scripted_model,
    used_scripted_model,
)

__all__ = [
    "MODEL_UNUSED",
    "SCRIPTED_MODEL_LABEL",
    "ScriptedModel",
    "apply_model_env",
    "classify_result",
    "decide_turn",
    "error_response",
    "load_model_script",
    "parse_model_script",
    "protocol_for_path",
    "read_request",
    "script_sha256",
    "start_scripted_model",
    "used_scripted_model",
    "write_response",
]
