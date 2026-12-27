"""Build the map assets in web/public/map from open data.

    ml/.venv/bin/python web/scripts/build_map.py <cache-dir>

Terrain: AWS Terrain Tiles (public domain sources, Mapzen/Tilezen).
Coast, borders and roads: Natural Earth (public domain).
Faults: GEM Global Active Faults (CC BY-SA 4.0).
"""

import json
import math
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

BOX = (-122.6, 31.2, -112.9, 38.2)  # west, south, east, north
OUT = Path(__file__).resolve().parents[1] / "public" / "map"
CACHE = Path(sys.argv[1])
NE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson"
FILES = {
    "land.json": f"{NE}/ne_10m_land.geojson",
    "states.json": f"{NE}/ne_10m_admin_1_states_provinces_lines.geojson",
    "borders.json": f"{NE}/ne_10m_admin_0_boundary_lines_land.geojson",
    "roads.json": f"{NE}/ne_10m_roads.geojson",
    "faults.json": "https://raw.githubusercontent.com/GEMScienceTools/gem-global-active-faults/master/geojson/gem_active_faults_harmonized.geojson",
}


def get(url: str) -> bytes:
    r = requests.get(url, timeout=120)
    r.raise_for_status()
    return r.content


def cached(name: str) -> dict:
    f = CACHE / name
    if not f.exists():
        f.write_bytes(get(FILES[name]))
    return json.loads(f.read_text())


def inside(p) -> bool:
    return BOX[0] <= p[0] <= BOX[2] and BOX[1] <= p[1] <= BOX[3]


def simplify(line, tol=0.004):
    """Douglas-Peucker."""
    if len(line) < 3:
        return line
    (x1, y1), (x2, y2) = line[0][:2], line[-1][:2]
    n = math.hypot(x2 - x1, y2 - y1) or 1e-12
    d = [abs((x2 - x1) * (y1 - p[1]) - (x1 - p[0]) * (y2 - y1)) / n for p in line[1:-1]]
    i = max(range(len(d)), key=d.__getitem__)
    if d[i] <= tol:
        return [line[0], line[-1]]
    return simplify(line[: i + 2], tol)[:-1] + simplify(line[i + 1 :], tol)


def lines(geo: dict, keep=lambda p: True, tol=0.004) -> list:
    out = []
    for f in geo["features"]:
        g = f["geometry"]
        if not g or not keep(f["properties"]):
            continue
        parts = g["coordinates"] if g["type"] == "MultiLineString" else [g["coordinates"]]
        for part in parts:
            run = []
            for p in part:
                if inside(p):
                    run.append([round(p[0], 4), round(p[1], 4)])
                elif run:
                    out.append(run)
                    run = []
            if run:
                out.append(run)
    return [simplify(x, tol) for x in out if len(x) > 1]


def clip_ring(ring):
    """Sutherland-Hodgman against the box."""
    for axis, limit, sign in ((0, BOX[0], 1), (0, BOX[2], -1), (1, BOX[1], 1), (1, BOX[3], -1)):
        out = []
        for a, b in zip(ring, ring[1:] + ring[:1]):
            ina, inb = sign * (a[axis] - limit) >= 0, sign * (b[axis] - limit) >= 0
            if ina:
                out.append(a)
            if ina != inb:
                t = (limit - a[axis]) / (b[axis] - a[axis])
                out.append([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
        ring = out
        if not ring:
            return []
    return ring


def feature(kind: str, coords) -> dict:
    return dict(type="FeatureCollection", features=[dict(type="Feature", properties={}, geometry=dict(type=kind, coordinates=coords))])


def tile(z: int, x: int, y: int) -> int:
    f = OUT / "terrain" / str(z) / str(x) / f"{y}.png"
    if not f.exists():
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(get(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"))
    return f.stat().st_size


def main() -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(5) as ex:
        geo = dict(zip(FILES, ex.map(cached, FILES)))
    polys = []
    for f in geo["land.json"]["features"]:
        g = f["geometry"]
        for poly in g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]:
            r = clip_ring([list(p[:2]) for p in poly[0][:-1]])
            if len(r) > 3:
                half = len(r) // 2  # a closed ring has no baseline to simplify against
                r = simplify(r[: half + 1], 0.002)[:-1] + simplify(r[half:] + r[:1], 0.002)
                polys.append([[[round(a, 4), round(b, 4)] for a, b in r]])
    write = lambda n, d: (OUT / n).write_text(json.dumps(d, separators=(",", ":")))  # noqa: E731
    # The sea is the box with the land cut out of it.
    w, so, e, n = -140, 20, -95, 50
    write("sea.json", feature("Polygon", [[[w, so], [e, so], [e, n], [w, n], [w, so]]] + [p[0] for p in polys]))
    write("borders.json", feature("MultiLineString", lines(geo["states.json"], tol=0.003) + lines(geo["borders.json"], tol=0.003)))
    write("roads.json", feature("MultiLineString", lines(geo["roads.json"], lambda p: p.get("type") == "Major Highway")))
    write("faults.json", feature("MultiLineString", lines(geo["faults.json"])))
    jobs = []
    for z in range(5, 9):
        n = 2**z
        fx = lambda lon: int((lon + 180) / 360 * n)  # noqa: B023, E731
        fy = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)  # noqa: B023, E731
        jobs += [(z, x, y) for x in range(fx(BOX[0]), fx(BOX[2]) + 1) for y in range(fy(BOX[3]), fy(BOX[1]) + 1)]
    with ThreadPoolExecutor(16) as ex:
        size = sum(ex.map(lambda j: tile(*j), jobs))
    print(f"{len(jobs)} terrain tiles, {size / 1e6:.1f} MB")
    for f in sorted(OUT.glob("*.json")):
        print(f.name, f"{f.stat().st_size / 1e3:.0f} kB")


main()
