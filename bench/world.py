"""Build the worldwide data the site uses: open stations, past earthquakes, travel times.

    python bench/world.py stations | quakes | times | map

The four parts do not depend on each other and can run at the same time.
"""

from __future__ import annotations

import json
import math
import sys
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from datetime import UTC, datetime

import numpy as np
import requests
from stack import ROOT

OUT = ROOT / "web/public/data/world"
CENTRES = {
    "EarthScope": "https://service.iris.edu",
    "GEOFON": "https://geofon.gfz.de",
    "INGV": "https://webservices.ingv.it",
    "GeoNet": "https://service.geonet.org.nz",
    "SCEDC": "https://service.scedc.caltech.edu",
    "NCEDC": "https://service.ncedc.org",
    "ORFEUS": "https://www.orfeus-eu.org",
    "RESIF": "https://ws.resif.fr",
    "ETH": "https://eida.ethz.ch",
    "KOERI": "https://eida.koeri.boun.edu.tr",
    "NOA": "https://eida.gein.noa.gr",
    "NIEP": "https://eida-sc3.infp.ro",
}
SPACING_KM = 14  # as in the network the alert timing was measured on
NE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson"
DEPTHS = [0, 10, 20, 35, 70, 120, 200, 350, 600]
KM = [*range(0, 200, 10), *range(200, 600, 25), *range(600, 3001, 100)]


def centre(item: tuple[str, str]) -> tuple[str, list | str]:
    name, base = item
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S")
    try:
        r = requests.get(f"{base}/fdsnws/station/1/query", timeout=50,
                         params=dict(level="station", format="text", channel="HN?,HH?,BH?", starttime=now))
        r.raise_for_status()
    except requests.RequestException as e:
        return name, type(e).__name__
    rows = [x.split("|") for x in r.text.splitlines() if x and x[0] != "#"]
    return name, [(f"{x[0]}.{x[1]}", round(float(x[2]), 3), round(float(x[3]), 3)) for x in rows if not x[7] or x[7] > now]


def stations() -> None:
    found: dict[str, tuple[float, float]] = {}
    used = []
    with ThreadPoolExecutor(len(CENTRES)) as pool:
        for name, rows in pool.map(centre, CENTRES.items()):
            print(name, rows if isinstance(rows, str) else len(rows))
            if not isinstance(rows, str) and rows:
                used.append(name)
                for sid, lat, lon in rows:
                    found.setdefault(sid, (lat, lon))
    # Dense arrays would make alerts look faster than the measured timing supports.
    limit = math.cos(SPACING_KM / 6371)
    kept, units = [], np.empty((len(found), 3))
    for lat, lon in sorted(found.values()):
        a, o = math.radians(lat), math.radians(lon)
        u = np.array([math.cos(a) * math.cos(o), math.cos(a) * math.sin(o), math.sin(a)])
        if not len(kept) or (units[: len(kept)] @ u).max() < limit:
            units[len(kept)] = u
            kept.append((lat, lon))
    flat = [v for site in kept for v in site]
    (OUT / "stations.json").write_text(json.dumps(dict(asOf=datetime.now(UTC).date().isoformat(), centres=used, open=len(found), at=flat), separators=(",", ":")))
    print(len(found), "stations,", len(kept), "kept at", SPACING_KM, "km spacing")


def years(span: tuple[int, int]) -> list:
    r = requests.get("https://earthquake.usgs.gov/fdsnws/event/1/query", timeout=55, params=dict(
        format="geojson", starttime=f"{span[0]}-01-01", endtime=f"{span[1]}-01-01", minmagnitude=6, orderby="time-asc"))
    r.raise_for_status()
    return r.json()["features"]


def quakes() -> None:
    edges = [*range(1950, 2027, 11), 2027]
    with ThreadPoolExecutor(4) as pool:
        found = [f for part in pool.map(years, zip(edges, edges[1:], strict=False)) for f in part]
    rows = []
    for f in found:
        lon, lat, depth = f["geometry"]["coordinates"]
        p = f["properties"]
        if p["type"] != "earthquake" or p["mag"] is None:
            continue
        year = datetime.fromtimestamp(p["time"] / 1000, UTC).year
        rows.append([year, round(p["mag"], 1), round(lat, 2), round(lon, 2), round(max(depth or 10, 0)), p["place"] or "", *([f["id"]] if round(p["mag"], 1) >= 7 else [])])  # the id finds its ShakeMap
    (OUT / "quakes.json").write_text(json.dumps(rows, separators=(",", ":"), ensure_ascii=False))
    print(len(rows), "earthquakes of magnitude 6 or more since 1950")


def one_depth(depth: int) -> tuple[list[float], list[float]]:
    from obspy.taup import TauPyModel

    model = TauPyModel("ak135")
    p, s = [], []
    for km in KM:
        arrivals = model.get_travel_times(depth, km / 111.195, phase_list=["ttp", "tts"])
        p.append(round(min(a.time for a in arrivals if a.name[0] in "pP"), 2))
        s.append(round(min(a.time for a in arrivals if a.name[0] in "sS" and "P" not in a.name.upper().replace("S", "", 1)), 2))
    return p, s


def times() -> None:
    with ProcessPoolExecutor(3) as pool:
        got = list(pool.map(one_depth, DEPTHS))
    (OUT / "times.json").write_text(json.dumps(dict(model="ak135", km=KM, depths=DEPTHS, p=[g[0] for g in got], s=[g[1] for g in got]), separators=(",", ":")))
    for d, (p, s) in zip(DEPTHS, got, strict=True):
        i = KM.index(100)
        assert p == sorted(p) and s == sorted(s), f"times go backwards at depth {d}"
        print(f"depth {d}: 100 km P {p[i]} S {s[i]}; 1000 km P {p[KM.index(1000)]} S {s[KM.index(1000)]}")


def shape(name: str) -> list:
    r = requests.get(f"{NE}/{name}.geojson", timeout=55)
    r.raise_for_status()
    return r.json()["features"]


def base_map() -> None:
    """Coast, borders and cities from Natural Earth (public domain); plates from Bird 2003 (ODC-By)."""
    trim = lambda c: [round(c[0], 2), round(c[1], 2)] if isinstance(c[0], (int, float)) else [trim(x) for x in c]  # noqa: E731
    with ThreadPoolExecutor(3) as pool:
        land, borders, towns = pool.map(shape, ["ne_50m_land", "ne_50m_admin_0_boundary_lines_land", "ne_10m_populated_places_simple"])
    plates = requests.get("https://raw.githubusercontent.com/fraxen/tectonicplates/master/GeoJSON/PB2002_boundaries.json", timeout=55).json()["features"]
    for name, features in (("land", land), ("borders", borders), ("plates", plates)):
        slim = [dict(type="Feature", properties={}, geometry=dict(type=f["geometry"]["type"], coordinates=trim(f["geometry"]["coordinates"]))) for f in features if f["geometry"]]
        (OUT / f"{name}.json").write_text(json.dumps(dict(type="FeatureCollection", features=slim), separators=(",", ":")))
    rows = []
    for f in towns:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"][:2]
        rows.append([p["name"], p["adm0name"], round(lat, 3), round(lon, 3), int(max(p["pop_max"] or 0, 0))])
    rows.sort(key=lambda x: -x[4])
    (OUT / "cities.json").write_text(json.dumps(rows, separators=(",", ":"), ensure_ascii=False))
    print(len(rows), "cities")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    {"stations": stations, "quakes": quakes, "times": times, "map": base_map}[sys.argv[1]]()
