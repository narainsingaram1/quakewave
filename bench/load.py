"""Speed and load on the running system.

    python bench/load.py          1x, 5x and 10x the message rate
    python bench/load.py soak 24  hours of back-to-back replays, watching memory and backlog

The load is made by playing the 135-station Ridgecrest recording faster, so 10x
speed is the message rate of 1,350 stations. It is synthetic: real stations
would also bring more variety.
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

from failures import LEAD, REPLAY, TAIL
from stack import COMPOSE, Gateway, audit

HERE = Path(__file__).parent


def lag() -> int:
    out = subprocess.run([*COMPOSE, "exec", "-T", "redpanda", "rpk", "group", "describe", "scorer", "gateway-store"], capture_output=True, text=True).stdout
    return sum(int(line.split()[-1]) for line in out.splitlines() if line.startswith("TOTAL-LAG"))


def memory() -> dict[str, float]:
    out = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}"], capture_output=True, text=True).stdout
    unit = {"KiB": 1 / 1024, "MiB": 1.0, "GiB": 1024.0}
    rows = {}
    for line in out.splitlines():
        name, used = line.split()[:2]
        if name.startswith("quakewave-"):
            rows[name.removeprefix("quakewave-")] = round(float(used[:-3]) * unit[used[-3:]], 1)
    return rows


def load() -> None:
    g = Gateway()
    g.sign_in()
    rows = []
    for speed in (1, 5, 10):
        run = g.start(REPLAY, speed, leadSeconds=LEAD, tailSeconds=TAIL)
        time.sleep((LEAD + TAIL) / speed + 8)
        r = audit(run)
        rows.append(dict(rate=speed, packetsPerSecond=round(r["packetsExpected"] / (LEAD + TAIL) * speed), windowToPickMs=r["windowToPickMs"], pickToEventMs=r["pickToEventMs"],
                         missing=r["packetsMissing"], lagAfter=lag(), alert=r["mainEvent"].get("firstAlertAfterOriginS")))
        print(rows[-1], flush=True)
    (HERE / "load.json").write_text(json.dumps(rows, indent=1) + "\n")


def soak(hours: float) -> None:
    g = Gateway()
    g.sign_in()
    end = time.time() + hours * 3600
    first: dict[str, float] = {}
    rows = []
    while time.time() < end:
        run = g.start(REPLAY, 5)
        time.sleep(165 / 5 + 4)
        m, backlog = memory(), lag()
        first = first or m
        rows.append(dict(run=run, backlog=backlog, memory=m))
        print(f"{run} backlog {backlog}, memory change " + ", ".join(f"{k} {v - first.get(k, v):+.0f}" for k, v in m.items()), flush=True)
        g.sign_in()
        (HERE / "soak.json").write_text(json.dumps(dict(hours=hours, rounds=len(rows), rows=rows[:2] + rows[-20:]), indent=1) + "\n")


if __name__ == "__main__":
    if sys.argv[1:2] == ["soak"]:
        soak(float(sys.argv[2]) if len(sys.argv) > 2 else 24)
    else:
        load()
