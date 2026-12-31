"""Compare people exposed, as QuakeWave estimates it, with what USGS PAGER published.

PAGER uses a full ShakeMap: recorded shaking, soil and the length of the fault.
QuakeWave has only size, depth and position, so this measures what that costs.
The earthquakes were listed before any result was seen.
"""

from __future__ import annotations

import json
import math
import struct
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

import numpy as np
import requests
from stack import ROOT

DATA = ROOT / "web/public/data"
API = "https://earthquake.usgs.gov/fdsnws/event/1/query"
EVENTS = [
    ("Northridge, USA", "1994-01-17", 34.2, -118.5, 6.5), ("Kobe, Japan", "1995-01-16", 34.6, 135.0, 6.7),
    ("Christchurch, New Zealand", "2011-02-21", -43.6, 172.7, 6.0), ("Tohoku, Japan", "2011-03-11", 38.3, 142.4, 9.0),
    ("Gorkha, Nepal", "2015-04-25", 28.2, 84.7, 7.7), ("Kumamoto, Japan", "2016-04-15", 32.8, 130.8, 6.9),
    ("Amatrice, Italy", "2016-08-24", 42.7, 13.2, 6.0), ("Puebla, Mexico", "2017-09-19", 18.5, -98.4, 7.0),
    ("Ridgecrest, USA", "2019-07-06", 35.8, -117.6, 7.0), ("Samos, Greece", "2020-10-30", 37.9, 26.8, 6.9),
    ("Nippes, Haiti", "2021-08-14", 18.4, -73.5, 7.1), ("Kahramanmaras, Turkey", "2023-02-06", 37.2, 37.0, 7.7),
    ("Al Haouz, Morocco", "2023-09-08", 31.1, -8.4, 6.7), ("Noto, Japan", "2024-01-01", 37.5, 137.2, 7.4),
]


def get(url: str, **params: object) -> dict:
    r = requests.get(url, params=params, timeout=50)
    r.raise_for_status()
    return r.json()


def published(event: tuple) -> dict | str:
    name, day, lat, lon, mag = event
    start = date.fromisoformat(day)
    found = get(API, format="geojson", starttime=start, endtime=start + timedelta(2), latitude=lat, longitude=lon, maxradiuskm=120, minmagnitude=mag, orderby="magnitude")["features"]
    if not found:
        return f"{name}: not found"
    e = get(API, format="geojson", eventid=found[0]["id"])
    pager = e["properties"]["products"].get("losspager", [])
    contents = pager[0]["contents"] if pager else {}
    if file := contents.get("json/exposures.json"):
        p = get(file["url"])["population_exposure"]
        at = dict(zip(p["mmi"], p["aggregated_exposure"], strict=True))
    elif file := contents.get("pager.xml"):
        tree = ET.fromstring(requests.get(file["url"], timeout=50).content)
        at = {float(x.get("dmin")) + 0.5: float(x.get("exposure")) for x in tree.iter("exposure") if x.get("dmin")}
    else:
        return f"{name}: no PAGER exposure"
    grid = e["properties"]["products"].get("shakemap", [{}])[0].get("contents", {}).get("download/coverage_mmi_medium_res.covjson")
    lon, lat, depth = e["geometry"]["coordinates"]
    over = lambda least: round(sum(n for m, n in at.items() if m >= least))  # noqa: E731
    return dict(name=name, year=start.year, id=e["id"], lat=round(lat, 3), lon=round(lon, 3), depth=round(depth, 1), mag=round(e["properties"]["mag"], 1), usgs=dict(strong=over(6), severe=over(8)), grid=grid and get(grid["url"]))


def intensity(mag: float, km: np.ndarray, depth: float) -> np.ndarray:
    """The same formula as web/lib/shaking.ts; a web test checks that the two agree."""
    r = np.hypot(km, depth)
    near = -0.209 + 2.042 * math.exp(mag - 5)
    far = np.where(r > 50, 0.078 * np.log(np.maximum(r, 50) / 50), 0)
    return np.clip(2.085 + 1.428 * mag - 1.402 * np.log(np.hypot(r, near)) + far, 1, 10)


def ours(q: dict) -> dict:
    """People at Strong or more, and Severe or more: from the formula, and from the ShakeMap where there is one."""
    total = dict(strong=0.0, severe=0.0)
    mapped = dict(strong=0.0, severe=0.0)
    if q["grid"]:
        axes, values = q["grid"]["domain"]["axes"], q["grid"]["ranges"]["MMI"]
        level = np.array([1 if v is None else v for v in values["values"]], float).reshape(values["shape"])
        ax, ay = axes["x"], axes["y"]
    for file in (DATA / "lifelines/people").glob("*.bin"):
        a, b = map(int, file.stem.split("_"))
        if abs(a * 10 + 5 - q["lat"]) > 20 or abs((b * 10 + 5 - q["lon"] + 180) % 360 - 180) > 40:
            continue
        raw = file.read_bytes()
        n = struct.unpack("<I", raw[:4])[0]
        y, x, c = np.frombuffer(raw[4:], "<u2").reshape(3, n).astype(float)
        y, x = y / 65535 * 10 + a * 10, x / 65535 * 10 + b * 10
        lat, lon = np.radians(y), np.radians(x)
        p, o = math.radians(q["lat"]), math.radians(q["lon"])
        h = np.sin((lat - p) / 2) ** 2 + np.cos(lat) * math.cos(p) * np.sin((lon - o) / 2) ** 2
        mmi = intensity(q["mag"], 2 * 6371 * np.arcsin(np.sqrt(h)), q["depth"])
        people = np.exp(c / 4000)
        total["strong"] += people[mmi >= 5.5].sum()
        total["severe"] += people[mmi >= 7.5].sum()
        if q["grid"]:
            i = np.round((x - ax["start"]) / (ax["stop"] - ax["start"]) * (ax["num"] - 1)).astype(int)
            j = np.round((y - ay["start"]) / (ay["stop"] - ay["start"]) * (ay["num"] - 1)).astype(int)
            inside = (i >= 0) & (i < ax["num"]) & (j >= 0) & (j < ay["num"])
            seen = level[j[inside], i[inside]]
            mapped["strong"] += people[inside][seen >= 5.5].sum()
            mapped["severe"] += people[inside][seen >= 7.5].sum()
    done = lambda t: {k: round(v) for k, v in t.items()}  # noqa: E731
    return dict(formula=done(total), shakemap=done(mapped) if q["grid"] else None)


def ratio(t: dict | None, u: dict) -> str:
    return f"{t['strong'] / max(1, u['strong']):5.2f}" if t else "    -"


if __name__ == "__main__":
    with ThreadPoolExecutor(5) as pool:
        got = list(pool.map(published, EVENTS))
    rows = [{k: v for k, v in q.items() if k != "grid"} | ours(q) for q in got if isinstance(q, dict)]
    (DATA / "exposure.json").write_text(json.dumps(dict(quakes=rows, missing=[q for q in got if isinstance(q, str)]), indent=1))
    print(*[q for q in got if isinstance(q, str)], sep="\n")
    for q in rows:
        u, f, m = q["usgs"], q["formula"], q["shakemap"]
        print(f"{q['name']:26} M{q['mag']} {q['depth']:>5} km  Strong+ USGS {u['strong']:>11,}  formula x{ratio(f, u)}  ShakeMap x{ratio(m, u)}   Severe+ {u['severe']:>10,} {f['severe']:>10,} {m['severe'] if m else 0:>10,}")
