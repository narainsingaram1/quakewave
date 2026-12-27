"""Fail unless the named fault runs kept every promise. Used by CI."""

import json
import sys
from pathlib import Path

target, names = sys.argv[1], sys.argv[2:]
data = json.loads(Path(__file__).with_name(f"faults-{target}.json").read_text())
bad = []
for name in names:
    r, extra = data[name]["report"], data[name]["extra"]
    checks = {
        "an alert was issued": r["mainEvent"].get("firstAlertAfterOriginS", 0) > 0,
        "no accepted packet was lost": r["packetsMissing"] == 0,
        "one alerted event, not two": r["alertedEventsForTheSameEarthquake"] == 1,
        "every revision was stored": extra.get("stored") == r["mainEvent"].get("revisions"),
    }
    for what, ok in checks.items():
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {what}")
        if not ok:
            bad.append(what)
sys.exit(1 if bad else 0)
