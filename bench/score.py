"""Score every cached recording with both detectors. Parallel, resumable."""

from __future__ import annotations

import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import pipeline as pl

QUICK = os.environ.get("QW_BENCH", "quick") != "full"


def load_lists() -> dict:
    """The frozen list, or by default a fixed slice of it that runs in minutes.

    The slice is a rule, not a choice: every third test earthquake in time
    order, the largest one, and the first two quiet periods.
    """
    lists = json.loads(Path(__file__).with_name("earthquakes.json").read_text())
    if QUICK:
        t, v = lists["test"], lists["validation"]
        top = max(t["earthquakes"], key=lambda e: e["mag"])
        t["earthquakes"] = [e for i, e in enumerate(t["earthquakes"]) if i % 3 == 0 or e is top]
        t["quiet"], v["quiet"] = t["quiet"][:2], v["quiet"][:2]
        lists["rules"].append("This is the quick subset: every third test earthquake in time order plus the largest, and the first two quiet periods. `QW_BENCH=full make benchmark` runs the whole list.")
    return lists


LISTS = load_lists()
STA_LTA = "v1"


def items(which: str) -> list[str]:
    return [x["id"] for part in ("earthquakes", "quiet") for x in LISTS[which][part]]


def one(item: str) -> str:
    from fast import FastEngine

    t = time.time()
    b = pl.cached_picks(item, "stalta", STA_LTA, lambda: pl.score_sta_lta(item))
    version = json.loads((pl.ROOT / "services/scorer/models/detector.json").read_text())["version"]
    a = pl.cached_picks(item, "model", version, lambda: pl.score_model(item, FastEngine(threads=1)))
    return f"{item}: {len(a)} model, {len(b)} STA/LTA detections ({time.time() - t:.0f}s)"


if __name__ == "__main__":
    # One worker by default, so the computer stays usable. --workers=3 is faster.
    workers = next((int(a.split("=")[1]) for a in sys.argv if a.startswith("--workers=")), 1)
    os.nice(15)
    which = [a for a in sys.argv[1:] if not a.startswith("--")] or ["validation", "test"]
    todo = [i for w in which for i in items(w)]
    ready = [i for i in todo if (pl.CACHE / i / "manifest.json").exists()]
    if len(ready) < len(todo):
        raise SystemExit(f"{len(todo) - len(ready)} recordings are missing; run bench/fetch.py first")
    with ProcessPoolExecutor(workers) as pool:
        for n, j in enumerate(as_completed([pool.submit(one, i) for i in ready]), 1):
            print(f"[{n}/{len(ready)}] {j.result()}", flush=True)
