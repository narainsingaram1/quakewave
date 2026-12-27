package traveltime

import (
	"math"
	"testing"
)

func TestVerticalRay(t *testing.T) {
	tt := New()
	want := 5.5/5.5 + (8-5.5)/6.3
	if got := tt.P(0, 8); math.Abs(got-want) > 1e-3 {
		t.Fatalf("vertical ray from 8 km: got %.4f s, want %.4f s", got, want)
	}
}

func TestIncreasesWithDistance(t *testing.T) {
	tt := New()
	for _, z := range []float64{0, 3, 8, 15.5, 22} {
		prev := -1.0
		for d := 0.0; d < 600; d += 0.5 {
			got := tt.P(d, z)
			if got <= prev {
				t.Fatalf("depth %.1f: time fell from %.3f to %.3f at %.1f km", z, prev, got, d)
			}
			prev = got
		}
	}
}

// Far away, the first arrival is the head wave along the Moho at 7.8 km/s.
func TestMohoSlope(t *testing.T) {
	tt := New()
	v := 100 / (tt.P(400, 8) - tt.P(300, 8))
	if math.Abs(v-7.8) > 0.02 {
		t.Fatalf("apparent speed at 300-400 km: got %.2f km/s, want 7.8", v)
	}
}

func TestSIsSlower(t *testing.T) {
	tt := New()
	if r := tt.S(120, 8) / tt.P(120, 8); math.Abs(r-VpVs) > 1e-9 {
		t.Fatalf("S/P ratio %.3f", r)
	}
}
