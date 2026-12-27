"""Run the shipped model on a GPU, for the long offline jobs only.

The weights are read from the shipped ONNX file. Before use, the output is
compared with ONNX Runtime on recorded data; if it differs, ONNX Runtime is used.
"""

from __future__ import annotations

import numpy as np
import onnx

import paths  # noqa: F401  isort: skip
from engine import MODELS, Engine
from onnx import numpy_helper

TOLERANCE = 1e-3


class FastEngine(Engine):
    def __init__(self, sample: np.ndarray | None = None, **kw):
        super().__init__(**kw)
        self.net = None
        try:
            import torch
        except ImportError:
            return
        if not torch.backends.mps.is_available() and not torch.cuda.is_available():
            return
        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "mps"
        self.net = self._build()
        x = sample if sample is not None else np.random.default_rng(0).normal(size=(256, 400, 3)).astype(np.float32)
        worst = float(np.abs(self.probabilities(x) - super().probabilities(x)).max())
        if worst > TOLERANCE:
            print(f"GPU output differs by {worst:.1e}; using ONNX Runtime")
            self.net = None

    def _build(self) -> list:
        graph = onnx.load(str(MODELS / "detector.onnx")).graph
        init = {i.name: numpy_helper.to_array(i) for i in graph.initializer}
        made_by = {o: n for n in graph.node for o in n.output}
        layers = []
        for n in graph.node:
            if n.op_type == "Conv":
                dilation = next((list(a.ints)[-1] for a in n.attribute if a.name == "dilations"), 1)
                layers.append([init[n.input[1]].reshape(init[n.input[1]].shape[0], init[n.input[1]].shape[1], -1), None, dilation, n.name])
            elif n.op_type == "Add":
                consts = [i for i in n.input if i in init and init[i].size > 1]
                other = [i for i in n.input if i not in init]
                if consts and other:
                    src = made_by[other[0]]
                    while src.op_type != "Conv":
                        src = made_by[src.input[0]]
                    next(x for x in layers if x[3] == src.name)[1] = init[consts[0]].reshape(-1)
        t = self.torch
        return [(t.tensor(k.copy(), device=self.device), t.tensor(b.copy(), device=self.device), d) for k, b, d, _ in layers]

    def probabilities(self, model_input: np.ndarray) -> np.ndarray:
        if getattr(self, "net", None) is None:
            return super().probabilities(model_input)
        t, F = self.torch, self.torch.nn.functional
        with t.inference_mode():
            def conv(x, layer):
                k, b, d = layer
                return F.conv1d(F.pad(x, ((k.shape[-1] - 1) * d, 0)), k, b, dilation=d)

            x = conv(t.from_numpy(np.ascontiguousarray(model_input)).to(self.device).transpose(1, 2), self.net[0]).relu()
            skip = 0
            for i in range(1, len(self.net) - 2, 2):
                y = conv(conv(x, self.net[i]).relu(), self.net[i + 1])
                skip = skip + y
                x = x + y
            z = conv(conv(skip.relu(), self.net[-2]).relu(), self.net[-1])
            return z.softmax(1).transpose(1, 2).cpu().numpy()
