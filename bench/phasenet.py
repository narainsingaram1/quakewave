"""Compare with PhaseNet on held-out arrivals, once with all of its usual input
and once cut off at the same moment as our model."""

from __future__ import annotations

import json
from pathlib import Path

import measures as ms
import numpy as np
import obspy
import pipeline as pl
import torch
from score import LISTS, STA_LTA
from tune import CARD

SAMPLES = 3001
THRESHOLD = 0.3  # PhaseNet's usual setting


def main() -> None:
    import seisbench
    import seisbench.models as sbm

    seisbench.use_backup_repository()  # the main one is often unreachable

    # Trained on Northern California only, so it has not seen these earthquakes.
    net = sbm.PhaseNet.from_pretrained("original")
    net.eval()
    labels = net.labels
    card = json.loads(CARD.read_text())
    quakes = LISTS["test"]["earthquakes"][::2]
    rng = np.random.default_rng(5)
    jobs: dict[str, list] = {"full window": [], "1 s": [], "2 s": [], "4 s": []}
    stations: dict[str, list] = {"model": [], "stalta": []}
    for q in quakes:
        m = pl.manifest(q["id"])
        near = sorted((p for p in m["picks"] if p["phase"] == "P"), key=lambda p: p["distanceKm"])[:25]
        keep = {p["station"] for p in near}
        subset = m | dict(picks=[p for p in m["picks"] if p["station"] in keep])
        for name, version, p, s in (("model", card["version"], card["thresholds"]["p"], card["thresholds"]["s"]), ("stalta", STA_LTA, card["tuning"]["validation"]["stalta"]["threshold"], 9e9)):
            stations[name] += ms.station_outcomes(subset, pl.keep(pl.cached_picks(q["id"], name, version, lambda: []), p, s))
        sens = {s["id"]: s for s in m["stations"]}
        traces: dict[tuple, list] = {}
        for tr in obspy.read(str(pl.CACHE / q["id"] / "waveforms.mseed")):
            k = f"{tr.stats.network}.{tr.stats.station}"
            if k in keep:
                traces.setdefault((k, tr.stats.channel), []).append(tr)
        for p in near:
            if p["station"] not in sens:
                continue
            t0 = m["startTime"]
            n = int((m["endTime"] - t0) * 100)
            x = np.zeros((3, n), np.float32)
            for c, comp in enumerate("ZNE"):
                ch = sens[p["station"]]["channels"][comp]
                for tr in traces.get((p["station"], ch["code"]), ()):
                    a = round((tr.stats.starttime.timestamp - t0) * 100)
                    lo, hi = max(a, 0), min(a + len(tr.data), n)
                    if hi > lo:
                        x[c, lo:hi] = tr.data[lo - a : hi - a] / ch["sensitivity"]
            at = round((p["time"] - t0) * 100)
            for key in jobs:
                end = at + (int(rng.integers(1000, 2200)) if key == "full window" else int(key[0]) * 100)
                if end - SAMPLES < 0 or end > n:
                    continue
                w = x[:, end - SAMPLES : end]
                w = w - w.mean(1, keepdims=True)
                jobs[key].append((w / (w.std(1, keepdims=True) + 1e-12), at - (end - SAMPLES)))
    rows = []
    for key, items in jobs.items():
        hit = false = 0
        for i in range(0, len(items), 64):
            order = [("ZNE").index(c) for c in net.component_order]
            batch = torch.tensor(np.stack([w for w, _ in items[i : i + 64]])[:, order])
            with torch.no_grad():
                prob = net(batch).numpy()[:, labels.index("P")]
            for y, (_, at) in zip(prob, items[i : i + 64]):
                above = y > THRESHOLD
                near_p = above[max(0, at - 100) : at + 101].any()
                before = above[: max(0, at - 150)]
                hit += bool(near_p)
                false += int(np.diff(np.concatenate([[0], before.astype(int)])).clip(0).sum())
        rows.append(dict(detector="PhaseNet", after=key if key != "full window" else "10 to 22 s (its full 30 s window)", recall=round(hit / len(items), 4), precision=round(hit / max(1, hit + false), 4), n=len(items)))
    for name, label in (("model", "QuakeWave model"), ("stalta", "STA/LTA")):
        s = ms.summarise_stations(stations[name])
        rows += [dict(detector=label, after=f"{d} s", recall=s[f"recall{d}"], precision=s[f"precision{d}"], n=s["stations"]) for d in (1, 2, 4)]
    out = dict(rows=rows, note=f"The {len(jobs['2 s'])} nearest strong-motion arrivals from every second earthquake in this benchmark. PhaseNet is the original pretrained model at its usual threshold of 0.3, reading 30 seconds at a time. It holds up very well even when cut off early, so our model's advantage is over STA/LTA, not over PhaseNet: it is smaller and needs only 4 seconds of history. Compare recall only. Precision is counted over different stretches of noise: up to 30 s for PhaseNet, at least 45 s for the other two.")
    Path(__file__).with_name("phasenet.json").write_text(json.dumps(out, indent=1) + "\n")
    for r in rows:
        print(r)


if __name__ == "__main__":
    main()
