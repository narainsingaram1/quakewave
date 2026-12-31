"""Build the files behind the impact estimate: where people live, and what they depend on.

    python bench/lifelines.py people | places | lines | overview   (overview reads what the first two wrote)

People: Kontur Population (CC BY 4.0), an H3 resolution 6 grid of about 6 km cells.
Places and lines: OpenStreetMap (ODbL), through the QLever query service.
Everything is cut into 10-degree tiles so a browser loads only what is near an earthquake.
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import math
import re
import shutil
import sqlite3
import struct
import sys
import tempfile
import time
import unicodedata
import zlib
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import requests
from stack import ROOT

OUT = ROOT / "web/public/data/lifelines"
KONTUR = "https://geodata-eu-central-1-kontur-public.s3.amazonaws.com/kontur_datasets/kontur_population_20231101_r6.gpkg.gz"
QLEVER = "https://qlever.dev/api/osm-planet"
TILE = 10
DEG = 1e4  # places are stored to about 10 m

K = "https://www.openstreetmap.org/wiki/Key:"
# kind: what must match, whether it needs a name, an extra tag worth showing, metres within which one name is one place
PLACES = {
    "hospital": ('k:amenity "hospital"', True, "emergency", 500),
    "fire": ('k:amenity "fire_station"', False, None, 200),
    "station": ('k:railway "station"', True, "station", 500),
    "airport": ('k:aeroway "aerodrome" ; k:iata ?must', True, "iata", 3000),
    "bridge": ('k:man_made "bridge" ; k:wikidata ?must', True, None, 1500),
    "plant": ('k:power "plant" ; <' + K + "plant:output:electricity> ?must", True, "plant:output:electricity", 1500),
    "substation": ('k:power "substation" ; k:substation "transmission"', False, "voltage", 200),
    "refinery": ('k:industrial ?must . FILTER(?must = "refinery" || ?must = "oil_refinery" || ?must = "lng")', False, None, 1500),
    "dam": ('k:waterway "dam" ; k:wikidata ?must', True, None, 1000),
    "water": ('k:man_made "water_works"', True, None, 500),
    "data": ('k:telecom "data_center"', False, "operator", 150),
}
KINDS = list(PLACES)
MIN_MW = 50


def ask(query: str) -> list[list[str]]:
    full = f"PREFIX k: <{K}> PREFIX geo: <http://www.opengis.net/ont/geosparql#> PREFIX geof: <http://www.opengis.net/def/function/geosparql/> {query}"
    for tries in range(6):
        r = requests.get(QLEVER, timeout=280, headers={"Accept": "text/tab-separated-values"}, params=dict(query=full))
        if r.status_code != 429:
            break
        # A free public service: wait as long as it asks.
        time.sleep(float(r.headers.get("Retry-After") or 15 * (tries + 1)))
    r.raise_for_status()
    r.encoding = "utf-8"
    return list(csv.reader(io.StringIO(r.text), delimiter="\t", quoting=csv.QUOTE_NONE))[1:]


def text(v: str) -> str:
    m = re.match(r'"((?:[^"\\]|\\.)*)"', v)
    return (m[1] if m else v).replace('\\"', '"').replace("\\\\", "\\").strip()


def osm(v: str) -> str:
    kind, number = v.strip("<>").split("/")[-2:]
    return kind[0] + number


def tile(lat: float, lon: float) -> str:
    return f"{math.floor(min(lat, 89.99) / TILE)}_{math.floor(((lon + 180) % 360) / TILE) - 18}"


def fresh(folder: str) -> Path:
    path = OUT / folder
    shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True)
    return path


def people() -> None:
    """Six bytes a cell: latitude and longitude within the tile, then the logarithm of the people."""
    with tempfile.TemporaryDirectory() as tmp:
        raw = Path(tmp) / "people.gpkg"
        local = Path(sys.argv[2]) if len(sys.argv) > 2 else None
        if local is None:
            local = Path(tmp) / "people.gz"
            with requests.get(KONTUR, stream=True, timeout=60) as r, local.open("wb") as f:
                r.raise_for_status()
                shutil.copyfileobj(r.raw, f)
        with gzip.open(local) as src, raw.open("wb") as dst:
            shutil.copyfileobj(src, dst)
        db = sqlite3.connect(raw)
        # The middle of a cell's bounding box is the middle of the hexagon.
        rows = np.array(db.execute("select (r.minx+r.maxx)/2, (r.miny+r.maxy)/2, p.population, r.maxx-r.minx from population p join rtree_population_geom r on r.id = p.fid").fetchall())
    rows = rows[rows[:, 3] < 1e6]  # cells cut by the date line have no usable middle
    x, y, n = rows[:, 0], rows[:, 1], rows[:, 2]
    if np.abs(x).max() > 181:  # Web Mercator metres
        x, y = np.degrees(x / 6378137), np.degrees(2 * np.arctan(np.exp(y / 6378137)) - math.pi / 2)
    total = n.sum()
    keep = n >= 5
    x, y, n = (x[keep] + 180) % 360 - 180, y[keep], n[keep]
    path = fresh("people")
    row, col = np.floor(y / TILE).astype(int), np.floor(x / TILE).astype(int)
    size = 0
    names = []
    for a, b in sorted(set(zip(row.tolist(), col.tolist(), strict=True))):
        at = (row == a) & (col == b)
        parts = [np.round((v - lo * TILE) / TILE * 65535).astype("<u2") for v, lo in ((y[at], a), (x[at], b))]
        parts.append(np.round(np.log(n[at]) * 4000).astype("<u2"))
        data = struct.pack("<I", at.sum()) + b"".join(p.tobytes() for p in parts)
        (path / f"{a}_{b}.bin").write_bytes(data)
        names.append(f"{a}_{b}")
        size += len(data)
    index("people", names)
    print(f"{len(n):,} cells, {n.sum() / 1e9:.3f} of {total / 1e9:.3f} billion people, {len(names)} tiles, {size / 1e6:.1f} MB")


def index(part: str, tiles: list[str]) -> None:
    file = OUT / "index.json"
    old = json.loads(file.read_text()) if file.exists() else {}
    file.write_text(json.dumps(old | {part: sorted(tiles)}, separators=(",", ":"), sort_keys=True))


def megawatts(v: str) -> float:
    m = re.match(r"([\d.,]+)\s*(GW|MW|kW|W)?", v)
    if not m:
        return 0
    try:
        return float(m[1].replace(",", ".")) * {"GW": 1000, "MW": 1, "kW": 1e-3, "W": 1e-6, None: 0}[m[2]]
    except ValueError:
        return 0


def plain(s: str) -> str:
    s = "".join(c for c in unicodedata.normalize("NFKD", s.lower()) if not unicodedata.combining(c))
    return re.sub(r"\W+", " ", s).strip()


def fetch(kind: str) -> list[tuple]:
    match, named, extra, apart = PLACES[kind]
    tag = f"OPTIONAL {{ ?x <{K}{extra}> ?d }}" if extra else ""
    rows = ask(f"""SELECT DISTINCT ?x (geof:centroid(?w) AS ?c) ?n ?e {"?d" if extra else ""} WHERE {{ ?x {match} . ?x geo:hasGeometry/geo:asWKT ?w .
        OPTIONAL {{ ?x k:name ?n }} OPTIONAL {{ ?x <{K}name:en> ?e }} {tag} }}""")
    out, seen, near = [], set(), defaultdict(list)
    # Buildings and grounds before single points: they are the more careful mapping.
    for r in sorted(rows, key=lambda r: "/node/" in r[0]):
        m = re.search(r"POINT\(([-\d.]+) ([-\d.]+)\)", r[1])
        oid = osm(r[0])
        if not m or oid in seen:
            continue
        seen.add(oid)
        lon, lat = float(m[1]), float(m[2])
        name, english, detail = text(r[2]), text(r[3]), text(r[4]) if extra else ""
        name = english or name
        if named and not name:
            continue
        if kind == "plant":
            mw = megawatts(detail)
            if mw < MIN_MW:
                continue
            detail = f"{round(mw):,} MW"
        if kind == "substation":
            volts = [int(v) for v in re.findall(r"\d+", detail)]
            detail = f"{max(volts) // 1000} kV" if volts and max(volts) >= 1000 else ""
        if kind == "hospital":
            detail = "Emergency department" if detail == "yes" else ""
        if kind == "station":
            detail = {"subway": "Metro", "light_rail": "Light rail", "monorail": "Monorail"}.get(detail, "")
        # The same name close by is the same place mapped twice.
        same = plain(name) or kind
        cell = (round(lat * 20), round(lon * 20))
        twins = [p for dy in (-1, 0, 1) for dx in (-1, 0, 1) for p in near[(same, cell[0] + dy, cell[1] + dx)]]
        if any(math.hypot((p[0] - lat) * 111_195, (p[1] - lon) * 111_195 * math.cos(math.radians(lat))) < apart for p in twins):
            continue
        near[(same, *cell)].append((lat, lon))
        out.append((kind, lat, lon, name[:70], detail[:40], oid))
    print(f"{kind}: {len(rows):,} found, {len(out):,} kept", flush=True)
    return out


def places() -> None:
    with ThreadPoolExecutor(3) as pool:
        found = [p for part in pool.map(fetch, KINDS) for p in part]
    tiles = defaultdict(list)
    for p in found:
        tiles[tile(p[1], p[2])].append(p)
    path = fresh("places")
    size = 0
    for name, rows in tiles.items():
        rows.sort(key=lambda p: (KINDS.index(p[0]), p[1], p[2]))
        body = json.dumps(dict(
            kind=[KINDS.index(p[0]) for p in rows], lat=[round(p[1] * DEG) for p in rows], lon=[round(p[2] * DEG) for p in rows],
            name=[p[3] for p in rows], note=[p[4] for p in rows], osm=[p[5] for p in rows]), separators=(",", ":"), ensure_ascii=False)
        (path / f"{name}.json").write_text(body)
        size += len(body.encode())
    index("places", list(tiles))
    index("kinds", [])
    file = OUT / "index.json"
    file.write_text(json.dumps(json.loads(file.read_text()) | {"kinds": KINDS}, separators=(",", ":"), sort_keys=True))
    print(f"{len(found):,} places, {len(tiles)} tiles, {size / 1e6:.1f} MB")


def simplify(line: np.ndarray, metres: float) -> np.ndarray:
    keep = np.zeros(len(line), bool)
    keep[[0, -1]] = True
    flat = line * [math.cos(math.radians(line[:, 1].mean())), 1] * 111_195
    stack = [(0, len(line) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        d = flat[b] - flat[a]
        rel = flat[a + 1:b] - flat[a]
        length = np.hypot(*d)
        off = np.abs(rel[:, 0] * d[1] - rel[:, 1] * d[0]) / length if length else np.hypot(*rel.T)
        i = int(off.argmax())
        if off[i] > metres:
            keep[a + 1 + i] = True
            stack += [(a, a + 1 + i), (a + 1 + i, b)]
    return line[keep]


def join(ways: list[tuple[str, str, list]]) -> list[tuple[str, str, list]]:
    """Ways that meet end to end under one name become one line, up to about 25 km."""
    ends = defaultdict(set)
    for i, (_, name, pts) in enumerate(ways):
        ends[(name, pts[0])].add(i)
        ends[(name, pts[-1])].add(i)
    used, out = set(), []
    for i, (oid, name, pts) in enumerate(ways):
        if i in used:
            continue
        used.add(i)
        pts, length = list(pts), 0.0
        while length < 25:
            other = next((j for j in ends[(name, pts[-1])] if j not in used), None)
            if other is None:
                break
            used.add(other)
            more = ways[other][2]
            more = more if more[0] == pts[-1] else more[::-1]
            length += sum(math.hypot((a[1] - b[1]) * 111, (a[0] - b[0]) * 111 * math.cos(math.radians(a[1]))) for a, b in zip(more, more[1:], strict=False))
            pts += more[1:]
        out.append((oid, name, pts))
    return out


LINES = {
    "rail": '?x k:railway "rail" ; k:highspeed "yes"',
    "gas": '?x k:man_made "pipeline" ; k:substance "gas" ; k:usage "transmission"',
}


def lines() -> None:
    tiles = defaultdict(list)
    for kind, match in LINES.items():
        rows = ask(f"SELECT ?x ?w ?n ?e ?o WHERE {{ {match} ; geo:hasGeometry/geo:asWKT ?w . OPTIONAL {{ ?x k:name ?n }} OPTIONAL {{ ?x <{K}name:en> ?e }} OPTIONAL {{ ?x k:operator ?o }} }}")
        ways, seen = [], set()
        for x, w, n, e, o in rows:
            m = re.search(r"LINESTRING\(([^)]*)\)", w)
            if not m or x in seen:
                continue
            seen.add(x)
            pts = [tuple(map(float, p.split())) for p in m[1].split(",")]
            if len(pts) > 1:
                ways.append((osm(x), text(e) or text(n) or text(o), pts))
        joined = join(ways)
        kept = 0
        drawn = set()
        for oid, name, pts in joined:
            line = np.round(simplify(np.array(pts), 150) * DEG).astype(int)
            # Two tracks side by side are one railway on this map.
            key = (kind, name, *(tuple(p // 60) for p in sorted((tuple(line[0]), tuple(line[-1]))) for p in [np.array(p)]))
            if key in drawn or np.abs(line[0] - line[-1]).max() < 20:
                continue
            drawn.add(key)
            mid = line[len(line) // 2]
            tiles[tile(mid[1] / DEG, mid[0] / DEG)].append([kind, name[:70], oid, line.ravel().tolist()])
            kept += 1
        print(f"{kind}: {len(ways):,} ways, {len(joined):,} joined, {kept:,} kept", flush=True)
    path = fresh("lines")
    size = 0
    for name, rows in tiles.items():
        body = json.dumps(rows, separators=(",", ":"), ensure_ascii=False)
        (path / f"{name}.json").write_text(body)
        size += len(body.encode())
    index("lines", list(tiles))
    print(f"{len(tiles)} tiles, {size / 1e6:.1f} MB")


SHADES = ["#16414f", "#1f6b80", "#37a0bb", "#7bd4ea", "#e2f8ff"]  # as in web/lib/pins.ts
TOP = 84  # degrees; the picture is Web Mercator, like the map


def overview() -> None:
    """What the whole globe shows: one place of each kind every two degrees, and a picture of where people live."""
    pick: dict[tuple, tuple] = {}
    for file in (OUT / "places").glob("*.json"):
        t = json.loads(file.read_text())
        for i, k in enumerate(t["kind"]):
            cell = (k, t["lat"][i] // 20_000, t["lon"][i] // 20_000)
            # Prefer a place that says more about itself.
            score = (bool(t["note"][i]), bool(t["name"][i]), t["osm"][i])
            if cell not in pick or score > pick[cell][0]:
                pick[cell] = (score, [k, t["lat"][i], t["lon"][i], t["name"][i], t["note"][i], t["osm"][i]])
    rows = sorted((v[1] for v in pick.values()), key=lambda r: (r[0], r[1], r[2]))
    keys = ("kind", "lat", "lon", "name", "note", "osm")
    (OUT / "overview.json").write_text(json.dumps({k: [r[i] for r in rows] for i, k in enumerate(keys)}, separators=(",", ":"), ensure_ascii=False))

    size = 4096
    rise = lambda lat: np.log(np.tan(np.pi / 4 + np.radians(lat) / 2))  # noqa: E731
    people = np.zeros((size, size))
    for file in (OUT / "people").glob("*.bin"):
        a, b = map(int, file.stem.split("_"))
        raw = file.read_bytes()
        y, x, c = np.frombuffer(raw[4:], "<u2").reshape(3, -1).astype(float)
        lat, lon = y / 65535 * 10 + a * 10, x / 65535 * 10 + b * 10
        ok = np.abs(lat) < TOP
        row = ((rise(TOP) - rise(lat[ok])) / (2 * rise(TOP)) * size).astype(int).clip(0, size - 1)
        col = ((lon[ok] + 180) / 360 * size).astype(int).clip(0, size - 1)
        np.maximum.at(people, (row, col), np.exp(c[ok] / 4000))
    shade = np.where(people < 50, 0, np.clip(np.floor(np.log10(np.maximum(people, 1)) - 1), 0, 4) + 1).astype(np.uint8)
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))  # noqa: E731
    colors = bytes([0, 0, 0]) + b"".join(bytes.fromhex(s[1:]) for s in SHADES)
    body = zlib.compress(np.hstack([np.zeros((size, 1), np.uint8), shade]).tobytes(), 9)
    (OUT / "people.png").write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 3, 0, 0, 0)) + chunk(b"PLTE", colors) + chunk(b"tRNS", b"\0") + chunk(b"IDAT", body) + chunk(b"IEND", b""))
    print(f"{len(rows):,} places, {(OUT / 'overview.json').stat().st_size / 1e6:.1f} MB; picture {(OUT / 'people.png').stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    {"people": people, "places": places, "lines": lines, "overview": overview}[sys.argv[1]]()
