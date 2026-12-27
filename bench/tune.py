"""Choose thresholds on validation recordings and write them into the model card.

Rule, set in advance: use the lowest P threshold that keeps false picks on quiet
validation data at or below the limit. Tune STA/LTA to the same false-pick rate,
so the two can be compared fairly.
"""

from __future__ import annotations

import json
import sys

import measures as ms
import numpy as np
import pipeline as pl
from score import LISTS, STA_LTA

LIMIT = 40.0  # false P picks per station per day on quiet recordings
CARD = pl.ROOT / "services" / "scorer" / "models" / "detector.json"


def load(split: str, detector: str, version: str):
    quakes = [(pl.manifest(q["id"]), pl.cached_picks(q["id"], detector, version, lambda: sys.exit("run bench/score.py first"))) for q in LISTS[split]["earthquakes"]]
    quiet = [(pl.manifest(q["id"]), pl.cached_picks(q["id"], detector, version, lambda: sys.exit("run bench/score.py first"))) for q in LISTS[split]["quiet"]]
    return quakes, quiet


def false_rate(quiet, limit: float) -> float:
    days = sum(len(m["stations"]) * (m["endTime"] - m["startTime"]) / 86400 for m, _ in quiet)
    return sum(ms.quiet_picks(pl.keep(p, limit)) for _, p in quiet) / days


def main() -> None:
    card = json.loads(CARD.read_text())
    chosen = {}
    for name, version, grid in (("model", card["version"], np.round(np.arange(0.40, 0.996, 0.01), 3)), ("stalta", STA_LTA, np.round(np.linspace(3, 19.5, 67), 2))):
        quakes, quiet = load("validation", name, version)
        table = []
        for t in grid:
            s = ms.summarise_stations([r for m, p in quakes for r in ms.station_outcomes(m, pl.keep(p, t))])
            table.append((float(t), round(false_rate(quiet, t), 2), s["recall1"], s["recall2"], s["recall4"], s["precision2"]))
        ok = [r for r in table if r[1] <= LIMIT]
        pick = ok[0] if ok else table[-1]
        chosen[name] = pick
        print(f"{name}: threshold {pick[0]}: {pick[1]} false picks per station-day; recall at 1/2/4 s {pick[2:5]}; precision {pick[5]}")
        for r in table[:: max(1, len(table) // 8)]:
            print("   ", r)
    card["thresholds"] = dict(p=chosen["model"][0], s=max(0.8, chosen["model"][0]))
    card["tuning"] = dict(falsePickLimit=LIMIT, validation={k: dict(zip(("threshold", "falsePicksPerStationDay", "recall1", "recall2", "recall4", "precision2"), v)) for k, v in chosen.items()})
    CARD.write_text(json.dumps(card, indent=2) + "\n")


if __name__ == "__main__":
    main()
