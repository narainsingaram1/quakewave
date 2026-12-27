"""Measure how hard each station really shook, to check the intensities the site predicts.

Reads the bundled replays (strong-motion records only), turns peak ground velocity
into Modified Mercalli intensity with Worden and others (2012), and writes one row
per station. The prediction itself lives in web/lib/shaking.ts; its test and the
Results page compare the two.
"""

from __future__ import annotations

import json
import math

import numpy as np
import obspy
from scipy.signal import butter, sosfiltfilt
from stack import ROOT

OUT = ROOT / "web/public/data/shaking.json"
AFTER_S = 120  # look this long after the earthquake begins


def intensity(pgv: float) -> float:
    """Worden, Gerstenberger, Rhoades and Wald (2012), velocity in cm/s."""
    x = math.log10(max(pgv, 1e-4))
    return min(10.0, max(1.0, 3.78 + 1.47 * x if x <= 0.53 else 2.89 + 3.16 * x))


def velocity(counts: np.ndarray, rate: float, sensitivity: float) -> np.ndarray:
    """Acceleration counts to ground velocity in cm/s, without slow drift."""
    acc = (counts - np.mean(counts[: int(rate * 5)])) / sensitivity * 100
    sos = butter(2, 0.1, "highpass", fs=rate, output="sos")
    return sosfiltfilt(sos, np.cumsum(sosfiltfilt(sos, acc)) / rate)


def measure(folder) -> dict:
    m = json.loads((folder / "manifest.json").read_text())
    stream = obspy.read(str(folder / "waveforms.mseed"))
    cat = m["catalog"]
    t0 = obspy.UTCDateTime(cat["time"])
    rows = []
    for st in m["stations"]:
        if st["band"] != "HN":
            continue
        net, sta = st["id"].split(".")
        peaks, quiet = [], []
        for part in "NE":
            ch = st["channels"].get(part)
            traces = stream.select(network=net, station=sta, channel=ch["code"]) if ch else []
            if len(traces) != 1:  # missing, or broken by a gap
                break
            tr = traces[0]
            v = np.abs(velocity(tr.data.astype(float), tr.stats.sampling_rate, ch["sensitivity"]))
            t = tr.times(reftime=t0)
            event, before = v[(t >= 0) & (t <= AFTER_S)], v[(t > -30) & (t < -2)]
            if not len(event) or not len(before):
                break
            peaks.append(event.max())
            quiet.append(before.max())
        # A peak that barely clears the background says nothing about the earthquake.
        if len(peaks) == 2 and max(peaks) > 3 * max(quiet):
            rows.append(dict(id=st["id"], lat=st["lat"], lon=st["lon"], mmi=round(intensity(max(peaks)), 2)))
    return dict(id=m["id"], title=m["title"], **{k: cat[k] for k in ("lat", "lon", "depthKm", "magnitude")}, stations=rows)


def main() -> None:
    quakes = [measure(f) for f in sorted((ROOT / "data/replays").iterdir()) if (f / "manifest.json").exists()]
    OUT.write_text(json.dumps(dict(quakes=quakes), separators=(",", ":")) + "\n")
    for q in quakes:
        print(q["title"], q["magnitude"], len(q["stations"]), "stations, strongest", max(s["mmi"] for s in q["stations"]))


if __name__ == "__main__":
    main()
