"""Regenerate the full benchmark report with one command: `make benchmark`.

Reads the scored recordings, applies the frozen thresholds and rules, and writes
data/benchmark/results.json (used by the dashboard and the database) and
docs/benchmark.md.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import measures as ms
import numpy as np
import pipeline as pl
from score import LISTS, QUICK, STA_LTA
from tune import CARD, LIMIT, false_rate

sys.path.insert(0, str(pl.ROOT / "ml"))
from quakewave_ml import scedc  # noqa: E402

HERE = Path(__file__).parent
OUT = pl.ROOT / "data" / "benchmark"
PROCESSING = HERE / "processing.json"  # measured on the running system


def travel_time():
    t = json.loads((pl.ROOT / "web/public/data/traveltimes.json").read_text())
    depths = sorted(t["p"], key=float)
    grid = np.arange(len(t["p"][depths[0]])) * t["stepKm"]

    def s(km: float, depth: float) -> float:
        z = np.array([float(d) for d in depths])
        col = [float(np.interp(km, grid, t["p"][d])) for d in depths]
        return float(np.interp(depth, z, col)) * t["vpvs"]

    return s


def catalog_near(when: float) -> list[dict]:
    cache = pl.CACHE / "catalog.json"
    store = json.loads(cache.read_text()) if cache.exists() else {}
    key = str(round(when))
    if key not in store:
        from datetime import UTC, datetime

        def iso(x: float) -> str:
            return datetime.fromtimestamp(x, UTC).strftime("%Y-%m-%dT%H:%M:%S")

        store[key] = [dict(id=e.id, time=e.time, lat=e.lat, lon=e.lon, mag=e.mag) for e in scedc.catalog(iso(when - 90), iso(when + 1300), 0.5)]
        cache.write_text(json.dumps(store))
    return store[key]


def by_group(quakes: list[dict], stations: dict[str, list[dict]]) -> dict:
    def part(rows):
        return ms.summarise_stations(rows)

    mags = {q["id"]: q["mag"] for q in quakes}
    all_rows = [(mags[i], r) for i, rs in stations.items() for r in rs]
    return dict(
        magnitude={label: part([r for m, r in all_rows if a <= m < b]) for label, a, b in (("3.0 to 3.9", 0, 4), ("4.0 to 4.4", 4, 4.5), ("4.5 and up", 4.5, 10))},
        distance={label: part([r for _, r in all_rows if a <= r["distance"] < b]) for label, a, b in (("under 50 km", 0, 50), ("50 to 100 km", 50, 100), ("100 to 200 km", 100, 200), ("over 200 km", 200, 999))},
    )


def showcase(card: dict, cities: list[dict], s_time, processing: float) -> list[dict]:
    """The bundled replays, judged the same way but reported apart.

    They were chosen because they are interesting, not by the benchmark's rules.
    """
    from fast import FastEngine

    out = []
    for f in sorted((pl.ROOT / "data/replays").glob("*/manifest.json")):
        item = f.parent.name
        if not (pl.CACHE / item).exists():
            (pl.CACHE / item).symlink_to(f.parent)
        m = json.loads(f.read_text())
        c = m["catalog"]
        quake = dict(id=m["eventId"], group="replay", place=m["title"], time=c["time"], lat=c["lat"], lon=c["lon"], depth=c["depthKm"], mag=c["magnitude"])
        # Written next to the benchmark cache, not into the bundle.
        store = pl.CACHE / f"showcase-{item}-{card['version']}-{pl.SIZES}.json"
        if not store.exists():
            store.write_text(json.dumps(pl.score_model(item, FastEngine(threads=1))))
        picks = pl.keep(json.loads(store.read_text()), card["thresholds"]["p"], card["thresholds"]["s"])
        out.append(ms.judge(quake, pl.associate(item, picks), catalog_near(c["time"]), s_time, cities, processing))
    return sorted(out, key=lambda e: -e["magnitude"])


def main() -> None:
    card = json.loads(CARD.read_text())
    if "tuning" not in card:
        raise SystemExit("run bench/tune.py first")
    processing = json.loads(PROCESSING.read_text())["alertSeconds"] if PROCESSING.exists() else 0.25
    test = LISTS["test"]
    cities = json.loads((pl.ROOT / "data/targets.json").read_text())["targets"]
    s_time = travel_time()
    limits = dict(model=(card["version"], card["thresholds"]["p"], card["thresholds"]["s"]), stalta=(STA_LTA, card["tuning"]["validation"]["stalta"]["threshold"], 9e9))
    detectors = {}
    for name, (version, p, s) in limits.items():
        rows, stations, quiet, quiet_alerts = [], {}, [], []
        for q in test["earthquakes"]:
            m = pl.manifest(q["id"])
            picks = pl.keep(pl.cached_picks(q["id"], name, version, lambda: sys.exit("run bench/score.py first")), p, s)
            stations[q["id"]] = ms.station_outcomes(m, picks)
            rows.append(ms.judge(q, pl.associate(q["id"], picks), catalog_near(q["time"]), s_time, cities, processing))
        for q in test["quiet"]:
            m = pl.manifest(q["id"])
            picks = pl.keep(pl.cached_picks(q["id"], name, version, lambda: sys.exit("run bench/score.py first")), p, s)
            quiet.append((m, picks))
            issued = [r for r in pl.associate(q["id"], picks) if r["state"] == "issued"]
            near = catalog_near(q["start"])
            quiet_alerts.append(sum(not any(abs(c["time"] - r["origin"]) <= ms.QUIET_S and ms.km(c, r) <= ms.QUIET_KM for c in near) for r in issued))
        hours = sum(q["minutes"] for q in test["quiet"]) / 60
        summary = ms.summarise_events(rows, LISTS["qualifyingMagnitude"])
        summary["quietHours"] = round(hours, 2)
        summary["quietFalseAlerts"] = sum(quiet_alerts)
        issued = summary["falseAlerts"] + summary["quietFalseAlerts"] + sum(r["alerted"] for r in rows)
        summary["falseAlertRate"] = round((summary["falseAlerts"] + summary["quietFalseAlerts"]) / max(1, issued), 4)
        summary["missedRate"] = round(summary["missed"] / summary["qualifying"], 4)
        detectors[name] = dict(
            label="QuakeWave model" if name == "model" else "STA/LTA", version=version, threshold=p, summary=summary,
            stations=ms.summarise_stations([r for rs in stations.values() for r in rs]) | dict(falsePicksPerStationDay=round(false_rate(quiet, p), 1)),
            breakdown=by_group(test["earthquakes"], stations), earthquakes=rows,
        )
        print(name, json.dumps(summary), json.dumps(detectors[name]["stations"]), sep="\n  ")
    a, b = detectors["model"]["stations"], detectors["stalta"]["stations"]
    promotion = [
        dict(rule="Beats STA/LTA two seconds after the P-wave arrives", value=f"{a['recall2']:.1%} against {b['recall2']:.1%} of arrivals found", passed=a["recall2"] > b["recall2"]),
        dict(rule=f"At most {LIMIT:g} false picks per station per day on quiet data", value=f"{a['falsePicksPerStationDay']:g} per station per day", passed=a["falsePicksPerStationDay"] <= LIMIT),
        dict(rule="ONNX output matches TensorFlow within 0.0001", value=f"largest difference {card['onnx_max_difference']:.1e}", passed=card["onnx_max_difference"] <= 1e-4),
    ]
    extra = {k: json.loads((HERE / f"{k}.json").read_text()) for k in ("phasenet", "clips", "faults", "system") if (HERE / f"{k}.json").exists()}
    listing = hashlib.sha256((HERE / "earthquakes.json").read_bytes()).hexdigest()[:12]
    result = dict(id=f"{card['version']}-{listing}{'-quick' if QUICK else ''}", quick=QUICK, model=card["version"], code=card["code"], listHash=listing, rules=LISTS["rules"], qualifyingMagnitude=LISTS["qualifyingMagnitude"],
                  cityKm=ms.CITY_KM, processingSeconds=processing, falseRule=dict(km=ms.QUIET_KM, seconds=ms.QUIET_S), promotion=promotion, detectors=detectors, showcase=showcase(card, cities, s_time, processing), **extra)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "results.json").write_text(json.dumps(result, separators=(",", ":")) + "\n")
    (pl.ROOT / "web/public/data/benchmark.json").write_text(json.dumps(result, separators=(",", ":")) + "\n")
    from report import readme, write

    write(result, pl.ROOT / "docs" / "benchmark.md")
    readme(result, pl.ROOT / "README.md")
    print("\n".join(f"{'PASS' if p['passed'] else 'FAIL'}  {p['rule']}: {p['value']}" for p in promotion))


if __name__ == "__main__":
    main()
