"""Checks on preprocessing, labels, splits and the shipped model."""

import json
import subprocess

import numpy as np
import pytest
from quakewave_ml import scedc
from quakewave_ml.shared import decide
from quakewave_ml.shared import preprocess as pre
from quakewave_ml.splits import check_no_overlap, split_of

MODEL = scedc.ROOT / "services/scorer/models/detector.onnx"
TOOL = scedc.ROOT / "bin/qwtool"
RNG = np.random.default_rng(0)


def window(p_at=250, amp=30.0):
    x = RNG.normal(size=(1, 3, 400)).astype(np.float32)
    x[..., p_at:] += (amp * np.sin(np.arange(400 - p_at) * 0.5)).astype(np.float32)
    return x * 1e-5, np.ones((1, 3, 400), bool)


def test_filter_is_causal():
    """Changing the future must not change the past."""
    x, m = window()
    y = x.copy()
    y[..., 300:] *= 50
    a, b = pre.bandpass(x, m), pre.bandpass(y, m)
    np.testing.assert_array_equal(a[..., :300], b[..., :300])


def test_gaps_stay_zero_and_offsets_do_not_matter():
    x, m = window()
    m[..., 100:160] = False
    a, _ = pre.preprocess(x, m)
    assert (a[:, 100:160] == 0).all()
    b, _ = pre.preprocess(x + 0.5, m)
    np.testing.assert_allclose(a, b, atol=0.02)


def test_onset_is_close():
    x, m = window(p_at=250)
    _, y = pre.preprocess(x, m)
    assert abs(pre.onset_aic(y[0, 0], 120, 300) - 250) <= 6


def test_displacement_needs_a_clear_signal():
    quiet = [pre.peak_displacement(RNG.normal(size=400) * 1e-5, np.ones(400, bool), 200, True) for _ in range(200)]
    assert np.mean(np.array(quiet) > 0) < 0.12
    t = np.arange(200) / 100
    push = np.zeros(400)
    push[200:] = 0.02 * np.sin(2 * np.pi * t)
    got = pre.peak_displacement(push, np.ones(400, bool), 200, True)
    assert 1e-4 < got < 5e-3


def test_no_earthquake_in_two_splits():
    lists = json.loads((scedc.ROOT / "bench/earthquakes.json").read_text())
    assert all(split_of(e["time"]) == "test" for e in lists["test"]["earthquakes"])
    assert all(split_of(e["time"]) == "val" for e in lists["validation"]["earthquakes"])
    assert split_of(scedc._ts("2019-07-06T03:19:53")) == "test"  # Ridgecrest
    with pytest.raises(ValueError):
        check_no_overlap({"train": {"1", "2"}, "test": {"2"}})


needs_model = pytest.mark.skipif(not MODEL.exists(), reason="no exported model")


@needs_model
def test_model_is_causal_and_matches_its_card():
    from engine import Engine

    e = Engine()
    assert e.card["onnx_max_difference"] <= 1e-4
    x = RNG.normal(size=(4, 400, 3)).astype(np.float32)
    y = x.copy()
    y[:, 250:] = 9
    np.testing.assert_allclose(e.probabilities(x)[:, :250], e.probabilities(y)[:, :250], atol=1e-5)


@needs_model
def test_mostly_missing_windows_never_pick():
    from engine import Engine

    x, m = window()
    m[..., 150:] = False
    assert Engine().score(x, m, np.array([True])) == []


@pytest.mark.skipif(not TOOL.exists(), reason="run make bin/qwtool")
def test_golden_live_and_training_preprocessing_agree():
    """The same recording, through Go windowing and through the training path."""
    import obspy

    folder = scedc.ROOT / "data/replays"
    man = json.loads((folder / "ridgecrest-m71/manifest.json").read_text())
    record = np.dtype([("station", "<u4"), ("end", "<i8"), ("available", "<i8"), ("x", "<f4", (3, 400)), ("mask", "u1", (150,))])
    p = subprocess.Popen([TOOL, "windows", "-dir", folder, "-id", "ridgecrest-m71"], stdout=subprocess.PIPE)
    live = np.frombuffer(p.stdout.read(record.itemsize * 60_000), record)
    p.kill()
    st = man["stations"][0]
    traces = {}
    for tr in obspy.read(str(folder / "ridgecrest-m71/waveforms.mseed")):
        if f"{tr.stats.network}.{tr.stats.station}" == st["id"]:
            traces.setdefault(tr.stats.channel, []).append(tr)
    mine = [r for r in live if r["station"] == 0][60:200:20]
    assert len(mine) >= 5
    for r in mine:
        x, m = np.zeros((1, 3, 400), np.float32), np.zeros((1, 3, 400), bool)
        for c, comp in enumerate("ZNE"):
            ch = st["channels"][comp]
            for tr in traces[ch["code"]]:
                i0 = round(tr.stats.starttime.timestamp * 100) - (int(r["end"]) - 400)
                a, b = max(i0, 0), min(i0 + len(tr.data), 400)
                if b > a:
                    x[0, c, a:b] = tr.data[a - i0 : b - i0] / ch["sensitivity"]
                    m[0, c, a:b] = True
        lm = np.unpackbits(r["mask"], bitorder="little")[:1200].reshape(1, 3, 400).astype(bool)
        np.testing.assert_array_equal(lm, m)
        a, _ = pre.preprocess(r["x"][None], lm)
        b, _ = pre.preprocess(x, m)
        np.testing.assert_allclose(a, b, atol=1e-4)


def test_decide_ignores_a_phase_already_under_way():
    prob = np.zeros((1, 400, 3), np.float32)
    prob[..., 1] = 1  # P all the way through: the onset was before this window
    x, m = window()
    _, y = pre.preprocess(x, m)
    assert decide.detections(prob, x, m, y, np.array([True]), 0.8, 0.8) == []


def test_signal_resuming_after_a_gap_is_not_an_arrival():
    x, m = window(p_at=250)
    m[..., 60:248] = False
    prob = np.zeros((1, 400, 3), np.float32)
    prob[:, 255:, 1] = 1
    _, y = pre.preprocess(x, m)
    assert decide.detections(prob, x, m, y, np.array([True]), 0.8, 0.8) == []
    clean = np.ones_like(m)
    _, y = pre.preprocess(x, clean)
    assert len(decide.detections(prob, x, clean, y, np.array([True]), 0.8, 0.8)) == 1


def test_dead_vertical_channel_falls_back_to_the_horizontals():
    x, m = window(p_at=250)
    m[:, 0] = False
    prob = np.zeros((1, 400, 3), np.float32)
    prob[:, 255:, 1] = 1
    _, y = pre.preprocess(x, m)
    found = decide.detections(prob, x, m, y, np.array([True]), 0.8, 0.8)
    assert len(found) == 1 and abs(found[0].onset - 250) <= 8
