# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
import time

import pytest

from tracedojo import schema


def test_a_malformed_pointer_is_refused_at_once_not_after_a_long_hang():
    hostile = "/" * 24 + "~"
    started = time.perf_counter()
    with pytest.raises(schema.SchemaError):
        schema._pointer(hostile)
    assert time.perf_counter() - started < 0.1


def test_the_pointer_pattern_accepts_and_refuses_what_it_did_before():
    for ok in ["", "/a/b", "/a~0b/~1", "/charges/0/id", "//", "/a\nb"]:
        assert schema._pointer(ok) == ok
    for bad in ["a", "/a~2", "/~", "a/b"]:
        with pytest.raises(schema.SchemaError):
            schema._pointer(bad)
