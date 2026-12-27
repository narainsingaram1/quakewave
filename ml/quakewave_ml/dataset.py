"""Build labelled clips from SCEDC event recordings and continuous noise.

    python -m quakewave_ml.dataset events --split train --count 450
    python -m quakewave_ml.dataset noise --split train --count 1200

Clips stay in physical units. Filtering happens at training time through the
same code the live scorer uses.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import random
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np

from . import scedc
from .splits import SPLITS, split_of

DATA = scedc.ROOT / "ml" / "data"
RATE = 100
PRE, POST = 10, 20  # seconds kept around the P arrival
CLIP = (PRE + POST) * RATE


def cut(stream, sensor: scedc.Sensor, t0: float, n: int) -> tuple[np.ndarray, np.ndarray] | None:
    """Place one sensor's samples on a fixed grid. Gaps stay marked in the mask."""
    x = np.zeros((3, n), np.float32)
    mask = np.zeros((3, n), bool)
    for i, comp in enumerate("ZNE"):
        code, sens = sensor.comps[comp]
        for tr in stream.get((sensor.station, sensor.location, code), ()):
            start = round((tr.stats.starttime.timestamp - t0) * RATE)
            a, b = max(start, 0), min(start + len(tr.data), n)
            if b > a:
                x[i, a:b] = tr.data[a - start : b - start] / sens
                mask[i, a:b] = True
    return (x, mask) if mask.any(-1).all() else None


def index(data: bytes) -> dict:
    import obspy

    out: dict = {}
    for tr in obspy.read(io.BytesIO(data)):
        s = tr.stats
        if abs(s.sampling_rate - RATE) < 1e-3:
            out.setdefault((f"{s.network}.{s.station}", s.location, s.channel), []).append(tr)
    return out


def reject_reason(x: np.ndarray, mask: np.ndarray, p: int) -> str | None:
    """Data checks, applied before anything reaches training."""
    z = x[0]
    if np.array_equal(x[0], x[1]) or np.array_equal(x[1], x[2]):
        return "repeated channel"
    if mask[:, p - 200 : p + 400].mean() < 0.95:
        return "gap at arrival"
    if np.ptp(z[p - 200 : p + 400]) == 0:
        return "flat"
    from .shared import preprocess as pre

    y = pre.bandpass(x[None], mask[None])[0]
    before = y[:, p - 200 : p - 20].std() + 1e-20
    after = y[:, p : p + 300].std()
    if after / before < 1.5:
        return "no visible arrival at pick"
    return None


def one_event(event: scedc.Event, max_stations: int = 60) -> tuple[list[dict], dict]:
    chans = scedc.channels()
    stats: dict[str, int] = {}
    try:
        picks = scedc.phases(event)
        stream = index(scedc.filter_records(scedc.event_waveforms(event)))
    except Exception as e:  # a missing file should not stop the build
        return [], {f"event skipped: {type(e).__name__}": 1}
    arrivals: dict[str, dict] = {}
    for p in picks:
        if p.quality >= 0.5:
            arrivals.setdefault(p.station, {})[p.phase] = p
    sensors: dict[str, list] = {}
    for s in scedc.sensors_at(chans, event.time):
        sensors.setdefault(s.station, []).append(s)
    clips = []
    for station, a in sorted(arrivals.items(), key=lambda kv: min(p.distance_km for p in kv[1].values()))[:max_stations]:
        if "P" not in a:
            continue
        t0 = a["P"].time - PRE
        for s in sensors.get(station, ()):
            got = cut(stream, s, t0, CLIP)
            if got is None:
                continue
            x, mask = got
            why = reject_reason(x, mask, PRE * RATE)
            if why:
                stats[why] = stats.get(why, 0) + 1
                continue
            clips.append(
                dict(
                    x=x, mask=np.packbits(mask, axis=-1), event=event.id, station=station, band=s.band,
                    s=round((a["S"].time - t0) * RATE) if "S" in a else -1,
                    # Where S is due when no analyst marked it; labels stop there.
                    s_due=round((1.73 * (a["P"].time - event.time) + event.time - t0) * RATE),
                    dist=a["P"].distance_km, mag=event.mag,
                )
            )
    stats["kept"] = len(clips)
    return clips, stats


def _save(path: Path, items: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez(path, **{k: np.array([c[k] for c in items]) for k in items[0]})


def _digest(folder: Path) -> str:
    h = hashlib.sha256()
    for f in sorted(folder.glob("*.npz")):
        h.update(f.name.encode())
        h.update(hashlib.sha256(f.read_bytes()).digest())
    return h.hexdigest()[:16]


def pick_events(split: str, count: int, seed: int = 7) -> list[scedc.Event]:
    pool = [e for a, b in SPLITS[split] for e in scedc.catalog(a, b, 2.5)]
    # Larger earthquakes are rare, so take all of them and sample the rest.
    big = [e for e in pool if e.mag >= 3.4]
    small = [e for e in pool if e.mag < 3.4]
    rng = random.Random(seed)
    rng.shuffle(big)
    rng.shuffle(small)
    chosen = big[: count // 2]
    chosen += small[: count - len(chosen)]
    assert all(split_of(e.time) == split for e in chosen)
    return sorted(chosen, key=lambda e: e.time)


def build_events(split: str, count: int, workers: int) -> None:
    out = DATA / split / "events"
    events = [e for e in pick_events(split, count) if not (out / f"{e.id}.npz").exists()]
    print(f"{split}: {len(events)} earthquakes to fetch", flush=True)
    totals: dict[str, int] = {}
    with ProcessPoolExecutor(workers) as pool:
        jobs = {pool.submit(one_event, e): e for e in events}
        for i, job in enumerate(as_completed(jobs), 1):
            clips, stats = job.result()
            for k, v in stats.items():
                totals[k] = totals.get(k, 0) + v
            if clips:
                _save(out / f"{jobs[job].id}.npz", clips)
            if i % 25 == 0:
                print(i, totals, flush=True)
    summary = dict(split=split, earthquakes=len(list(out.glob("*.npz"))), checks=totals, sha256=_digest(out))
    (DATA / split / "events.json").write_text(json.dumps(summary, indent=2))
    print(summary)


def noise_chunk(sensor: scedc.Sensor, t0: float, seconds: int) -> dict | None:
    try:
        raw = b"".join(
            scedc.continuous(sensor.station, sensor.location, sensor.comps[c][0], t0, t0 + seconds) for c in "ZNE"
        )
        got = cut(index(raw), sensor, t0, seconds * RATE)
    except Exception:
        return None
    if got is None or np.array_equal(got[0][0], got[0][1]) or np.ptp(got[0][0]) == 0:
        return None
    return dict(x=got[0], mask=np.packbits(got[1], axis=-1), station=sensor.station, band=sensor.band, t0=t0)


def build_noise(split: str, count: int, seconds: int = 300, seed: int = 11) -> None:
    rng = random.Random(seed)
    chans = scedc.channels()
    quakes = np.array([[e.time, e.mag] for a, b in SPLITS[split] for e in scedc.catalog(a, b, 1.5)])
    jobs = []
    while len(jobs) < count * 1.3:
        a, b = (scedc._ts(x) for x in rng.choice(SPLITS[split]))
        # Strong-motion archives start in 2019, so favour that period.
        if split == "train" and rng.random() < 0.6:
            a = scedc._ts("2019-01-15T00:00:00")
        t0 = rng.uniform(a, b)
        if t0 % 86400 > 86400 - seconds - 60:
            continue
        near = quakes[(quakes[:, 0] > t0 - 180) & (quakes[:, 0] < t0 + seconds)]
        if len(near):
            continue
        band = "HN" if t0 > scedc._ts("2019-01-15T00:00:00") and rng.random() < 0.75 else "HH"
        jobs.append((rng.choice([s for s in scedc.sensors_at(chans, t0) if s.band == band]), t0))
    out = DATA / split / "noise"
    kept: list[dict] = []
    part = 0
    with ThreadPoolExecutor(24) as pool:
        for r in pool.map(lambda j: noise_chunk(*j, seconds), jobs):
            if r:
                kept.append(r)
            if len(kept) == 50:
                _save(out / f"{part:03d}.npz", kept)
                part, kept = part + 1, []
                print(f"{split} noise: {part * 50} chunks", flush=True)
            if part * 50 >= count:
                break
    if kept and part * 50 < count:
        _save(out / f"{part:03d}.npz", kept)
    (DATA / split / "noise.json").write_text(json.dumps(dict(split=split, seconds=seconds, sha256=_digest(out)), indent=2))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["events", "noise"])
    ap.add_argument("--split", choices=list(SPLITS), required=True)
    ap.add_argument("--count", type=int, required=True)
    ap.add_argument("--workers", type=int, default=5)
    args = ap.parse_args()
    if args.what == "events":
        build_events(args.split, args.count, args.workers)
    else:
        build_noise(args.split, args.count)
