# Copyright (c) 2026 CAE Tech Limited
# SPDX-License-Identifier: MIT
"""
Makes the bzip2 test vectors with Python's bz2 module (libbzip2).

    python test/data/bzip2/make.py

Writes NAME.bz2 for each case and cases.json with each original's length and
SHA-256. The output is the same every time.
"""
import bz2
import hashlib
import json
import os
import random

HERE = os.path.dirname(os.path.abspath(__file__))
rng = random.Random(20261219)


def words(n):
    vocab = [b"time", b"axis1", b"phi", b"w", b"tau", b"der", b"flange_a", b"0.001", b"-12.5"]
    return b" ".join(rng.choice(vocab) for _ in range(n))[:n]


CASES = [
    # name, data, level
    ("empty", b"", 9),
    ("one-byte", b"a", 9),
    ("hello", b"hello, world\n", 9),
    ("run-4", b"aaaa", 9),
    ("run-5", b"aaaaa", 9),
    ("run-259", b"a" * 259, 9),
    ("run-260", b"a" * 260, 9),
    ("runs-mixed", b"".join(bytes([i % 7]) * (i % 300) for i in range(400)), 9),
    ("all-bytes", bytes(range(256)) * 4, 9),
    ("long-run-multiblock", b"z" * 2_500_000, 1),
    ("random-3-blocks", rng.randbytes(250_000), 1),
    ("random-level-9", rng.randbytes(120_000), 9),
    ("text", words(600_000), 9),
    ("small-alphabet", bytes(rng.choice(b"ab") for _ in range(200_000)), 2),
]

cases = []
for name, data, level in CASES:
    packed = bz2.compress(data, level)
    with open(os.path.join(HERE, name + ".bz2"), "wb") as fp:
        fp.write(packed)
    cases.append({"name": name, "length": len(data), "sha256": hashlib.sha256(data).hexdigest()})

# Two streams one after another decompress to both
a, b = b"first stream ", b"second stream"
with open(os.path.join(HERE, "two-streams.bz2"), "wb") as fp:
    fp.write(bz2.compress(a) + bz2.compress(b, 1))
cases.append({"name": "two-streams", "length": len(a + b), "sha256": hashlib.sha256(a + b).hexdigest()})

with open(os.path.join(HERE, "cases.json"), "w", newline="\n") as fp:
    json.dump(cases, fp, indent=1)
    fp.write("\n")
