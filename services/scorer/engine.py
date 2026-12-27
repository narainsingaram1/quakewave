"""Windows in, detections out. Used by the live service, tests and benchmarks."""

from __future__ import annotations

import json
from pathlib import Path

import decide
import numpy as np
import onnxruntime as ort
import preprocess as pre

MODELS = Path(__file__).parent / "models"
# Windows per model call. Memory grows with this, and a backlog fills every
# batch, so a large value can kill a pod exactly when it needs to catch up.
CHUNK = 128


class Engine:
    """Holds the model. Keeps no state between calls, so any pod can be killed."""

    def __init__(self, path: Path = MODELS / "detector.onnx", threads: int = 1):
        self.card = json.loads(path.with_suffix(".json").read_text())
        if self.card["preprocessing"] != pre.VERSION:
            raise RuntimeError(f"model expects {self.card['preprocessing']}, this build has {pre.VERSION}")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.enable_cpu_mem_arena = False  # give memory back after a burst
        self.session = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])
        self.input = self.session.get_inputs()[0].name
        self.version: str = self.card["version"]
        self.thresholds: dict[str, float] = self.card["thresholds"]
        self.probabilities(np.zeros((1, pre.WINDOW, 3), np.float32))  # warm up

    def probabilities(self, model_input: np.ndarray) -> np.ndarray:
        parts = [self.session.run(None, {self.input: model_input[i : i + CHUNK]})[0] for i in range(0, len(model_input), CHUNK)]
        return parts[0] if len(parts) == 1 else np.concatenate(parts)

    def score(self, x: np.ndarray, mask: np.ndarray, acceleration: np.ndarray) -> list[decide.Detection]:
        """x and mask are (n, 3, 400), in physical units."""
        model_input, filtered = pre.preprocess(x, mask)
        prob = self.probabilities(model_input)
        # Mostly missing windows are not evidence of anything.
        prob[mask[:, :, -200:].mean((1, 2)) < 0.5] = (1, 0, 0)
        return decide.detections(prob, x, mask, filtered, acceleration, self.thresholds["p"], self.thresholds["s"])


def unpack(samples: bytes, mask: bytes) -> tuple[np.ndarray, np.ndarray]:
    """The payload of a Window message as arrays."""
    x = np.frombuffer(samples, "<f4").reshape(3, pre.WINDOW)
    m = np.unpackbits(np.frombuffer(mask, np.uint8), count=3 * pre.WINDOW, bitorder="little").reshape(3, pre.WINDOW)
    return x, m.astype(bool)
