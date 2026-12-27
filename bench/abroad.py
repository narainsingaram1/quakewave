"""Run the unchanged system on large earthquakes outside California.

The detector, thresholds and association rules are the ones tuned in Southern
California. Only the associator's search area is lifted. The list was fixed
before any result was seen, and every earthquake on it is reported, including
those where the data could not be had.
"""

from __future__ import annotations

import io
import json
import subprocess
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from datetime import UTC, datetime

import measures as ms
import numpy as np
import obspy
import pipeline as pl
import requests

NZ, IT, GR = "https://service.geonet.org.nz", "https://webservices.ingv.it", "https://eida.gein.noa.gr"
QUAKES = [
    ("cook-strait-2013", "Cook Strait, New Zealand", NZ, "2013-07-21T05:09:30"),
    ("lake-grassmere-2013", "Lake Grassmere, New Zealand", NZ, "2013-08-16T02:31:05"),
    ("kaikoura-2016", "Kaikoura, New Zealand", NZ, "2016-11-13T11:02:56"),
    ("amatrice-2016", "Amatrice, Italy", IT, "2016-08-24T01:36:32"),
    ("visso-2016", "Visso, Italy", IT, "2016-10-26T19:18:06"),
    ("norcia-2016", "Norcia, Italy", IT, "2016-10-30T06:40:18"),
    ("samos-2020", "Samos, Greece", GR, "2020-10-30T11:51:27"),
    ("tyrnavos-2021", "Tyrnavos, Greece", GR, "2021-03-03T10:16:08"),
    ("arkalochori-2021", "Arkalochori, Crete", GR, "2021-09-27T06:17:21"),
]
BEFORE, AFTER, MAX_KM, SPACING, MOST = 45, 60, 130, 14, 36
OUT = pl.ROOT / "web/public/data/abroad.json"


def iso(t: float) -> str:
    return datetime.fromtimestamp(t, UTC).strftime("%Y-%m-%dT%H:%M:%S")


def truth(when: str) -> dict:
    t = datetime.fromisoformat(when).replace(tzinfo=UTC).timestamp()
    r = requests.get("https://earthquake.usgs.gov/fdsnws/event/1/query", timeout=30, params=dict(
        format="geojson", starttime=iso(t - 40), endtime=iso(t + 40), minmagnitude=5.5, orderby="magnitude"))
    f = r.json()["features"][0]
    lon, lat, depth = f["geometry"]["coordinates"]
    return dict(time=f["properties"]["time"] / 1000, lat=lat, lon=lon, depthKm=depth, magnitude=f["properties"]["mag"])


def fetch(q: tuple) -> str:
    slug, title, base, when = q
    folder = pl.CACHE / f"abroad-{slug}"
    if (folder / "manifest.json").exists():
        return "cached"
    cat = truth(when)
    t0, t1 = int(cat["time"]) - BEFORE, int(cat["time"]) + AFTER
    r = requests.get(f"{base}/fdsnws/station/1/query", timeout=50, params=dict(
        level="channel", format="text", channel="HN?", latitude=cat["lat"], longitude=cat["lon"], maxradius=MAX_KM / 111.2, starttime=iso(t0), endtime=iso(t1)))
    if r.status_code != 200:
        return f"no stations ({r.status_code})"
    sensors: dict[tuple, dict] = {}
    for line in r.text.splitlines():
        c = line.split("|")
        if line.startswith("#") or len(c) < 15 or not c[11]:
            continue
        part = {"1": "N", "2": "E", "3": "Z"}.get(c[3][-1], c[3][-1])
        s = sensors.setdefault((c[0], c[1], c[2]), dict(id=f"{c[0]}.{c[1]}", lat=float(c[4]), lon=float(c[5]), band="HN", location=c[2], channels={}))
        s["channels"][part] = dict(code=c[3], sensitivity=float(c[11]))
    chosen: list[dict] = []
    for s in sorted((s for s in sensors.values() if set(s["channels"]) == set("ZNE")), key=lambda s: ms.km(cat, s)):
        if len(chosen) < MOST and all(ms.km(s, o) >= SPACING for o in chosen):
            chosen.append(s)
    # Small requests side by side: some centres refuse large ones, and all answer them faster.
    def part(group: list[dict]) -> bytes:
        ask = "\n".join(f"{s['id'].replace('.', ' ')} {s['location'] or '--'} {c['code']} {iso(t0)} {iso(t1)}" for s in group for c in s["channels"].values())
        r = requests.post(f"{base}/fdsnws/dataselect/1/query", data=ask + "\n", headers={"Content-Type": "text/plain"}, timeout=40)
        codes.append(r.status_code)
        return r.content if r.status_code == 200 else b""

    codes: list[int] = []
    with ThreadPoolExecutor(6) as pool:
        raw = b"".join(pool.map(part, [chosen[i : i + 3] for i in range(0, len(chosen), 3)]))
    if not raw:
        return f"no recordings ({sorted(set(codes))})"
    stream = obspy.read(io.BytesIO(raw))
    out, have = obspy.Stream(), []
    for s in chosen:
        net, sta = s["id"].split(".")
        traces = [stream.select(network=net, station=sta, channel=s["channels"][c]["code"]) for c in "ZNE"]
        if not all(traces):
            continue
        for part, group in zip("ZNE", traces, strict=True):
            for tr in group:
                if tr.stats.sampling_rate != pl.pre.RATE:
                    step = tr.stats.sampling_rate / pl.pre.RATE
                    if step != int(step):
                        break
                    tr.data = tr.data.astype(float)
                    tr.decimate(int(step))  # its filter only looks back, like a real digitiser's
                tr.data = np.round(tr.data).astype(np.int32)
                tr.stats.channel = "HN" + part
                out.append(tr)
            s["channels"][part]["code"] = "HN" + part
        have.append(s)
    if len(have) < 4:
        return f"only {len(have)} stations with data"
    folder.mkdir(parents=True, exist_ok=True)
    out.write(str(folder / "waveforms.mseed"), format="MSEED", encoding="STEIM2", reclen=512)
    (folder / "manifest.json").write_text(json.dumps(dict(id=folder.name, title=title, startTime=t0, endTime=t1, catalog=cat, stations=have, source=base)))
    return f"{len(have)} stations"


def run(q: tuple) -> dict:
    from engine import Engine

    slug, title, *_ = q
    item = f"abroad-{slug}"
    folder = pl.CACHE / item
    m = pl.manifest(item)
    engine = Engine(threads=1)
    limits = dict(engine.thresholds)
    picks = pl.keep(pl.cached_picks(item, "model", engine.version, lambda: pl.score_model(item, engine)), limits["p"], limits["s"])
    # The associator reads its network from a data folder, so give it this one.
    (folder / "stations").mkdir(exist_ok=True)
    (folder / "stations/network.json").write_text(json.dumps(dict(stations=[{k: s[k] for k in ("id", "lat", "lon")} for s in m["stations"]])))
    (folder / "stations/live.json").write_text('{"stations":[]}')
    (folder / "targets.json").write_text('{"targets":[]}')
    (folder / "up.json").write_text(json.dumps([s["id"] for s in m["stations"]]))
    r = subprocess.run([pl.TOOL, "associate", "-anywhere", "-data", folder, "-stations", folder / "up.json"],
                       input="\n".join(json.dumps(p) for p in picks), capture_output=True, text=True, check=True)
    revs = [json.loads(x) for x in r.stdout.splitlines()]
    c = m["catalog"]
    near = sorted(ms.km(c, s) for s in m["stations"])
    row = dict(id=slug, title=title, time=c["time"], magnitude=round(c["magnitude"], 1), lat=c["lat"], lon=c["lon"], depth=c["depthKm"],
               stations=len(m["stations"]), fourthKm=round(near[3]), alerted=False, falseAlerts=0)
    first: dict[str, dict] = {}
    for x in revs:
        if x["state"] == "issued":
            first.setdefault(x["event"], x)
    for event, x in first.items():
        if x["decided"] < c["time"]:
            row["falseAlerts"] += 1
        elif abs(x["origin"] - c["time"]) <= ms.QUIET_S and ms.km(c, x) <= ms.QUIET_KM and not row["alerted"]:
            last = [y for y in revs if y["event"] == event][-1]
            row |= dict(alerted=True, alertAfter=round(x["decided"] - c["time"], 1), firstMagnitude=round(x["mag"], 1), firstErrorKm=round(ms.km(c, x), 1),
                        finalMagnitude=round(last["mag"], 1), finalErrorKm=round(ms.km(c, last), 1))
    return row


def main() -> None:
    def safely(q):
        try:
            return fetch(q)
        except (requests.RequestException, ValueError, IndexError, TypeError) as e:
            return f"failed: {type(e).__name__} {str(e)[:80]}"

    with ThreadPoolExecutor(5) as pool:
        notes = list(pool.map(safely, QUAKES))
    for q, n in zip(QUAKES, notes, strict=True):
        print(f"{q[1]:32s}{n}")
    ready = [q for q in QUAKES if (pl.CACHE / f"abroad-{q[0]}/manifest.json").exists()]
    with ProcessPoolExecutor(2) as pool:
        rows = list(pool.map(run, ready))
    missing = [dict(title=q[1], why=n) for q, n in zip(QUAKES, notes, strict=True) if q not in ready]
    OUT.write_text(json.dumps(dict(rows=rows, missing=missing), separators=(",", ":"), ensure_ascii=False) + "\n")
    for r in rows:
        print(r)


if __name__ == "__main__":
    main()
