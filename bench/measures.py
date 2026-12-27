"""How picks and alerts are judged. Fixed before any test result was seen."""

from __future__ import annotations

import math

import numpy as np

QUIET_KM, QUIET_S = 100, 30  # an alert with no catalog earthquake this close is false
CITY_KM = 150  # cities this close count towards warning time
DELAYS = (1.0, 2.0, 4.0)


def km(a: dict, b: dict) -> float:
    r = math.pi / 180
    h = (math.sin((b["lat"] - a["lat"]) * r / 2) ** 2
         + math.cos(a["lat"] * r) * math.cos(b["lat"] * r) * math.sin((b["lon"] - a["lon"]) * r / 2) ** 2)
    return 2 * 6371 * math.asin(math.sqrt(h))


# --- single stations ---------------------------------------------------------


def station_outcomes(manifest: dict, picks: list[dict]) -> list[dict]:
    """For each station with an analyst P pick: what did the detector say, and when?"""
    up = {s["id"] for s in manifest["stations"]}
    by: dict[str, list[dict]] = {}
    for p in picks:
        if p["phase"] == "P":
            by.setdefault(p["station"], []).append(p)
    out = []
    for t in manifest["picks"]:
        if t["phase"] != "P" or t["station"] not in up:
            continue
        mine = sorted(by.get(t["station"], []), key=lambda p: p["end"])
        row = dict(distance=t["distanceKm"], hits={}, early=0, error=None)
        # Distinct detections well before the P-wave are false.
        last = -1e18
        for p in mine:
            if p["end"] / 1e9 < t["time"] - 0.5 and p["onset"] - last > 3e9:
                row["early"] += 1
                last = p["onset"]
        good = [p for p in mine if abs(p["onset"] / 1e9 - t["time"]) <= 1.0]
        for d in DELAYS:
            row["hits"][d] = any(p["end"] / 1e9 <= t["time"] + d for p in good)
        first = [p for p in good if p["end"] / 1e9 <= t["time"] + 2.0]
        if first:
            row["error"] = first[-1]["onset"] / 1e9 - t["time"]
        out.append(row)
    return out


def summarise_stations(rows: list[dict]) -> dict:
    n = len(rows)
    early = sum(r["early"] for r in rows)
    out: dict = dict(stations=n)
    for d in DELAYS:
        hit = sum(r["hits"][d] for r in rows)
        out[f"recall{d:g}"] = round(hit / n, 4) if n else None
        out[f"precision{d:g}"] = round(hit / (hit + early), 4) if hit + early else None
    err = np.array([r["error"] for r in rows if r["error"] is not None])
    if len(err):
        out |= dict(timingMedianAbs=round(float(np.median(np.abs(err))), 3), timingBias=round(float(np.median(err)), 3),
                    timingP90Abs=round(float(np.quantile(np.abs(err), 0.9)), 3))
    return out


def quiet_picks(picks: list[dict]) -> int:
    """Distinct P detections in a quiet recording."""
    last: dict[str, float] = {}
    n = 0
    for p in sorted(picks, key=lambda p: p["end"]):
        if p["phase"] == "P":
            if p["onset"] - last.get(p["station"], -1e18) > 3e9:
                n += 1
            last[p["station"]] = max(p["onset"], last.get(p["station"], -1e18))
    return n


# --- earthquakes ---------------------------------------------------------------


def judge(quake: dict, revisions: list[dict], catalog: list[dict], s_time, cities: list[dict], processing: float) -> dict:
    """One earthquake, one detector."""
    events: dict[str, list[dict]] = {}
    for r in revisions:
        events.setdefault(r["event"], []).append(r)
    out = dict(id=quake["id"], group=quake["group"], place=quake["place"], time=quake["time"], magnitude=quake["mag"],
               lat=quake["lat"], lon=quake["lon"], depth=quake["depth"], alerted=False, falseAlerts=0, extraAlerts=0)
    for revs in events.values():
        issued = next((r for r in revs if r["state"] == "issued"), None)
        if issued is None:
            continue
        near = [c for c in catalog if abs(c["time"] - issued["origin"]) <= QUIET_S and km(c, issued) <= QUIET_KM]
        if not near:
            out["falseAlerts"] += 1
            continue
        if abs(issued["origin"] - quake["time"]) > 5 or not any(c["id"] == quake["id"] for c in near):
            continue  # a real neighbour, such as a foreshock
        if out["alerted"]:
            out["extraAlerts"] += 1
            continue
        final = [r for r in revs if r["state"] in ("issued", "updated")][-1]
        at = issued["decided"] + processing
        out |= dict(alerted=True, alertAfter=round(at - quake["time"], 2), firstStations=issued["stations"], revisions=len(revs),
                    firstErrorKm=round(km(quake, issued), 1), finalErrorKm=round(km(quake, final), 1),
                    firstMagnitude=issued["mag"], finalMagnitude=final["mag"],
                    steps=[dict(after=round(r["decided"] + processing - quake["time"], 2), mag=r["mag"], errorKm=round(km(quake, r), 1)) for r in revs if r["state"] in ("issued", "updated")])
        near_cities = []
        for c in cities:
            d = km(quake, c)
            arrival = quake["time"] + s_time(d, quake["depth"])
            row = dict(id=c["id"], km=round(d), warning=round(arrival - at, 1))
            if c["id"] in issued["targets"]:
                row["arrivalError"] = round(issued["targets"][c["id"]] - arrival, 2)
            near_cities.append(row)
        out["cities"] = sorted(near_cities, key=lambda c: c["km"])
        close = [c["warning"] for c in near_cities if c["km"] <= CITY_KM]
        out["medianWarning"] = round(float(np.median(close)), 1) if close else None
        # Everything nearer than this had shaken before the alert existed.
        lo, hi = 0.0, 400.0
        for _ in range(40):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if quake["time"] + s_time(mid, quake["depth"]) < at else (lo, mid)
        out["blindKm"] = round(lo)
    return out


def interval(values: list[float], seed: int = 0) -> dict:
    """Median with a 95% range from resampling whole earthquakes."""
    v = np.array(values, float)
    if not len(v):
        return dict(n=0)
    rng = np.random.default_rng(seed)
    meds = np.median(v[rng.integers(0, len(v), (4000, len(v)))], axis=1)
    return dict(n=len(v), median=round(float(np.median(v)), 2), low=round(float(np.quantile(meds, 0.025)), 2), high=round(float(np.quantile(meds, 0.975)), 2),
                min=round(float(v.min()), 2), max=round(float(v.max()), 2))


def summarise_events(rows: list[dict], qualifying: float) -> dict:
    must = [r for r in rows if r["magnitude"] >= qualifying]
    hit = [r for r in must if r["alerted"]]
    return dict(
        earthquakes=len(rows), qualifying=len(must), alerted=len(hit), missed=len(must) - len(hit),
        falseAlerts=sum(r["falseAlerts"] for r in rows), extraAlerts=sum(r["extraAlerts"] for r in rows),
        alertAfter=interval([r["alertAfter"] for r in hit]),
        blindKm=interval([r["blindKm"] for r in hit]),
        cityWarning=interval([r["medianWarning"] for r in hit if r["medianWarning"] is not None]),
        firstErrorKm=interval([r["firstErrorKm"] for r in hit]), finalErrorKm=interval([r["finalErrorKm"] for r in hit]),
        firstMagnitudeError=interval([r["firstMagnitude"] - r["magnitude"] for r in hit]),
        finalMagnitudeError=interval([r["finalMagnitude"] - r["magnitude"] for r in hit]),
        arrivalError=interval([c["arrivalError"] for r in hit for c in r["cities"] if c["km"] <= CITY_KM and "arrivalError" in c]),
    )
