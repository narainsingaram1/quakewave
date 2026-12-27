"""A small causal convolutional network.

Each output sample depends only on current and past input samples: every
convolution pads on the left. The receptive field covers the whole 4 s window.
"""

from __future__ import annotations

import keras
from keras import layers

FILTERS = 32
DILATIONS = (1, 2, 4, 8, 16, 32, 64)


def build(filters: int = FILTERS, dropout: float = 0.1) -> keras.Model:
    x = inp = keras.Input((400, 3), name="waveform")
    x = layers.Conv1D(filters, 7, padding="causal", activation="relu")(x)
    skips = []
    for d in DILATIONS:
        y = layers.Conv1D(filters, 5, padding="causal", dilation_rate=d, activation="relu")(x)
        y = layers.SpatialDropout1D(dropout)(y)
        y = layers.Conv1D(filters, 1)(y)
        skips.append(y)
        x = layers.Add()([x, y])
    x = layers.Activation("relu")(layers.Add()(skips))
    x = layers.Conv1D(filters, 1, activation="relu")(x)
    out = layers.Conv1D(3, 1, name="logits")(x)
    return keras.Model(inp, out, name="quakewave_tcn")
