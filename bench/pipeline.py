"""Run recordings through the real pipeline code, faster than real time.

Windows and association come from the Go packages the services use (through
bin/qwtool), and scoring from the scorer's own engine. Only the clock differs:
network delay is simulated the same way, and processing time is added as a
constant measured on the running system.
"""

from __future__ import annotations

import json
import subprocess

import numpy as np

from paths import ROOT  # isort: skip  must come before the scorer's modules

import decide  # noqa: E402
import preprocess as pre  # noqa: E402

CACHE = ROOT / "bench" / "cache"
TOOL = ROOT / "bin" / "qwtool"
W = pre.WINDOW
RECORD = np.dtype([("station", "<u4"), ("end", "<i8"), ("available", "<i8"), ("x", "<f4", (3, W)), ("mask", "u1", (150,))])
SIZES = "pd2"  # change when the displacement measurement changes
FLOOR = 0.4  # detections below this are never kept, so thresholds can be tuned later


def manifest(item: str) -> dict:
    return json.loads((CACHE / item / "manifest.json").read_text())


def window_batches(item: str, size: int = 512):
    p = subprocess.Popen([TOOL, "windows", "-dir", CACHE, "-id", item], stdout=subprocess.PIPE, bufsize=1 << 22)
    while True:
        buf = p.stdout.read(RECORD.itemsize * size)
        if not buf:
            break
        yield np.frombuffer(buf, RECORD)
    if p.wait():
        raise RuntimeError(f"windowing failed for {item}")


def _row(name: str, rec, d_onset: int, phase: int, conf: float, pd: float, pdw: float) -> dict:
    end = int(rec["end"]) * 10_000_000
    return dict(station=name, phase="P" if phase == decide.P else "S", onset=end - (W - int(d_onset)) * 10_000_000, end=end,
                available=int(rec["available"]), conf=round(float(conf), 4), pd=float(pd), pdWindow=float(pdw))


def score_model(item: str, engine) -> list[dict]:
    """Every detection above FLOOR, from the shipped model."""
    names = [s["id"] for s in manifest(item)["stations"]]
    accel = [s["band"] == "HN" for s in manifest(item)["stations"]]
    out = []
    engine.thresholds = dict(p=FLOOR, s=FLOOR)
    for batch in window_batches(item):
        mask = np.unpackbits(batch["mask"], axis=1, bitorder="little")[:, : 3 * W].reshape(-1, 3, W).astype(bool)
        for d in engine.score(batch["x"], mask, np.array([accel[s] for s in batch["station"]])):
            out.append(_row(names[batch["station"][d.index]], batch[d.index], d.onset, d.phase, d.confidence, d.peak_displacement, d.displacement_window))
    return out


def recursive_average(x: np.ndarray, seconds: float) -> np.ndarray:
    from scipy.signal import lfilter

    a = 1 / (seconds * pre.RATE)
    return lfilter([a], [1, a - 1], x)


def score_sta_lta(item: str, floor: float = 3.0) -> list[dict]:
    """The classic detector on the same data, with the same timing and size steps.

    It gets a longer memory than the model (a 10 s long-term average) because
    that is how it is normally run. `conf` holds the STA/LTA ratio.
    """
    man = manifest(item)
    info = man["stations"]
    # Rebuild each station's continuous trace from the windows, so memory stays
    # small however long the recording is.
    t0 = int(man["startTime"]) * pre.RATE - W
    n = int(man["endTime"] - man["startTime"] + 2) * pre.RATE + W
    traces: dict[int, tuple[np.ndarray, np.ndarray, list]] = {}
    for batch in window_batches(item):
        masks = np.unpackbits(batch["mask"], axis=1, bitorder="little")[:, : 3 * W].reshape(-1, 3, W).astype(bool)
        for r, mask in zip(batch, masks):
            if r["station"] not in traces:
                traces[int(r["station"])] = (np.zeros((3, n), np.float32), np.zeros((3, n), bool), [])
            x, m, seen = traces[int(r["station"])]
            a = int(r["end"]) - t0 - W
            if a < 0 or a + W > n:
                continue
            # Only the newest part is new, except after a gap.
            k = W if not seen or r["end"] - seen[-1][0] > 50 else 100
            x[:, a + W - k : a + W] = r["x"][:, -k:]
            m[:, a + W - k : a + W] = mask[:, -k:]
            seen.append((int(r["end"]), int(r["available"])))
    out = []
    for k, (x, m, seen) in traces.items():
        seen.sort()
        y = pre.bandpass(x[None], m[None])[0]
        e = y[0] ** 2
        ratio = recursive_average(e, 0.5) / np.maximum(recursive_average(e, 10), 1e-30)
        ratio[: W + 10 * pre.RATE] = 0  # the long-term average is still filling
        ends = np.array([end - t0 for end, _ in seen])
        i = 0
        while i < n:
            above = np.nonzero(ratio[i:] >= floor)[0]
            if not len(above):
                break
            start = i + int(above[0])
            off = np.nonzero(ratio[start:] < 1.0)[0]
            stop = start + (int(off[0]) if len(off) else n - start)
            lo = max(0, start - 150)
            onset = pre.onset_aic(y[0], lo, min(n, start + 30))
            for j in range(int(np.searchsorted(ends, start + 1)), len(seen)):
                at = onset - (ends[j] - W)
                if at < decide.MIN_BEFORE:
                    break
                # Ratio reached so far, so a threshold cannot see the future.
                now = float(ratio[start : ends[j]].max()) if ends[j] > start else 0.0
                w = slice(ends[j] - W, ends[j])
                pd = pre.peak_displacement(x[0, w], m[0, w], at, info[k]["band"] == "HN")
                out.append(_row(info[k]["id"], dict(end=seen[j][0], available=seen[j][1]), at, decide.P, now, pd, (W - at) / pre.RATE if pd else 0))
            i = max(stop, start + 200)
    return out


def associate(item: str, picks: list[dict], **overrides) -> list[dict]:
    """Event revisions, from the same association and alert rules as the services."""
    up = CACHE / f"stations-{item}.json"
    if not up.exists():
        up.write_text(json.dumps([s["id"] for s in manifest(item)["stations"]]))
    args = [TOOL, "associate", "-data", ROOT / "data", "-stations", up]
    for k, v in overrides.items():
        args += [f"-{k}", str(v)]
    r = subprocess.run(args, input="\n".join(json.dumps(p) for p in picks), capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr)
    return [json.loads(line) for line in r.stdout.splitlines()]


def cached_picks(item: str, detector: str, version: str, make) -> list[dict]:
    f = CACHE / item / f"picks-{detector}-{version}-{SIZES}.json"
    if f.exists():
        return json.loads(f.read_text())
    picks = make()
    f.write_text(json.dumps(picks))
    return picks


def keep(picks: list[dict], p: float, s: float = 9e9) -> list[dict]:
    return [x for x in picks if x["conf"] >= (p if x["phase"] == "P" else s)]
