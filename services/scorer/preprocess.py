"""Causal preprocessing shared by training and live scoring.

This file is the only implementation. Training imports it from here, so the two
can never drift apart; `ml/tests/test_golden.py` checks that they match.

Every filter runs forwards only. A zero-phase filter would smear the P-wave
backwards in time and make early detection look better than it is.
"""

from __future__ import annotations

import numpy as np
from scipy.signal import butter, sosfilt

RATE = 100
WINDOW = 400  # samples: 4 s
VERSION = "pre-1"

_BAND = butter(2, [1.0, 20.0], btype="bandpass", fs=RATE, output="sos").astype(np.float64)
# 0.075 Hz is the usual corner for early-warning displacement.
_DISP = butter(2, 0.075, btype="highpass", fs=RATE, output="sos").astype(np.float64)


def _remove_offset(x: np.ndarray, mask: np.ndarray, n: int = 50) -> np.ndarray:
    """Subtract the mean of the first n valid samples, then zero the gaps."""
    first = mask & (np.cumsum(mask, axis=-1) <= n)
    count = np.maximum(first.sum(-1, keepdims=True), 1)
    return np.where(mask, x - (x * first).sum(-1, keepdims=True) / count, 0.0)


def bandpass(x: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """(n, 3, t) physical units -> (n, 3, t) offset-free, 1-20 Hz."""
    return sosfilt(_BAND, _remove_offset(x.astype(np.float64), mask), axis=-1)


def normalise(y: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """One scale per window, so relative size between components survives."""
    count = np.maximum(mask.sum((-2, -1), keepdims=True), 1)
    scale = np.sqrt((y * y * mask).sum((-2, -1), keepdims=True) / count)
    return np.where(mask, y / np.maximum(scale, 1e-12), 0.0)


def preprocess(x: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Model input (n, 400, 3) float32, plus the filtered traces for timing."""
    y = bandpass(x, mask)
    return normalise(y, mask).transpose(0, 2, 1).astype(np.float32), y


def onset_aic(trace: np.ndarray, lo: int, hi: int) -> int:
    """Akaike picker: the split that best separates quiet from signal.

    It only sees samples already in the window.
    """
    seg = trace[lo:hi]
    n = len(seg)
    if n < 20:
        return lo
    k = np.arange(1, n + 1)
    c1, c2 = np.cumsum(seg), np.cumsum(seg * seg)
    var_l = np.maximum(c2 / k - (c1 / k) ** 2, 1e-30)
    kr = n - k
    with np.errstate(divide="ignore", invalid="ignore"):
        mr = (c1[-1] - c1) / kr
        var_r = np.maximum((c2[-1] - c2) / kr - mr**2, 1e-30)
    aic = k * np.log(var_l) + (kr - 1) * np.log(var_r)
    return lo + 5 + int(np.argmin(aic[5 : n - 5]))


def peak_displacement(vertical: np.ndarray, mask: np.ndarray, onset: int, acceleration: bool) -> float:
    """Peak vertical displacement after onset, in metres.

    Returns 0 when there is a gap, too little signal, or when the peak does not
    stand clear of the noise before the onset.
    """
    if onset < 40 or len(vertical) - onset < 30 or not mask.all():
        return 0.0
    x = vertical.astype(np.float64)
    x = x - x[: onset - 5].mean()
    for _ in range(2 if acceleration else 1):
        x = sosfilt(_DISP, np.cumsum(x) / RATE)
    # Integrated noise wanders further the longer it runs, so the bar rises
    # with the stretch being measured.
    growth = max(1.0, (len(x) - onset) / onset) ** 1.5
    noise = np.abs(x[: onset - 5]).max() * growth
    peak = np.abs(x[onset:] - x[onset - 1]).max()
    if peak <= max(6 * noise, 1.5e-6):
        return 0.0
    # Integrating twice turns a tiny offset into a slow drift. Drift moves far
    # without moving fast, so small readings are held to what the peak velocity
    # allows. On validation data this leaves magnitudes 4.2 and up unchanged and
    # halves the error of small ones. Truly large motion is not limited.
    if acceleration and peak < 5e-4:
        velocity = np.cumsum(sosfilt(_BAND, vertical.astype(np.float64) - vertical[: onset - 5].mean())) / RATE
        peak = min(peak, 0.2 * np.abs(velocity[onset:] - velocity[onset - 1]).max())
    return float(peak)
