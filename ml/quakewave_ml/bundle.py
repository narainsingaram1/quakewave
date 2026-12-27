"""Build the fixed station network and self-contained replay bundles.

    python -m quakewave_ml.bundle network
    python -m quakewave_ml.bundle live
    python -m quakewave_ml.bundle replay 38457511 --slug ridgecrest-m71 --title "Ridgecrest"

A bundle is a folder with `waveforms.mseed` (raw counts, untouched records) and
`manifest.json` (stations, sensitivities, and the catalog's answer for scoring).
"""

from __future__ import annotations

import argparse
import json
import math
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import scedc

NETWORK = scedc.ROOT / "data" / "stations" / "network.json"
REPLAYS = scedc.ROOT / "data" / "replays"
SPACING_KM = 14
BEFORE, AFTER = 45, 120  # seconds around the origin


LIVE = scedc.ROOT / "data" / "stations" / "live.json"


def build_live() -> None:
    """The stations EarthScope streams today, with today's sensitivities."""
    listing = scedc.get("https://rtserve.earthscope.org/streams", dict(match="FDSN:CI_"), timeout=60).decode()
    offered: dict[str, set[str]] = {}
    for line in listing.splitlines():
        parts = line.split("/")[0].removeprefix("FDSN:").split("_")
        if len(parts) == 6 and parts[0] == "CI" and parts[3] + parts[4] == "HN":
            offered.setdefault(f"CI.{parts[1]}", set()).add(parts[5])
    best: dict[str, scedc.Sensor] = {}
    for s in scedc.sensors_at(scedc.channels(), time.time()):
        if s.band == "HN" and len(offered.get(s.station, ())) >= 3 and (s.station not in best or s.location < best[s.station].location):
            best[s.station] = s
    rows = [dict(id=s.station, lat=s.lat, lon=s.lon, band=s.band, channels={c: dict(code=s.comps[c][0], sensitivity=s.comps[c][1]) for c in "ZNE"}) for _, s in sorted(best.items())]
    LIVE.write_text(json.dumps(dict(stations=rows), indent=1) + "\n")
    print(f"{len(rows)} stations on the public feed")


def km(a, b) -> float:
    p = math.pi / 180
    h = (
        math.sin((b.lat - a.lat) * p / 2) ** 2
        + math.cos(a.lat * p) * math.cos(b.lat * p) * math.sin((b.lon - a.lon) * p / 2) ** 2
    )
    return 2 * 6371 * math.asin(math.sqrt(h))


def build_network() -> None:
    """Strong-motion sites that ran from July 2019 to 2024, thinned evenly.

    The same stations serve every earthquake. Choosing them per event would let
    the answer leak into the network.
    """
    chans = scedc.channels()
    moments = [scedc._ts(t) for t in ("2019-07-05T00:00:00", "2020-09-01T00:00:00", "2022-01-01T00:00:00", "2023-12-01T00:00:00")]
    alive = [{s.station: s for s in scedc.sensors_at(chans, t) if s.band == "HN"} for t in moments]
    names = sorted(set.intersection(*(set(a) for a in alive)))
    chosen: list = []
    for name in names:
        s = alive[0][name]
        if all(km(s, q) >= SPACING_KM for q in chosen):
            chosen.append(s)
    out = [dict(id=s.station, lat=round(s.lat, 4), lon=round(s.lon, 4), elevation=round(s.elevation), sensor="HN") for s in chosen]
    NETWORK.write_text(json.dumps(dict(region="socal", spacingKm=SPACING_KM, stations=out), indent=1) + "\n")
    print(f"{len(names)} candidates, {len(out)} stations chosen")


def fetch(event: scedc.Event, before: float = BEFORE, after: float = AFTER, workers: int = 24, max_km: float | None = None):
    """Raw miniSEED plus sensor metadata for every network station."""
    ids = {s["id"] for s in json.loads(NETWORK.read_text())["stations"]}
    sensors: dict[str, scedc.Sensor] = {}
    for s in scedc.sensors_at(scedc.channels(), event.time):
        if max_km and km(event, s) > max_km:
            continue
        if s.station in ids and s.band == "HN" and (s.station not in sensors or s.location < sensors[s.station].location):
            sensors[s.station] = s
    t0, t1 = event.time - before, event.time + after
    midnight = (event.time // 86400) * 86400
    t0, t1 = max(t0, midnight + 1), min(t1, midnight + 86399)
    jobs = [(s, c) for s in sensors.values() for c in "ZNE"]

    def one(job):
        s, c = job
        try:
            return job, scedc.continuous(s.station, s.location, s.comps[c][0], t0, t1)
        except (OSError, ValueError):
            return job, b""

    got: dict[str, dict[str, bytes]] = {}
    with ThreadPoolExecutor(workers) as pool:
        for (s, c), raw in pool.map(one, jobs):
            if raw:
                got.setdefault(s.station, {})[c] = raw
    full = {k: v for k, v in got.items() if len(v) == 3}
    return {k: sensors[k] for k in sorted(full)}, full, t0, t1


def write(event: scedc.Event, slug: str, title: str, out: Path, max_km: float | None = None, **kw) -> dict:
    sensors, raw, t0, t1 = fetch(event, max_km=max_km, **kw)
    truth = [dict(station=p.station, phase=p.phase, time=round(p.time, 3), distanceKm=p.distance_km)
             for p in (scedc.phases(event) if event.mag > 0 else []) if p.quality >= 0.5]
    manifest = dict(
        id=slug, title=title, eventId=event.id, place=event.place, startTime=t0, endTime=t1,
        catalog=dict(time=event.time, lat=event.lat, lon=event.lon, depthKm=event.depth, magnitude=event.mag),
        stations=[dict(id=s.station, lat=s.lat, lon=s.lon, band=s.band, location=s.location,
                       channels={c: dict(code=s.comps[c][0], sensitivity=s.comps[c][1]) for c in "ZNE"})
                  for s in sensors.values()],
        picks=truth,
        source="Southern California Earthquake Data Center (SCEDC), Caltech. doi:10.7909/C3WD3xH1",
    )
    folder = out / slug
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "waveforms.mseed").write_bytes(b"".join(raw[k][c] for k in sensors for c in "ZNE"))
    (folder / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n")
    return manifest


def find(event_id: str) -> scedc.Event:
    raw = scedc.get(f"{scedc.FDSN}/event/1/query", dict(eventid=event_id, format="text")).decode()
    for line in raw.splitlines():
        c = [x.strip() for x in line.split("|")]
        if c[0] == event_id:
            return scedc.Event(c[0], scedc._ts(c[1]), float(c[2]), float(c[3]), float(c[4]), float(c[10]), c[12])
    raise SystemExit(f"event {event_id} not found")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("network")
    sub.add_parser("live")
    r = sub.add_parser("replay")
    r.add_argument("event_id")
    r.add_argument("--slug", required=True)
    r.add_argument("--title", required=True)
    r.add_argument("--max-km", type=float, default=260)
    a = ap.parse_args()
    if a.cmd == "network":
        build_network()
    elif a.cmd == "live":
        build_live()
    else:
        m = write(find(a.event_id), a.slug, a.title, REPLAYS, a.max_km)
        size = (REPLAYS / a.slug / "waveforms.mseed").stat().st_size
        print(f"{a.slug}: {len(m['stations'])} stations, {len(m['picks'])} analyst picks, {size / 1e6:.1f} MB")
