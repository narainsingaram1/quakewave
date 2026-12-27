"""Access to the Southern California Earthquake Data Center.

Waveforms and phase picks come from the public `scedc-pds` S3 bucket. The
catalog and station metadata come from SCEDC's FDSN web services.
"""

from __future__ import annotations

import csv
import io
import time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

import requests

S3 = "https://scedc-pds.s3.us-west-2.amazonaws.com"
FDSN = "https://service.scedc.caltech.edu/fdsnws"
ROOT = Path(__file__).resolve().parents[2]
CHANNELS_CSV = ROOT / "data" / "stations" / "channels.csv"

# Southern California, the only region version 1 covers.
REGION = dict(minlatitude=32.0, maxlatitude=37.0, minlongitude=-121.0, maxlongitude=-114.0)

_session = requests.Session()
_session.headers["User-Agent"] = "quakewave/1.0"


def get(url: str, params: dict | None = None, timeout: float = 60, tries: int = 4) -> bytes:
    for attempt in range(tries):
        try:
            r = _session.get(url, params=params, timeout=timeout)
            if r.status_code in (403, 404):
                raise FileNotFoundError(url)
            r.raise_for_status()
            return r.content
        except requests.RequestException:
            if attempt == tries - 1:
                raise
            time.sleep(1.5 * 2**attempt)
    raise RuntimeError("unreachable")


@dataclass(frozen=True)
class Event:
    id: str
    time: float  # Unix seconds
    lat: float
    lon: float
    depth: float
    mag: float
    place: str = ""

    @property
    def dt(self) -> datetime:
        return datetime.fromtimestamp(self.time, UTC)

    @property
    def day_path(self) -> str:
        return self.dt.strftime("%Y/%Y_%j")


@dataclass
class PhasePick:
    station: str  # "CI.CLC"
    phase: str
    time: float
    quality: float
    distance_km: float


@dataclass
class Channel:
    station: str
    location: str
    code: str
    lat: float
    lon: float
    elevation: float
    sensitivity: float
    rate: float
    start: float
    end: float


def _ts(text: str) -> float:
    if not text:
        return float("inf")
    text = text.replace("/", "-").replace(" ", "T")[:26]
    return datetime.fromisoformat(text).replace(tzinfo=UTC).timestamp()


def catalog(start: str, end: str, min_mag: float) -> list[Event]:
    raw = get(
        f"{FDSN}/event/1/query",
        dict(starttime=start, endtime=end, minmagnitude=min_mag, format="text", **REGION),
        timeout=120,
    ).decode()
    events = []
    for line in raw.splitlines():
        cols = [c.strip() for c in line.split("|")]
        # 'eq' and 'l' keep local tectonic earthquakes and drop quarry blasts.
        if line.startswith("#") or len(cols) < 13 or cols[7] != "eq" or cols[8] != "l":
            continue
        events.append(
            Event(cols[0], _ts(cols[1]), float(cols[2]), float(cols[3]), float(cols[4]), float(cols[10]), cols[12])
        )
    return sorted(events, key=lambda e: e.time)


def phases(event: Event) -> list[PhasePick]:
    text = get(f"{S3}/event_phases/{event.day_path}/{event.id}.phase").decode()
    picks = []
    for line in text.splitlines()[1:]:
        # net sta chan loc lat lon elev phase motion onset quality dist time
        c = line.split()
        if len(c) < 13 or c[7] not in ("P", "S"):
            continue
        picks.append(PhasePick(f"{c[0]}.{c[1]}", c[7], event.time + float(c[12]), float(c[10]), float(c[11])))
    return picks


def channels(refresh: bool = False) -> dict[str, list[Channel]]:
    """Every HH and HN channel epoch, keyed by station. Cached in the repo."""
    if refresh or not CHANNELS_CSV.exists():
        raw = get(
            f"{FDSN}/station/1/query",
            dict(net="CI", cha="HN?,HH?", level="channel", format="text", **REGION),
            timeout=180,
        ).decode()
        CHANNELS_CSV.parent.mkdir(parents=True, exist_ok=True)
        with CHANNELS_CSV.open("w", newline="") as f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(["station", "location", "channel", "lat", "lon", "elevation", "sensitivity", "units", "rate", "start", "end"])
            for line in raw.splitlines():
                c = line.split("|")
                if line.startswith("#") or len(c) < 17 or not c[11] or float(c[14] or 0) != 100:
                    continue
                w.writerow([f"{c[0]}.{c[1]}", c[2].strip("- "), c[3], c[4], c[5], c[6], c[11], c[13], c[14], c[15], c[16]])
    out: dict[str, list[Channel]] = defaultdict(list)
    for r in csv.DictReader(io.StringIO(CHANNELS_CSV.read_text())):
        out[r["station"]].append(
            Channel(r["station"], r["location"], r["channel"], float(r["lat"]), float(r["lon"]),
                    float(r["elevation"]), float(r["sensitivity"]), float(r["rate"]), _ts(r["start"]), _ts(r["end"]))
        )
    return out


def sensitivity(chans: dict[str, list[Channel]], station: str, loc: str, code: str, at: float) -> Channel | None:
    for c in chans.get(station, ()):
        if c.code == code and c.location == loc and c.start <= at <= c.end:
            return c
    return None


def event_waveforms(event: Event) -> bytes:
    return get(f"{S3}/event_waveforms/{event.day_path}/{event.id}.ms", timeout=180)


def filter_records(data: bytes, bands: tuple[bytes, ...] = (b"HN", b"HH"), networks: tuple[bytes, ...] = (b"CI",)) -> bytes:
    """Keep only wanted 512-byte miniSEED records, without decoding them.

    Event files hold every channel of every network, so this cuts parsing time
    by roughly ten times.
    """
    out = bytearray()
    for i in range(0, len(data) - 47, 512):
        if data[i + 15 : i + 17] in bands and data[i + 18 : i + 20] in networks:
            out += data[i : i + 512]
    return bytes(out)


COMPONENTS = {"Z": "Z", "N": "N", "E": "E", "1": "N", "2": "E", "3": "Z"}


@dataclass
class Sensor:
    """One three-component instrument."""

    station: str
    band: str  # "HN" or "HH"
    location: str
    lat: float
    lon: float
    elevation: float
    # component letter -> (channel code, counts per physical unit)
    comps: dict[str, tuple[str, float]] = field(default_factory=dict)


def sensors_at(chans: dict[str, list[Channel]], at: float) -> list[Sensor]:
    """All complete three-component sensors operating at a moment."""
    found: dict[tuple[str, str, str], Sensor] = {}
    for station, items in chans.items():
        for c in items:
            comp = COMPONENTS.get(c.code[2])
            if comp is None or not (c.start <= at <= c.end) or c.sensitivity == 0:
                continue
            key = (station, c.code[:2], c.location)
            s = found.setdefault(key, Sensor(station, c.code[:2], c.location, c.lat, c.lon, c.elevation))
            s.comps[comp] = (c.code, c.sensitivity)
    return [s for s in found.values() if len(s.comps) == 3]


# --- continuous archive -------------------------------------------------------
# One file per channel per day, 10-30 MB. Records are in time order, so a slice
# can be found by bisecting with small range requests.


def _day_key(station: str, location: str, code: str, day: datetime) -> str:
    net, sta = station.split(".")
    return (
        f"continuous_waveforms/{day:%Y}/{day:%Y_%j}/"
        f"{net}{sta:_<5}{code}{location:_<3}{day:%Y%j}.ms"
    )


def _record_time(rec: bytes) -> float:
    year = int.from_bytes(rec[20:22], "big")
    jday = int.from_bytes(rec[22:24], "big")
    frac = int.from_bytes(rec[28:30], "big") / 1e4
    base = datetime(year, 1, 1, tzinfo=UTC).timestamp()
    return base + (jday - 1) * 86400 + rec[24] * 3600 + rec[25] * 60 + rec[26] + frac


def continuous(station: str, location: str, code: str, t0: float, t1: float) -> bytes:
    """miniSEED records covering [t0, t1], which must lie within one UTC day."""
    day = datetime.fromtimestamp(t0, UTC)
    url = f"{S3}/{_day_key(station, location, code, day)}"
    for attempt in range(4):
        head = _session.head(url, timeout=20)
        if head.status_code in (403, 404):
            raise FileNotFoundError(url)
        if head.ok:
            break
        time.sleep(1 + attempt)
    size = int(head.headers["Content-Length"])
    n = size // 512

    def fetch(first: int, last: int) -> bytes:
        for attempt in range(5):
            try:
                r = _session.get(url, headers={"Range": f"bytes={first * 512}-{last * 512 - 1}"}, timeout=60)
                if r.status_code == 206:
                    return r.content
            except requests.RequestException:
                pass
            time.sleep(0.5 * 2**attempt)
        raise OSError(f"range request failed: {url}")

    def bisect(target: float) -> int:
        """Index of the last record starting at or before target."""
        lo, hi = 0, n - 1
        tlo, thi = _record_time(fetch(0, 1)), None
        if target <= tlo:
            return 0
        thi = _record_time(fetch(hi, n))
        if target >= thi:
            return hi
        while hi - lo > 64:
            # Interpolate, but stay off the ends so the range always shrinks.
            guess = lo + int((hi - lo) * (target - tlo) / max(thi - tlo, 1e-6))
            mid = min(max(guess, lo + (hi - lo) // 20 + 1), hi - (hi - lo) // 20 - 1)
            tm = _record_time(fetch(mid, mid + 1))
            if tm <= target:
                lo, tlo = mid, tm
            else:
                hi, thi = mid, tm
        return lo

    first = bisect(t0)
    last = min(bisect(t1) + 65, n)
    data = fetch(first, last)
    keep = [data[i : i + 512] for i in range(0, len(data), 512)]
    times = [_record_time(r) for r in keep]
    begin = max((i for i, t in enumerate(times) if t <= t0), default=0)
    return b"".join(r for r, t in zip(keep[begin:], times[begin:]) if t <= t1)
