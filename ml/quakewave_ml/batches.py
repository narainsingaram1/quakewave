"""Training windows: random cuts, realistic damage, honest labels."""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .dataset import DATA, PRE, RATE
from .shared import preprocess as pre

W = pre.WINDOW
P0 = PRE * RATE  # sample of the P arrival in every clip


class Pool:
    """Clips and noise for one split, held in memory."""

    def __init__(self, split: str, root: Path = DATA):
        keys = ("x", "mask", "band", "s", "s_due", "dist", "mag", "event", "station")
        parts: dict[str, list] = {k: [] for k in keys}
        for f in sorted((root / split / "events").glob("*.npz")):
            with np.load(f) as z:
                for k in keys:
                    parts[k].append(z[k])
        for k in keys:
            setattr(self, k, np.concatenate(parts[k]))
        self.mask = np.unpackbits(self.mask, axis=-1, count=self.x.shape[-1]).astype(bool)
        nx, nm, nb = [], [], []
        for f in sorted((root / split / "noise").glob("*.npz")):
            with np.load(f) as z:
                nx.append(z["x"])
                nm.append(np.unpackbits(z["mask"], axis=-1, count=z["x"].shape[-1]).astype(bool))
                nb.append(z["band"])
        self.nx, self.nm, self.nband = np.concatenate(nx), np.concatenate(nm), np.concatenate(nb)
        # (chunk, start) of noise windows the model got wrong; filled by mining.
        self.hard = np.zeros((0, 2), int)


def _take(src: np.ndarray, rows: np.ndarray, starts: np.ndarray, n: int = W) -> np.ndarray:
    idx = starts[:, None] + np.arange(n)
    return np.stack([src[r][:, i] for r, i in zip(rows, idx)])


def make_batch(pool: Pool, rng: np.random.Generator, n: int, noise_share: float = 0.45):
    k = int(n * (1 - noise_share))
    # --- earthquakes: choose where the P-wave falls in the window
    rows = rng.integers(len(pool.x), size=k)
    kind = rng.random(k)
    after = np.where(kind < 0.6, rng.uniform(10, 380, k), rng.uniform(-150, 900, k)).astype(int)
    end = np.clip(P0 + after, W, pool.x.shape[-1])
    x = _take(pool.x, rows, end - W)
    m = _take(pool.mask, rows, end - W)
    t = (end - W)[:, None] + np.arange(W)
    s = pool.s[rows][:, None]
    due = pool.s_due[rows][:, None]
    has_s = s > 0
    label = np.where(t >= P0, 1, 0)
    label = np.where(has_s & (t >= s), 2, label)
    weight = np.ones((k, W), np.float32)
    # Nobody marked the S-wave: stop trusting the label shortly before it is due.
    weight[(~has_s) & (t > P0 + 0.85 * (due - P0))] = 0
    weight[has_s & (t > s + 800)] = 0
    # The very first samples of a P-wave look like noise.
    weight[(t >= P0) & (t < P0 + 15)] = 0.2
    # --- quiet recordings
    q = n - k
    nr = rng.integers(len(pool.nx), size=q)
    ns = rng.integers(0, pool.nx.shape[-1] - W, size=q)
    if len(pool.hard):
        pick = pool.hard[rng.integers(len(pool.hard), size=q // 3)]
        nr[: len(pick)] = pick[:, 0]
        ns[: len(pick)] = np.clip(pick[:, 1] + rng.integers(-60, 60, len(pick)), 0, pool.nx.shape[-1] - W)
    qx, qm = _take(pool.nx, nr, ns), _take(pool.nm, nr, ns)

    # Bury some earthquakes in recorded noise from another place and time.
    bury = np.nonzero(rng.random(k) < 0.35)[0]
    if len(bury):
        br = rng.integers(len(pool.nx), size=len(bury))
        bx = _take(pool.nx, br, rng.integers(0, pool.nx.shape[-1] - W, size=len(bury)))
        bx = bx - bx.mean(-1, keepdims=True)
        ref = np.abs(x[bury] - x[bury].mean(-1, keepdims=True)).max((-2, -1), keepdims=True)
        bx *= ref / (bx.std((-2, -1), keepdims=True) + 1e-20) * 10 ** rng.uniform(-2.5, -0.9, (len(bury), 1, 1))
        x[bury] += bx.astype(np.float32)

    x = np.concatenate([x, qx])
    m = np.concatenate([m, qm])
    label = np.concatenate([label, np.zeros((q, W), int)])
    weight = np.concatenate([weight, np.ones((q, W), np.float32)])
    damage(x, m, rng)
    inp, _ = pre.preprocess(x, m)
    # The newest samples decide what happens live.
    weight[:, -100:] *= 2
    weight[:, :40] *= 0.3
    order = rng.permutation(n)
    return inp[order], label[order].astype(np.int32), weight[order]


def damage(x: np.ndarray, m: np.ndarray, rng: np.random.Generator) -> None:
    """Faults real stations have. The same mix hits quakes and noise alike."""
    n = len(x)
    for i in np.nonzero(rng.random(n) < 0.06)[0]:  # gap
        a = rng.integers(0, W - 20)
        m[i, :, a : a + rng.integers(10, 150)] = False
    for i in np.nonzero(rng.random(n) < 0.05)[0]:  # dead component
        m[i, rng.integers(0, 3)] = False
    for i in np.nonzero(rng.random(n) < 0.05)[0]:  # clipped sensor
        c = x[i] - x[i].mean(-1, keepdims=True)
        lim = np.abs(c).max() * rng.uniform(0.2, 0.8)
        x[i] = np.clip(c, -lim, lim)
    for i in np.nonzero(rng.random(n) < 0.04)[0]:  # electronic spike or step
        c = rng.integers(0, 3)
        a = rng.integers(0, W - 5)
        jump = x[i, c].std() * rng.uniform(5, 60) * rng.choice([-1, 1])
        if rng.random() < 0.5:
            x[i, c, a : a + rng.integers(1, 4)] += jump
        else:
            x[i, c, a:] += jump
