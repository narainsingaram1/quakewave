"""Download the benchmark recordings into bench/cache. Safe to stop and rerun."""

from __future__ import annotations

import shutil
import sys
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ml"))

from quakewave_ml import bundle, scedc  # noqa: E402
from score import LISTS  # noqa: E402

HERE = Path(__file__).parent
CACHE = HERE / "cache"
MAX_KM = 300  # waves from farther away cannot matter within the replay


def one(item: dict) -> str:
    done = CACHE / item["id"]
    if (done / "manifest.json").exists():
        return f"{item['id']}: cached"
    tmp = CACHE / "partial"
    if "minutes" in item:  # quiet period, whole network
        e = scedc.Event(item["id"], item["start"], 34.5, -117.5, 0, 0, "quiet")
        m = bundle.write(e, item["id"], item["id"], tmp, None, before=0, after=item["minutes"] * 60)
    else:
        e = scedc.Event(item["id"], item["time"], item["lat"], item["lon"], item["depth"], item["mag"], item["place"])
        m = bundle.write(e, item["id"], item["id"], tmp, MAX_KM)
    shutil.move(tmp / item["id"], done)
    return f"{item['id']}: {len(m['stations'])} stations"


if __name__ == "__main__":
    lists = LISTS
    items = [x for k in ("validation", "test") for part in ("earthquakes", "quiet") for x in lists[k][part]]
    CACHE.mkdir(exist_ok=True)
    failed = []
    with ProcessPoolExecutor(4) as pool:
        jobs = {pool.submit(one, i): i["id"] for i in items}
        for n, j in enumerate(as_completed(jobs), 1):
            try:
                print(f"[{n}/{len(items)}] {j.result()}", flush=True)
            except Exception as e:
                failed.append(jobs[j])
                print(f"[{n}/{len(items)}] {jobs[j]} FAILED: {type(e).__name__}: {e}", flush=True)
    if failed:
        raise SystemExit(f"{len(failed)} downloads failed; run this again: {failed}")
