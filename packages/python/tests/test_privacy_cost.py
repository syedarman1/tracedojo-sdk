# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
import random
import re
import time

import pytest

from tracedojo.privacy import _RESERVED_EMAIL, sanitize_json


# The old email pattern started again from every character of a long unbroken
# run, so 64 KB took seconds and this much would take minutes.
@pytest.mark.parametrize(
    "text",
    ["a" * 100_000, "a@" + "1." * 50_000, "a" * 50_000 + "@" + "1." * 25_000],
    ids=["one long word", "a domain with no ending", "both"],
)
def test_hiding_private_data_stays_fast(text):
    started = time.perf_counter()
    assert sanitize_json(text) == text
    assert time.perf_counter() - started < 1


def test_emails_are_hidden_exactly_as_before():
    pattern = re.compile(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", re.ASCII | re.IGNORECASE)

    def old(value):
        return pattern.sub(
            lambda m: m.group() if _RESERVED_EMAIL.search(m.group()) else "redacted@private.invalid", value
        )

    pieces = ["a", "B.c", "@", "@", ".", ".com", "example", ".test", ".c1", "-", "+", "%", "_", " ", ",", "é", "io"]
    rng = random.Random(7)
    for _ in range(20_000):
        text = "".join(rng.choices(pieces, k=rng.randint(1, 12)))
        assert sanitize_json(text) == old(text), text
