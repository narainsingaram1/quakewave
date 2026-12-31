"""Fit and test the aftershock forecast.

    python bench/aftershocks.py [catalog.csv]

The model is the one USGS uses for its public forecasts (Reasenberg and Jones 1989,
with the sequence-to-sequence spread of Page and others 2016), fitted here to
magnitude 5 and larger earthquakes worldwide:

    rate(t, M) = 10^(a + Mmain - M) * (t + c)^-p        t in days

`a` differs from one sequence to the next, so it is a bell curve rather than a number.
Counting the aftershocks so far narrows it down.

Fitted on 1980-2009. Tested on 2010-2024: a forecast one hour after each earthquake of
magnitude 6 or more, then again after a day, using only what was known at that moment.
"""

from __future__ import annotations

import csv
import io
import json
import math
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import numpy as np
import requests
from scipy.optimize import minimize
from scipy.stats import poisson
from stack import ROOT

OUT = ROOT / "web/public/data/aftershocks.json"
SMALL = 4.95  # rounds to 5.0
MAIN = 5.95
SPLIT = datetime(2010, 1, 1).timestamp() / 86400
END = datetime(2025, 1, 1).timestamp() / 86400
HOUR = 1 / 24
WINDOWS = {"day": 1, "week": 7, "month": 30}
DEPTHS = [("shallow", 0, 50), ("middle", 50, 150), ("deep", 150, 800)]
Z = np.linspace(-3.5, 3.5, 57)
W = np.exp(-Z * Z / 2) / np.exp(-Z * Z / 2).sum()


def year(y: int) -> list[str]:
    r = requests.get("https://earthquake.usgs.gov/fdsnws/event/1/query", timeout=120, params=dict(
        format="csv", starttime=f"{y}-01-01", endtime=f"{y + 1}-01-01", minmagnitude=SMALL, orderby="time-asc", eventtype="earthquake"))
    r.raise_for_status()
    return r.text.splitlines()


def catalog() -> np.ndarray:
    if len(sys.argv) > 1:
        lines = Path(sys.argv[1]).read_text().splitlines()
    else:
        with ThreadPoolExecutor(4) as pool:
            parts = list(pool.map(year, range(1980, 2026)))
        lines = [parts[0][0], *(x for p in parts for x in p[1:])]
    rows = [(datetime.fromisoformat(r["time"]).timestamp() / 86400, float(r["latitude"]), float(r["longitude"]), float(r["depth"] or 10), float(r["mag"])) for r in csv.DictReader(io.StringIO("\n".join(lines)))]
    return np.array(sorted(rows))


def zone(mag: float) -> float:
    """Aftershocks counted within this many km: the length of the fault (Wells and Coppersmith 1994) and some room for error."""
    return 20 + 10 ** (-2.44 + 0.59 * mag)


def km(lat: float, lon: float, lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    a, b = np.radians(lat), np.radians(lats)
    h = np.sin((b - a) / 2) ** 2 + np.cos(a) * np.cos(b) * np.sin(np.radians(lons - lon) / 2) ** 2
    return 2 * 6371 * np.arcsin(np.sqrt(h))


def sequences(cat: np.ndarray) -> list[dict]:
    """Every magnitude 6 or more that is not itself an aftershock of something larger. Later, larger ones do not remove it: nobody knew."""
    t, lat, lon, depth, mag = cat.T
    out = []
    for i in np.flatnonzero(mag >= MAIN):
        if t[i] > END:
            break
        lo = np.searchsorted(t, t[i] - 365)
        before = np.arange(lo, i)
        big = before[mag[before] >= mag[i]]
        if any(km(lat[j], lon[j], lat[i:i + 1], lon[i:i + 1])[0] < zone(mag[j]) for j in big):
            continue
        after = np.arange(i + 1, np.searchsorted(t, t[i] + 31))
        after = after[km(lat[i], lon[i], lat[after], lon[after]) < zone(mag[i])]
        out.append(dict(t=t[i], mag=mag[i], depth=depth[i], when=t[after] - t[i], mags=mag[after]))
    return out


def omori(t0: float | np.ndarray, t1: float | np.ndarray, p: float, c: float) -> float | np.ndarray:
    return np.log((t1 + c) / (t0 + c)) if abs(p - 1) < 1e-6 else ((t1 + c) ** (1 - p) - (t0 + c) ** (1 - p)) / (1 - p)


def fit(train: list[dict]) -> dict:
    # When aftershocks come does not depend on how many there are, so p and c are fitted first.
    times = [s["when"][(s["when"] >= HOUR) & (s["when"] <= 30)] for s in train]
    every = np.concatenate(times)

    def timing(x: np.ndarray) -> float:
        p, c = x[0], math.exp(x[1])
        return -(-p * np.log(every + c) - math.log(omori(HOUR, 30, p, c))).sum()

    best = minimize(timing, [1.0, math.log(0.05)], method="Nelder-Mead")
    p, c = best.x[0], math.exp(best.x[1])
    classes = {}
    for name, lo, hi in DEPTHS:
        some = [(s["mag"], len(n)) for s, n in zip(train, times, strict=True) if lo <= s["depth"] < hi]
        m, n = np.array(some).T

        def counts(x: np.ndarray, m: np.ndarray = m, n: np.ndarray = n) -> float:
            mean = 10 ** (x[0] + math.exp(x[1]) * Z[:, None] + m - 5) * omori(HOUR, 30, p, c)
            return -np.log((W[:, None] * poisson.pmf(n, mean)).sum(0) + 1e-300).sum()

        got = minimize(counts, [-2.5, math.log(0.4)], method="Nelder-Mead")
        classes[name] = dict(a=round(got.x[0], 3), sigma=round(math.exp(got.x[1]), 3), least=lo, sequences=len(some))
    return dict(p=round(p, 3), c=round(c, 4), classes=classes)


def forecast(model: dict, mag: float, depth: float, t0: float, t1: float, least: float, seen: tuple[int, float, float] | None = None) -> tuple[float, np.ndarray, np.ndarray]:
    """Chance of one or more, and the possible means with their weights. `seen` is (count, from, to) so far."""
    k = next(x for x in model["classes"].values() if x["least"] == next(lo for _, lo, hi in DEPTHS if lo <= max(0, depth) < hi))
    a = k["a"] + k["sigma"] * Z
    w = W
    if seen:
        n, s0, s1 = seen
        w = W * poisson.pmf(n, 10 ** (a + mag - 5) * omori(s0, s1, model["p"], model["c"]))
        w = w / w.sum()
    mean = 10 ** (a + mag - least) * omori(t0, t1, model["p"], model["c"])
    return float((w * (1 - np.exp(-mean))).sum()), mean, w


def spread(mean: np.ndarray, w: np.ndarray, n: int) -> float:
    return float((w * poisson.cdf(n, mean)).sum())


def test(model: dict, train: list[dict], unseen: list[dict]) -> dict:
    report = {}
    for start, label in ((HOUR, "hour"), (1.0, "day")):
        for name, days in WINDOWS.items():
            t0, t1 = start, start + days
            if t1 > 31:
                t1 = 31
            for least, what in ((5, "5"), (6, "6"), (None, "larger")):
                rows = []
                inside = []
                for s in unseen:
                    m = least if least else s["mag"]
                    here = (s["when"] >= t0) & (s["when"] < t1)
                    n = int((s["mags"][here] >= m - 0.05).sum())
                    seen = (int((s["when"][(s["when"] >= HOUR)] < start).sum()), HOUR, start) if start > HOUR else None
                    chance, mean, w = forecast(model, s["mag"], s["depth"], t0, t1, m, seen)
                    rows.append((chance, n > 0))
                    inside.append((spread(mean, w, n) >= 0.025) and (spread(mean, w, n - 1) <= 0.975))
                f, y = np.array(rows, float).T
                past = np.mean([((s["mags"][(s["when"] >= t0) & (s["when"] < t1)] >= (least or s["mag"]) - 0.05).any()) for s in train])
                order = np.argsort(f)
                bins = [dict(said=round(float(f[b].mean()), 4), was=round(float(y[b].mean()), 4), n=len(b)) for b in np.array_split(order, 5)]
                report[f"{label}-{name}-{what}"] = dict(
                    n=len(f), expected=round(float(f.sum()), 1), happened=int(y.sum()),
                    skill=round(1 - float(((f - y) ** 2).mean() / ((past - y) ** 2).mean()), 3), inside=round(float(np.mean(inside)), 3), bins=bins)
    return report


if __name__ == "__main__":
    found = sequences(catalog())
    train, unseen = [s for s in found if s["t"] < SPLIT], [s for s in found if s["t"] >= SPLIT]
    model = fit(train)
    report = test(model, train, unseen)
    print(len(train), "sequences to fit,", len(unseen), "to test", json.dumps(model))
    for k, v in report.items():
        print(f"{k:18} said {v['expected']:6} happened {v['happened']:4} of {v['n']}  skill {v['skill']:6}  in 95% range {v['inside']:.0%}  " + "  ".join(f"{b['said']:.0%}/{b['was']:.0%}" for b in v["bins"]))
    # A few answers for the web tests, so that the page's own copy of the model cannot drift.
    asks = [(7.0, 10, HOUR, HOUR + 7, 5, None), (6.2, 90, HOUR, HOUR + 1, 6, None), (8.0, 20, 1, 31, 8, (12, HOUR, 1)), (6.5, 400, 3, 10, 5, (0, HOUR, 3))]
    checks = [dict(mag=m, depth=d, start=a, end=b, least=x, seen=s, chance=forecast(model, m, d, a, b, x, s)[0]) for m, d, a, b, x, s in asks]
    OUT.write_text(json.dumps(dict(model=model, checks=checks, test=dict(fitted=len(train), tested=len(unseen), scores=report)), indent=1))
