package bus

import (
	"os"
	"testing"

	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
)

// The fixture was written by the Python scorer's own framing code
// (ml/tests/test_contract.py).
func TestReadsPicksWrittenByPython(t *testing.T) {
	raw, err := os.ReadFile("testdata/python_pick.bin")
	if err != nil {
		t.Fatal(err)
	}
	var p qwv1.Pick
	if err := Decode(&kgo.Record{Topic: Picks, Value: raw}, &p); err != nil {
		t.Fatal(err)
	}
	if p.Station != "CI.CLC" || p.Phase != qwv1.Phase_PHASE_P || p.OnsetTimeNs != 1_562_383_194_000_000_000 || p.Meta.RunId != "contract" || len(p.Meta.Hops) != 1 {
		t.Fatalf("got %v", &p)
	}
}

// A consumer built from an older schema must still read newer messages, so an
// unknown field may never cause an error.
func TestIgnoresFieldsFromTheFuture(t *testing.T) {
	raw, err := proto.Marshal(&qwv1.StationHealth{Station: "CI.A", Healthy: true})
	if err != nil {
		t.Fatal(err)
	}
	future := append(raw, 0xFA, 0x07, 0x03, 'n', 'e', 'w') // field 127
	var h qwv1.StationHealth
	if err := proto.Unmarshal(future, &h); err != nil || h.Station != "CI.A" {
		t.Fatalf("%v %v", &h, err)
	}
}

func TestRejectsBytesThatAreNotAMessage(t *testing.T) {
	for _, b := range [][]byte{nil, {1, 2, 3}, []byte("plain text, no header")} {
		if Decode(&kgo.Record{Topic: Picks, Value: b}, &qwv1.Pick{}) == nil {
			t.Errorf("accepted %q", b)
		}
	}
}
