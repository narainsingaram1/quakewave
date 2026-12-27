"""Collect the measured speeds from the failure-test runs.

Writes bench/system.json (for the report) and bench/processing.json (the
processing time added to benchmark warning times).
"""

from __future__ import annotations

import json
import re
import subprocess
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent


def browser_latency() -> dict[str, float]:
    """Histogram counts of alert-to-browser delay, summed over gateway pods."""
    k = ["kubectl", "--kubeconfig", str(HERE.parent / ".kube/config"), "-n", "quakewave"]
    pods = subprocess.run([*k, "get", "pods", "-l", "app.kubernetes.io/component=gateway", "--field-selector=status.phase=Running", "-o", "name"],
                          capture_output=True, text=True, check=True).stdout.split()
    out: dict[str, float] = {}
    for i, pod in enumerate(pods):
        p = subprocess.Popen([*k, "port-forward", pod, f"{19300 + i}:9100"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            time.sleep(2)
            text = urllib.request.urlopen(f"http://localhost:{19300 + i}/metrics", timeout=5).read().decode()
        finally:
            p.terminate()
            p.wait()
        for m in re.finditer(r'qw_stage_seconds_bucket{stage="event_to_browser",le="([0-9.]+)"} ([0-9.e+]+)', text):
            out[m[1]] = out.get(m[1], 0) + float(m[2])
    return out


def p99(before: dict[str, float], after: dict[str, float]) -> float:
    """Upper bound of the 99th percentile between two readings, in seconds."""
    rows = sorted((float(k), v - before.get(k, 0)) for k, v in after.items())
    total = rows[-1][1] if rows else 0
    if not total:
        raise SystemExit("no alerts reached the gateway during the clean run")
    return next(le for le, n in rows if n >= 0.99 * total)


def main() -> None:
    kind = json.loads((HERE / "faults-kind.json").read_text())
    clean = kind["clean"]["report"]
    browser = kind["clean"]["extra"]["browserP99"]
    pick, event = clean["windowToPickMs"], clean["pickToEventMs"]
    # Recovery: the longest any pick had to wait while its scorer was dead.
    down = max(kind[n]["report"]["windowToPickMs"]["max"] for n in ("Kill one scorer", "Stop one of three brokers") if n in kind) / 1000
    lost = sum(v["report"]["packetsMissing"] for v in kind.values())
    twice = sum(max(0, v["report"]["alertedEventsForTheSameEarthquake"] - 1) for v in kind.values())
    rows = [
        dict(measure="Window to pick, 99th percentile", target="under 500 ms", value=f"{pick['p99']:.0f} ms", met=pick["p99"] < 500),
        dict(measure="Fourth station's pick to alert", target="under 250 ms", value=f"{event['max']:.0f} ms", met=event["max"] < 250),
        dict(measure="Alert to browser, 99th percentile", target="under 200 ms", value=f"under {browser * 1000:.0f} ms", met=browser <= 0.2),
        dict(measure="Longest wait when a pod is killed", target="under 10 s", value=f"{down:.1f} s", met=down < 10),
        dict(measure="Accepted packets lost", target="0", value=str(lost), met=lost == 0),
        dict(measure="Duplicate alerts", target="0", value=str(twice), met=twice == 0),
    ]
    note = "Three-node kind cluster with three brokers on one laptop, 135 stations at true speed."
    (HERE / "system.json").write_text(json.dumps(dict(note=note, rows=rows), indent=1) + "\n")
    seconds = round((pick["p99"] + event["max"]) / 1000 + browser, 2)
    (HERE / "processing.json").write_text(json.dumps(dict(alertSeconds=seconds, parts=dict(windowToPickP99Ms=pick["p99"], pickToAlertMs=event["max"], alertToBrowserP99Ms=browser * 1000)), indent=1) + "\n")
    for r in rows:
        print(f"{'ok  ' if r['met'] else 'MISS'} {r['measure']}: {r['value']} (target {r['target']})")
    print("processing seconds:", seconds)


if __name__ == "__main__":
    main()
