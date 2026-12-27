"""Which earthquakes may be used for what.

Splits are by time, so every recording of one earthquake lands in one split.
Test covers the whole Ridgecrest sequence and everything after June 2020, and
contains every benchmark earthquake.
"""

from __future__ import annotations

SPLITS = {
    "train": [("2016-01-01T00:00:00", "2019-06-30T23:59:59")],
    "val": [("2020-01-01T00:00:00", "2020-06-30T23:59:59")],
    "test": [("2019-07-01T00:00:00", "2019-12-31T23:59:59"), ("2020-07-01T00:00:00", "2023-12-31T23:59:59")],
}


def split_of(when: float) -> str | None:
    from .scedc import _ts

    for name, spans in SPLITS.items():
        if any(_ts(a) <= when <= _ts(b) for a, b in spans):
            return name
    return None


def check_no_overlap(groups: dict[str, set[str]]) -> None:
    """Raise if any earthquake appears in two splits."""
    names = list(groups)
    for i, a in enumerate(names):
        for b in names[i + 1 :]:
            shared = groups[a] & groups[b]
            if shared:
                raise ValueError(f"{len(shared)} earthquakes appear in both {a} and {b}: {sorted(shared)[:5]}")
