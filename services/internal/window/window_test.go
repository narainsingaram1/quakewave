package window

import (
	"encoding/binary"
	"math"
	"testing"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/seis"
)

func packet(seq int64) *qwv1.RawPacket {
	p := &qwv1.RawPacket{Station: "CI.TST", Sequence: seq}
	for _, code := range seis.Components {
		c := &qwv1.Component{Code: code, Mask: make([]byte, 13)}
		for i := 0; i < seis.Rate; i++ {
			c.Counts = append(c.Counts, int32(seq*seis.Rate+int64(i)))
			seis.SetBit(c.Mask, i)
		}
		p.Components = append(p.Components, c)
	}
	return p
}

func at(o Output, c, i int) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(o.Samples[4*(c*seis.WindowSamples+i):]))
}

func now(seq int64) int64 { return (seq + 1) * 1e9 }

func station() *Station { return NewStation(Config{MaxWait: 1}, [3]float64{1, 1, 2}) }

func ends(out []Output) (e []int64) {
	for _, o := range out {
		e = append(e, o.EndSample)
	}
	return
}

func TestInOrder(t *testing.T) {
	s := station()
	var all []Output
	for seq := int64(10); seq < 20; seq++ {
		all = append(all, s.Push(packet(seq), now(seq))...)
	}
	if len(all) != 1+9*4 {
		t.Fatalf("got %d windows", len(all))
	}
	last := all[len(all)-1]
	if last.EndSample != 2000 {
		t.Fatalf("last window ends at %d", last.EndSample)
	}
	for i := 0; i < seis.WindowSamples; i++ {
		if want := float32(1600 + i); at(last, 0, i) != want || at(last, 2, i) != want/2 {
			t.Fatalf("sample %d: got %v and %v, want %v and %v", i, at(last, 0, i), at(last, 2, i), want, want/2)
		}
	}
}

// The same packets in a different order must give the same windows.
func TestLatePacketIsSorted(t *testing.T) {
	a, b := station(), station()
	var wa, wb []Output
	for _, q := range []int64{10, 11, 12, 13, 14, 15} {
		wa = append(wa, a.Push(packet(q), now(q))...)
	}
	for _, q := range []int64{10, 11, 13, 12, 14, 15} {
		wb = append(wb, b.Push(packet(q), now(12))...)
	}
	if len(wa) != len(wb) {
		t.Fatalf("%v vs %v", ends(wa), ends(wb))
	}
	for i := range wa {
		if wa[i].EndSample != wb[i].EndSample || string(wa[i].Samples) != string(wb[i].Samples) {
			t.Fatalf("window %d differs", i)
		}
	}
}

func TestMissingPacketIsMaskedNotFilled(t *testing.T) {
	s := station()
	for _, q := range []int64{10, 11, 12} {
		s.Push(packet(q), now(q))
	}
	if out := s.Push(packet(14), now(14)); len(out) != 0 {
		t.Fatalf("should wait for packet 13, got %v", ends(out))
	}
	out := s.Tick(now(14) + 1e9)
	if len(out) != 4 {
		t.Fatalf("after the wait: got %v", ends(out))
	}
	w := out[3] // covers seconds 11-14; 13 is missing
	for i := 0; i < seis.WindowSamples; i++ {
		missing := i >= 200 && i < 300
		if seis.Bit(w.Mask, i) == missing {
			t.Fatalf("sample %d: mask wrong", i)
		}
		if missing && at(w, 0, i) != 0 {
			t.Fatalf("sample %d was filled in", i)
		}
	}
}

func TestDuplicatesDoNothing(t *testing.T) {
	s := station()
	s.Push(packet(10), now(10))
	s.Push(packet(11), now(11))
	if out := s.Push(packet(11), now(12)); len(out) != 0 {
		t.Fatalf("duplicate packet produced %v", ends(out))
	}
}

// A windower that restarts and re-reads recent packets must produce identical
// windows, so the repeats can be recognised downstream.
func TestRestartReproducesWindows(t *testing.T) {
	a := station()
	want := map[int64]string{}
	for q := int64(0); q < 40; q++ {
		for _, o := range a.Push(packet(q), now(q)) {
			want[o.EndSample] = string(o.Samples)
		}
	}
	b := station()
	for q := int64(30); q < 40; q++ {
		for _, o := range b.Push(packet(q), now(q)) {
			if o.EndSample >= 3400 && want[o.EndSample] != string(o.Samples) {
				t.Fatalf("window ending %d differs after restart", o.EndSample)
			}
		}
	}
}

func TestLongOutage(t *testing.T) {
	s := station()
	s.Push(packet(10), now(10))
	s.Push(packet(200), now(200))
	// One wait covers the whole outage, however long it was.
	if out := s.Tick(now(201)); len(out) != 4 || out[0].EndSample != 20025 {
		t.Fatalf("after a long gap: got %v", ends(out))
	}
}
