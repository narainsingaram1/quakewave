"""Write the reference for services/internal/mseed using ObsPy."""

import hashlib
import json

import numpy as np
import obspy
from quakewave_ml.scedc import ROOT

out = {}
stream = obspy.read(str(ROOT / "data/replays/ridgecrest-m71/waveforms.mseed"))
groups = {}
for tr in stream:
    groups.setdefault(f"{tr.stats.station}.{tr.stats.channel}", []).append(tr.data)
for key in sorted(groups)[::20]:
    data = np.concatenate(groups[key]).astype("<i4")
    out[key] = dict(samples=len(data), sha256=hashlib.sha256(data.tobytes()).hexdigest())
(ROOT / "services/internal/mseed/testdata/golden.json").write_text(json.dumps(out, indent=1) + "\n")
