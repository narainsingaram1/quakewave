package replay

import (
	"math"
	"path/filepath"
	"testing"

	"github.com/quakewave/quakewave/services/internal/seis"
)

const replays = "../../../data/replays"

func TestRidgecrestBundle(t *testing.T) {
	b, err := Load(replays, "ridgecrest-m71")
	if err != nil {
		t.Fatal(err)
	}
	m := b.Manifest
	if len(m.Stations) < 100 || m.Catalog.Magnitude != 7.1 {
		t.Fatalf("unexpected manifest: %d stations, M%.1f", len(m.Stations), m.Catalog.Magnitude)
	}
	have, want := 0, 0
	for i := range m.Stations {
		for q := int64(math.Ceil(m.StartTime)); q < int64(m.EndTime)-1; q++ {
			want++
			p := b.Packet("r", &m.Stations[i], q)
			if p == nil {
				continue
			}
			if why := Validate(p); why != "" {
				t.Fatalf("%s: %s", m.Stations[i].ID, why)
			}
			if b.seconds[m.Stations[i].ID][q].Complete() {
				have++
			}
		}
	}
	if r := float64(have) / float64(want); r < 0.95 {
		t.Fatalf("only %.1f%% of station-seconds are complete", 100*r)
	}
}

func TestListFindsEveryBundle(t *testing.T) {
	ms, err := List(replays)
	dirs, _ := filepath.Glob(filepath.Join(replays, "*"))
	if err != nil || len(ms) == 0 || len(ms) > len(dirs) {
		t.Fatalf("%d bundles, %v", len(ms), err)
	}
}

func TestLoadRefusesPaths(t *testing.T) {
	for _, id := range []string{"", ".", "..", "../stations", "a/b"} {
		if _, err := Load(replays, id); err == nil {
			t.Errorf("%q was accepted", id)
		}
	}
}

func TestDelayIsRepeatableAndRealistic(t *testing.T) {
	d := Delay{Median: 0.6, Spread: 0.5, Seed: 1}
	sum := 0.0
	for i := range int64(2000) {
		v := d.For("CI.S"+string(rune('A'+i%50)), i)
		if v != d.For("CI.S"+string(rune('A'+i%50)), i) || v <= 0 {
			t.Fatal("delay is not repeatable")
		}
		sum += v
	}
	if mean := sum / 2000; mean < 0.4 || mean > 1 {
		t.Fatalf("mean delay %.2f s", mean)
	}
}

func TestValidate(t *testing.T) {
	st := &Station{ID: "CI.A", Channels: map[string]Channel{"Z": {"HNZ", 1}, "N": {"HNN", 1}, "E": {"HNE", 1}}}
	if why := Validate(MakePacket("r", st, 5, NewSecond())); why != "" {
		t.Fatal(why)
	}
	bad := MakePacket("r", st, 5, NewSecond())
	bad.Components[1].Counts = bad.Components[1].Counts[:seis.Rate-1]
	if Validate(bad) == "" {
		t.Fatal("short packet accepted")
	}
	if Validate(MakePacket("r", &Station{ID: "CI.B"}, 5, NewSecond())) == "" {
		t.Fatal("packet without sensitivity accepted")
	}
}
