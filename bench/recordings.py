"""Record the runs the public site plays back. Needs the local stack (`make up`)."""

from __future__ import annotations

import json
import subprocess
import sys
import time

from stack import ROOT, Gateway, manifest

LEAD, TAIL = 15, 100  # seconds of recording around the earthquake
OUT = ROOT / "web/public/data/recordings"
RUNS = [
    dict(id="ridgecrest", replay="ridgecrest-m71", title="Ridgecrest, magnitude 7.1", note="The largest Southern California earthquake in 20 years, 6 July 2019 UTC. Los Angeles is 200 km away."),
    dict(id="ridgecrest-server-killed", replay="ridgecrest-m71", title="Ridgecrest, with a server killed", kill=2.0, note="The same earthquake. One detection server is killed two seconds after it begins."),
    dict(id="ridgecrest-stations-lost", replay="ridgecrest-m71", title="Ridgecrest, with 30% of stations lost", faults=dict(dropPercent=30, seed=3), note="The same earthquake with 30% of stations offline, chosen at random."),
    dict(id="ojai", replay="ojai-m51", title="Ojai, magnitude 5.1", note="20 August 2023, during Tropical Storm Hilary. A moderate earthquake close to the coast."),
    dict(id="south-el-monte", replay="south-el-monte-m45", title="South El Monte, magnitude 4.5", note="18 September 2020. Directly beneath Los Angeles, so nearby cities get little or no warning."),
    dict(id="westmorland", replay="westmorland-m53", title="Westmorland, magnitude 5.3", note="5 June 2021. At the edge of the network, near the Mexican border."),
]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    g = Gateway()
    g.sign_in()
    wanted = set(sys.argv[1:])
    for r in RUNS:
        if wanted and r["id"] not in wanted:
            continue
        manifest(r["replay"])
        run = g.start(r["replay"], 1, leadSeconds=LEAD, tailSeconds=TAIL, **r.get("faults", {}))
        began = time.time()
        rec = subprocess.Popen([ROOT / "bin/qwtool", "record", "-run", run, "-out", OUT / f"{r['id']}.json", "-title", r["title"], "-note", r["note"], "-data", ROOT / "data"])
        if "kill" in r:
            time.sleep(max(0, began + LEAD + r["kill"] - time.time()))
            g.call("POST", "/api/admin/scorers/kill", dict(name="scorer-1"))
        if rec.wait():
            raise SystemExit("recording failed")
    index = []
    for r in RUNS:
        f = OUT / f"{r['id']}.json"
        if f.exists():
            c = manifest(r["replay"])["catalog"]
            index.append(dict(id=r["id"], title=r["title"], note=r["note"], magnitude=c["magnitude"], time=c["time"] * 1000, file=f"/data/recordings/{r['id']}.json"))
    (OUT / "index.json").write_text(json.dumps(index, indent=1) + "\n")


if __name__ == "__main__":
    main()
