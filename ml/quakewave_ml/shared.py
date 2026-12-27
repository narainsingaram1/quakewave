"""Import the live scorer's own modules, so there is one implementation of each."""

import sys

from .scedc import ROOT

sys.path.insert(0, str(ROOT / "services" / "scorer"))

import decide  # noqa: E402
import preprocess  # noqa: E402

__all__ = ["decide", "preprocess"]
