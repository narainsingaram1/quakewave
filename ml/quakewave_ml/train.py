"""Train, calibrate and export the detector.

    python -m quakewave_ml.train --epochs 24 --steps 300

Everything needed to reproduce the run (data hashes, code version, settings,
seed) is logged to MLflow and written next to the exported model.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor

os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")

import keras
import numpy as np
import tensorflow as tf

from . import model as net
from .batches import Pool, W, make_batch
from .dataset import DATA
from .scedc import ROOT
from .shared import preprocess as pre
from .splits import check_no_overlap

OUT = ROOT / "services" / "scorer" / "models"


def git_version() -> str:
    r = subprocess.run(["git", "describe", "--always", "--dirty"], cwd=ROOT, capture_output=True, text=True)
    return r.stdout.strip() or "uncommitted"


def code_hash() -> str:
    h = hashlib.sha256()
    for f in sorted((ROOT / "ml" / "quakewave_ml").glob("*.py")) + [ROOT / "services" / "scorer" / "preprocess.py"]:
        h.update(f.read_bytes())
    return h.hexdigest()[:12]


def batches(pool: Pool, seed: int, steps: int, size: int, workers: int = 4):
    """Yield batches in a fixed order, prepared ahead by a few threads."""
    seeds = np.random.SeedSequence(seed).spawn(steps)
    with ThreadPoolExecutor(workers) as ex:
        window = [ex.submit(make_batch, pool, np.random.default_rng(s), size) for s in seeds[: 2 * workers]]
        for i in range(steps):
            yield window[i % len(window)].result()
            j = i + len(window)
            if j < steps:
                window[i % len(window)] = ex.submit(make_batch, pool, np.random.default_rng(seeds[j]), size)


def loss_fn(y, logits, w):
    ce = tf.nn.sparse_softmax_cross_entropy_with_logits(y, logits)
    return tf.reduce_sum(ce * w) / tf.reduce_sum(w)


def mine(model: keras.Model, pool: Pool, limit: float = 0.3, chunks: int = 500) -> np.ndarray:
    """Quiet stretches the model mistakes for an earthquake."""
    found = []
    hop = 100
    starts = np.arange(0, pool.nx.shape[-1] - W, hop)
    for c in range(min(chunks, len(pool.nx))):
        idx = starts[:, None] + np.arange(W)
        x = pool.nx[c][:, idx].transpose(1, 0, 2)
        m = pool.nm[c][:, idx].transpose(1, 0, 2)
        p = tf.nn.softmax(model(pre.preprocess(x, m)[0], training=False)).numpy()[:, -10:, 1:].mean(1).sum(-1)
        found += [(c, starts[i]) for i in np.nonzero(p > limit)[0]]
    return np.array(found, int).reshape(-1, 2)


def calibrate(model: keras.Model, pool: Pool, seed: int) -> float:
    """One temperature for the logits, fitted on validation data."""
    logits, ys, ws = [], [], []
    for x, y, w in batches(pool, seed, 20, 256):
        logits.append(model(x, training=False).numpy()[:, -10:])
        ys.append(y[:, -10:])
        ws.append(w[:, -10:])
    z, y, w = (np.concatenate(a) for a in (logits, ys, ws))
    grid = np.linspace(0.6, 2.5, 39, dtype=np.float32)
    return float(grid[int(np.argmin([float(loss_fn(y, z / t, w)) for t in grid]))])


def export(model: keras.Model, temperature: float, path, tolerance: float = 1e-4) -> float:
    """Write ONNX and check it against TensorFlow. Returns the largest difference."""
    import onnxruntime as ort
    import tf2onnx

    @tf.function(input_signature=[tf.TensorSpec((None, W, 3), tf.float32, name="waveform")])
    def serve(waveform):
        return tf.nn.softmax(model(waveform, training=False) / temperature, name="probability")

    tf2onnx.convert.from_function(serve, input_signature=serve.input_signature, opset=17, output_path=str(path))
    x = np.random.default_rng(0).normal(size=(64, W, 3)).astype(np.float32)
    a = serve(tf.constant(x)).numpy()
    s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    b = s.run(None, {s.get_inputs()[0].name: x})[0]
    worst = float(np.abs(a - b).max())
    if worst > tolerance:
        raise SystemExit(f"ONNX differs from TensorFlow by {worst:.2e}, more than {tolerance:.0e}")
    return worst


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=24)
    ap.add_argument("--steps", type=int, default=300)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()
    keras.utils.set_random_seed(a.seed)

    train, val = Pool("train"), Pool("val")
    check_no_overlap({"train": set(train.event), "val": set(val.event)})
    print(f"train: {len(train.x)} clips, {len(train.nx)} quiet chunks; val: {len(val.x)} clips, {len(val.nx)} chunks", flush=True)

    model = net.build()
    total = a.epochs * a.steps
    opt = keras.optimizers.Adam(keras.optimizers.schedules.CosineDecay(a.lr / 20, total, alpha=0.02, warmup_target=a.lr, warmup_steps=200), clipnorm=1.0)

    @tf.function(jit_compile=False)
    def step(x, y, w):
        with tf.GradientTape() as tape:
            loss = loss_fn(y, model(x, training=True), w)
        opt.apply_gradients(zip(tape.gradient(loss, model.trainable_variables), model.trainable_variables))
        return loss

    checkpoint = ROOT / "ml" / "data" / "checkpoint.keras"
    held = list(batches(val, 99, 12, 256))
    best, history = (1e9, None), []
    for epoch in range(a.epochs):
        t = time.time()
        if epoch in (a.epochs // 3, 2 * a.epochs // 3):
            train.hard = mine(model, train)
            print(f"  mined {len(train.hard)} quiet windows the model got wrong", flush=True)
        losses = [float(step(*map(tf.constant, b))) for b in batches(train, a.seed * 1000 + epoch, a.steps, a.batch)]
        v = float(np.mean([float(loss_fn(y, model(x, training=False), w)) for x, y, w in held]))
        history.append(dict(epoch=epoch, train=float(np.mean(losses)), val=v))
        print(f"epoch {epoch + 1}/{a.epochs} train {np.mean(losses):.4f} val {v:.4f} ({time.time() - t:.0f}s)", flush=True)
        if v < best[0]:
            best = (v, model.get_weights())
            model.save(checkpoint)  # a crash later must not cost the run
    model.set_weights(best[1])

    OUT.mkdir(parents=True, exist_ok=True)
    temperature = calibrate(model, val, 123)
    diff = export(model, temperature, OUT / "detector.onnx")
    model.save(ROOT / "ml" / "data" / "detector.keras")
    digest = hashlib.sha256((OUT / "detector.onnx").read_bytes()).hexdigest()[:8]
    card = dict(
        version=f"tcn-{digest}", preprocessing=pre.VERSION, parameters=int(model.count_params()), temperature=temperature,
        onnx_max_difference=diff, validation_loss=best[0], seed=a.seed, settings=vars(a), code=git_version(), code_sha256=code_hash(),
        data={k: json.loads((DATA / k / "events.json").read_text()) for k in ("train", "val")},
        noise={k: json.loads((DATA / k / "noise.json").read_text()) for k in ("train", "val")},
        # Replaced by quakewave_ml.evaluate once thresholds are chosen.
        thresholds=dict(p=0.8, s=0.8),
    )
    (OUT / "detector.json").write_text(json.dumps(card, indent=2) + "\n")
    print(json.dumps({k: card[k] for k in ("version", "parameters", "temperature", "onnx_max_difference", "validation_loss")}))

    import mlflow

    mlflow.set_tracking_uri(f"sqlite:///{ROOT / 'ml' / 'mlruns.db'}")
    mlflow.set_experiment("detector")
    with mlflow.start_run(run_name=card["version"]):
        mlflow.log_params(vars(a) | dict(code=card["code_sha256"], train_data=card["data"]["train"]["sha256"], val_data=card["data"]["val"]["sha256"]))
        for h in history:
            mlflow.log_metrics(dict(train_loss=h["train"], val_loss=h["val"]), step=h["epoch"])
        mlflow.log_metrics(dict(best_val_loss=best[0], onnx_max_difference=diff, temperature=temperature))


if __name__ == "__main__":
    main()
