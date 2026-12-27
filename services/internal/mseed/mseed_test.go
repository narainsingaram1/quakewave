package mseed

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// golden.json is written by ml/tests/make_golden.py with ObsPy, an independent
// decoder. Both must read the same samples from the same file.
func TestMatchesObsPy(t *testing.T) {
	raw, err := os.ReadFile("../../../data/replays/ridgecrest-m71/waveforms.mseed")
	if err != nil {
		t.Fatal(err)
	}
	var want map[string]struct {
		Samples int    `json:"samples"`
		SHA256  string `json:"sha256"`
	}
	g, err := os.ReadFile("testdata/golden.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(g, &want); err != nil {
		t.Fatal(err)
	}
	got := map[string][]byte{}
	for len(raw) > 0 {
		r, err := Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		id := r.Station + "." + r.Channel
		if _, ok := want[id]; ok {
			for _, v := range r.Samples {
				got[id] = binary.LittleEndian.AppendUint32(got[id], uint32(v))
			}
		}
		raw = raw[r.Length:]
	}
	for id, w := range want {
		h := sha256.Sum256(got[id])
		if len(got[id])/4 != w.Samples || hex.EncodeToString(h[:]) != w.SHA256 {
			t.Errorf("%s: %d samples, want %d", id, len(got[id])/4, w.Samples)
		}
	}
}

func FuzzParse(f *testing.F) {
	raw, err := os.ReadFile("../../../data/replays/ridgecrest-m71/waveforms.mseed")
	if err != nil {
		f.Fatal(err)
	}
	f.Add(raw[:512])
	f.Fuzz(func(_ *testing.T, b []byte) { _, _ = Parse(b) }) // must not panic
}
