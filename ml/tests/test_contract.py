"""Messages must read the same in Python and Go."""

import decide
import main as scorer
import numpy as np
from engine import unpack
from gen.quakewave.v1 import quakewave_pb2 as pb
from quakewave_ml.scedc import ROOT

FIXTURE = ROOT / "services/internal/bus/testdata/python_pick.bin"


def pick() -> pb.Pick:
    w = pb.Window(station="CI.CLC", sensor=pb.SENSOR_TYPE_STRONG_MOTION, end_time_ns=1_562_383_195_000_000_000, available_time_ns=1_562_383_195_600_000_000)
    w.meta.run_id = "contract"
    p = scorer.make_pick(w, decide.Detection(0, decide.P, 300, 0.97, 1.5e-4, 1.0), "tcn-test", 1)
    p.meta.hops[0].published_ns, p.meta.hops[0].instance = 2, "test"
    return p


def test_frame_round_trip_and_fixture():
    raw = scorer.frame(7, pick())
    assert raw[:5] == b"\x00\x00\x00\x00\x07"
    assert pb.Pick.FromString(scorer.unframe(raw)) == pick()
    if not FIXTURE.exists():
        FIXTURE.write_bytes(raw)
    # services/internal/bus/contract_test.go decodes these bytes.
    assert FIXTURE.read_bytes() == raw


def test_first_message_in_the_file_uses_the_short_form():
    m = pb.Meta(run_id="x")
    assert scorer.frame(1, m)[5] == 0 and pb.Meta.FromString(scorer.unframe(scorer.frame(1, m))) == m


def test_unpack_matches_the_wire_layout():
    x = np.arange(1200, dtype="<f4").reshape(3, 400)
    bits = np.zeros(1200, bool)
    bits[401] = True
    got, mask = unpack(x.tobytes(), np.packbits(bits, bitorder="little").tobytes())
    np.testing.assert_array_equal(got, x)
    assert mask[1, 1] and mask.sum() == 1
