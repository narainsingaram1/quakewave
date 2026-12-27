"""How the alert rules do on validation recordings. For choosing settings."""

import json

import measures as ms
import pipeline as pl
from run import catalog_near, travel_time
from score import LISTS
from tune import CARD

card = json.loads(CARD.read_text())
s_time = travel_time()
cities = json.loads((pl.ROOT / "data/targets.json").read_text())["targets"]
t = card["thresholds"]
for q in LISTS["validation"]["earthquakes"]:
    picks = pl.keep(pl.cached_picks(q["id"], "model", card["version"], lambda: []), t["p"], t["s"])
    r = ms.judge(q, pl.associate(q["id"], picks), catalog_near(q["time"]), s_time, cities, 0.25)
    print(f"M{q['mag']:.1f} {q['id']}  " + (f"alert {r['alertAfter']:5.1f} s, {r['finalErrorKm']:5.1f} km off, first M{r['firstMagnitude']:.1f}, final M{r['finalMagnitude']:.1f}" if r["alerted"] else "no alert") + f"  false {r['falseAlerts']} extra {r['extraAlerts']}")
for q in LISTS["validation"]["quiet"]:
    picks = pl.keep(pl.cached_picks(q["id"], "model", card["version"], lambda: []), t["p"], t["s"])
    revs = pl.associate(q["id"], picks)
    print(q["id"], len(picks), "picks,", len({r["event"] for r in revs}), "candidates,", sum(r["state"] == "issued" for r in revs), "alerts")
