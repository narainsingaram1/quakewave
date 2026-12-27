"""Results by sensor type and by damage, on validation clips.

These earthquakes were not trained on, but they did choose the stopping point
and thresholds, so read the differences between rows rather than the levels.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

import paths  # noqa: F401  isort: skip

import decide  # isort: skip
import pipeline as pl
from engine import Engine
from quakewave_ml.batches import P0, Pool


def recall(engine: Engine, x: np.ndarray, m: np.ndarray, accel: np.ndarray, after: int = 200) -> float:
    """Share of clips with a pick within 1 s of the arrival, by `after` samples past it."""
    found = np.zeros(len(x), bool)
    for end in range(P0 + 50, P0 + after + 1, 25):
        s = slice(end - pl.W, end)
        for i in range(0, len(x), 1024):
            for d in engine.score(x[i : i + 1024, :, s], m[i : i + 1024, :, s], accel[i : i + 1024]):
                if d.phase == decide.P and abs(end - pl.W + d.onset - P0) <= 100:
                    found[i + d.index] = True
    return float(found.mean())


def main() -> None:
    engine = Engine(threads=4)
    v = Pool("val")
    accel = v.band == "HN"
    rows = []
    for name, k in (("Strong-motion sensors (HN)", accel), ("Broadband sensors (HH)", ~accel)):
        rows.append(dict(name=name, n=int(k.sum()), recall2=round(recall(engine, v.x[k], v.mask[k], accel[k]), 4)))
    pick = np.random.default_rng(1).permutation(np.nonzero(accel)[0])[:1200]
    x, m, a = v.x[pick], v.mask[pick], accel[pick]
    rows.append(dict(name="Strong-motion subset, undamaged", n=len(pick), recall2=round(recall(engine, x, m, a), 4)))
    one = m.copy()
    one[:, 1] = False
    rows.append(dict(name="One horizontal channel missing", n=len(pick), recall2=round(recall(engine, x, one, a), 4)))
    vertical = m.copy()
    vertical[:, 0] = False
    rows.append(dict(name="Vertical channel missing", n=len(pick), recall2=round(recall(engine, x, vertical, a), 4)))
    gap = m.copy()
    gap[:, :, P0 - 120 : P0 - 70] = False
    rows.append(dict(name="Half-second gap just before the P-wave", n=len(pick), recall2=round(recall(engine, x, gap, a), 4)))
    out = dict(rows=rows, note="Validation clips, January to June 2020. Compare rows with each other.")
    Path(__file__).with_name("clips.json").write_text(json.dumps(out, indent=1) + "\n")
    for r in rows:
        print(r)


if __name__ == "__main__":
    main()
