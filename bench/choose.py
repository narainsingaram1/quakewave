"""Choose the benchmark earthquakes by rule, before looking at any result.

    ml/.venv/bin/python bench/choose.py

Writes bench/earthquakes.json. The file is committed and must not be edited
after the first results exist; run.py checks its hash into every report.
"""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ml"))

from quakewave_ml import scedc  # noqa: E402
from quakewave_ml.splits import SPLITS, split_of  # noqa: E402

OUT = Path(__file__).with_name("earthquakes.json")
QUALIFY = 4.0  # an alert is expected at or above this magnitude
QUIET_MINUTES = 20
RULES = [
    f"Local earthquakes in the SCEDC catalog, 32-37 N, 121-114 W, magnitude {QUALIFY} or more.",
    "No other earthquake of magnitude 3.5 or more in the 2 minutes before or after.",
    "Ridgecrest sequence (July-December 2019): the 14 largest. Everything else from the test period: all.",
    "Plus 8 random earthquakes of magnitude 3.0 to 3.9. An alert there is neither required nor wrong.",
    f"Plus 8 random {QUIET_MINUTES}-minute periods with no cataloged earthquake of magnitude 1.8 or more, for false alerts.",
    "Tuning uses the same rules on January-June 2020, which shares no earthquake with the test set.",
]


def isolated(e: scedc.Event, all_events: list[scedc.Event]) -> bool:
    return not any(o.id != e.id and abs(o.time - e.time) < 120 and o.mag >= 3.5 for o in all_events)


def row(e: scedc.Event, group: str) -> dict:
    return dict(id=e.id, group=group, time=e.time, lat=e.lat, lon=e.lon, depth=e.depth, mag=e.mag, place=e.place)


def quiet(split: str, count: int, rng: random.Random) -> list[dict]:
    events = [e for a, b in SPLITS[split] for e in scedc.catalog(a, b, 1.8)]
    out: list[dict] = []
    while len(out) < count:
        a, b = (scedc._ts(x) for x in rng.choice(SPLITS[split]))
        # The Ridgecrest months are never quiet.
        t0 = rng.uniform(a, b)
        if t0 % 86400 > 86400 - QUIET_MINUTES * 60 - 60:
            continue
        if any(t0 - 300 < e.time < t0 + QUIET_MINUTES * 60 for e in events):
            continue
        out.append(dict(id=f"quiet-{split}-{len(out) + 1:02d}", start=round(t0), minutes=QUIET_MINUTES))
    return out


def choose(split: str, sequence: int | None, small: int, quiet_count: int, seed: int) -> dict:
    rng = random.Random(seed)
    events = [e for a, b in SPLITS[split] for e in scedc.catalog(a, b, 3.0)]
    big = [e for e in events if e.mag >= QUALIFY and isolated(e, events)]
    chosen = []
    if sequence:
        def ridgecrest(e):
            return e.dt.year == 2019 and abs(e.lat - 35.8) < 0.5 and abs(e.lon + 117.6) < 0.5
        seq = sorted((e for e in big if ridgecrest(e)), key=lambda e: -e.mag)[:sequence]
        chosen += [row(e, "ridgecrest") for e in seq]
        big = [e for e in big if not ridgecrest(e)]
    chosen += [row(e, "main") for e in big]
    minor = [e for e in events if e.mag < QUALIFY and isolated(e, events) and (split != "test" or e.dt.year > 2019)]
    chosen += [row(e, "small") for e in rng.sample(minor, small)]
    assert all(split_of(e["time"]) == split for e in chosen)
    return dict(earthquakes=sorted(chosen, key=lambda e: e["time"]), quiet=quiet(split, quiet_count, rng))


if __name__ == "__main__":
    if OUT.exists() and "--force" not in sys.argv:
        raise SystemExit(f"{OUT.name} is frozen. Use --force only before any results exist.")
    data = dict(rules=RULES, qualifyingMagnitude=QUALIFY, test=choose("test", 14, 8, 8, 20260101), validation=choose("val", None, 4, 4, 20260102))
    OUT.write_text(json.dumps(data, indent=1) + "\n")
    for k in ("test", "validation"):
        g = data[k]["earthquakes"]
        print(k, len(g), "earthquakes:", {x: sum(e["group"] == x for e in g) for x in ("ridgecrest", "main", "small")}, len(data[k]["quiet"]), "quiet periods")
