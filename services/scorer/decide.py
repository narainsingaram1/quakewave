"""Turn per-sample probabilities into picks.

A window yields a pick when the newest samples say P (or S) and the switch into
that phase happened inside the window. The network says roughly when; an Akaike
picker on the filtered trace then sets the time.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from preprocess import RATE, WINDOW, onset_aic, peak_displacement

NOISE, P, S = 0, 1, 2
# Mean over the newest 0.1 s, so one odd sample cannot fire a pick.
TAIL = 10
# An onset this close to the window's start has no quiet stretch before it.
MIN_BEFORE = 40


@dataclass(frozen=True)
class Detection:
    index: int  # row in the batch
    phase: int
    onset: int  # sample in the window
    confidence: float
    peak_displacement: float
    displacement_window: float


def detections(
    prob: np.ndarray, x: np.ndarray, mask: np.ndarray, filtered: np.ndarray, acceleration: np.ndarray,
    p_threshold: float, s_threshold: float,
) -> list[Detection]:
    """prob (n, 400, 3); x and mask (n, 3, 400) in physical units."""
    out = []
    tail = prob[:, -TAIL:].mean(1)
    for phase, limit in ((P, p_threshold), (S, s_threshold)):
        for i in np.nonzero(tail[:, phase] >= limit)[0]:
            above = prob[i, :, phase] >= 0.5
            # Start of the run of high probability that reaches the end.
            quiet = np.nonzero(~above[: WINDOW - TAIL])[0]
            switch = int(quiet[-1]) + 1 if len(quiet) else 0
            if switch < MIN_BEFORE:
                continue
            # P-waves are clearest on the vertical, S-waves on the horizontals.
            # With a dead channel, use what is left.
            comps = [0] if phase == P else [1, 2]
            alive = [c for c in comps if mask[i, c].any()] or [c for c in range(3) if mask[i, c].any()]
            trace = filtered[i, alive].sum(0)
            onset = onset_aic(trace, max(0, switch - 150), min(WINDOW, switch + 30))
            if onset < MIN_BEFORE:
                continue
            # The signal starting, or resuming after a gap, is not an arrival.
            before = mask[i, alive, max(0, onset - 150) : onset]
            if before.mean() < 0.65 or not before[:, -MIN_BEFORE // 2 :].any():
                continue
            pd = peak_displacement(x[i, 0], mask[i, 0], onset, bool(acceleration[i])) if phase == P else 0.0
            out.append(
                Detection(int(i), phase, onset, float(tail[i, phase]), pd, (WINDOW - onset) / RATE if pd else 0.0)
            )
    return out
