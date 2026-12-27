// Package window turns one-second packets into overlapping four-second windows.
//
// A Station sorts late packets, waits a short time for missing ones and then
// moves on, marking what never came in the mask. It keeps no history beyond a
// ring buffer, so a restarted windower rebuilds it from the last few seconds of
// the topic.
package window

import (
	"encoding/binary"
	"math"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/seis"
)

const (
	ringSeconds = 32
	ringSamples = ringSeconds * seis.Rate
	none        = math.MinInt64
)

// Config tunes the reordering.
type Config struct {
	// MaxWait is how long to hold windows for a missing packet, in seconds on
	// the sensor clock, counted from when a newer packet arrived.
	MaxWait float64
}

// Output is one finished window before it becomes a message.
type Output struct {
	EndSample int64 // one past the last sample, on the 100 Hz grid
	Samples   []byte
	Mask      []byte
	Available int64 // ns, sensor clock
}

// Station holds the state for one station in one run.
type Station struct {
	cfg  Config
	gain [3]float64 // counts per physical unit

	values  [3][ringSamples]float32
	present [3][ringSamples]bool
	head    int64 // one past the newest sample slot in the ring

	seconds   map[int64]int64 // packet sequence -> arrival time, ns
	nextEnd   int64           // end of the next window to emit
	blockedAt int64           // when we first noticed the gap now blocking us
	newest    int64           // newest packet sequence
	first     int64           // first packet sequence
	available int64
}

// NewStation prepares a station. gain is counts per physical unit for Z, N, E.
func NewStation(cfg Config, gain [3]float64) *Station {
	return &Station{cfg: cfg, gain: gain, seconds: map[int64]int64{}, nextEnd: none, blockedAt: none, newest: none, available: none}
}

func slot(i int64) int { return int(((i % ringSamples) + ringSamples) % ringSamples) }

// Push adds a packet and returns the windows it completes. Packets may be late,
// duplicated or out of order.
func (s *Station) Push(p *qwv1.RawPacket, now int64) []Output {
	seq := p.Sequence
	if s.newest != none && seq < s.newest-ringSeconds+5 {
		return nil // too old to matter
	}
	if _, dup := s.seconds[seq]; dup {
		return nil
	}
	s.write(p)
	s.seconds[seq] = now
	if seq > s.newest {
		s.newest = seq
	}
	s.available = max(s.available, now)
	if s.nextEnd == none {
		// First packet: the earliest full second of context.
		s.nextEnd = seq*seis.Rate + seis.Rate
		s.first = seq
	}
	for k := range s.seconds {
		if k < s.newest-ringSeconds {
			delete(s.seconds, k)
		}
	}
	return s.advance(now)
}

// Tick lets waiting windows go out when nothing new arrives.
func (s *Station) Tick(now int64) []Output {
	if s.nextEnd == none {
		return nil
	}
	return s.advance(now)
}

func (s *Station) write(p *qwv1.RawPacket) {
	base := p.Sequence * seis.Rate
	end := base + seis.Rate
	if s.head == 0 {
		s.head = base
	}
	// Clear slots that are being reused for new time.
	for i := max(s.head, end-ringSamples); i < end; i++ {
		for c := range s.present {
			s.present[c][slot(i)] = false
			s.values[c][slot(i)] = 0
		}
	}
	s.head = max(s.head, end)
	for _, comp := range p.Components {
		c := seis.ComponentIndex(comp.Code)
		if c < 0 || s.gain[c] == 0 {
			continue
		}
		for i, v := range comp.Counts {
			if i < seis.Rate && seis.Bit(comp.Mask, i) {
				k := slot(base + int64(i))
				s.values[c][k] = float32(float64(v) / s.gain[c])
				s.present[c][k] = true
			}
		}
	}
}

func (s *Station) advance(now int64) []Output {
	var out []Output
	limit := (s.newest + 1) * seis.Rate
	for s.nextEnd <= limit {
		sec := (s.nextEnd - 1) / seis.Rate
		if _, ok := s.seconds[sec]; !ok {
			// A newer packet is here but this second is missing.
			if s.blockedAt == none {
				s.blockedAt = now
			}
			if float64(now-s.blockedAt) < s.cfg.MaxWait*1e9 {
				return out
			}
			// Give up and resume at the next second we do have. The samples
			// in between stay marked as missing.
			next := s.newest
			for q := range s.seconds {
				if q > sec && q < next {
					next = q
				}
			}
			s.nextEnd = next*seis.Rate + seis.HopSamples
			s.blockedAt = none
			continue
		}
		s.blockedAt = none
		if w, ok := s.build(s.nextEnd); ok {
			out = append(out, w)
		}
		s.nextEnd += seis.HopSamples
	}
	return out
}

func (s *Station) build(end int64) (Output, bool) {
	const n = seis.WindowSamples
	w := Output{EndSample: end, Samples: make([]byte, 3*n*4), Mask: make([]byte, 3*n/8), Available: s.available}
	for c := 0; c < 3; c++ {
		recent := 0
		for i := 0; i < n; i++ {
			k := slot(end - n + int64(i))
			if t := end - n + int64(i); t < s.head-ringSamples || !s.present[c][k] {
				continue
			}
			binary.LittleEndian.PutUint32(w.Samples[4*(c*n+i):], math.Float32bits(s.values[c][k]))
			seis.SetBit(w.Mask, c*n+i)
			if i >= n-seis.HopSamples {
				recent++
			}
		}
		if c == 0 && recent == 0 {
			return w, false // nothing new to score
		}
	}
	return w, true
}

// GapRatio is the share of the last 30 seconds that is missing.
func (s *Station) GapRatio() float64 {
	if s.newest == none {
		return 1
	}
	have := 0
	for k := range s.seconds {
		if k > s.newest-30 {
			have++
		}
	}
	return 1 - float64(have)/30
}

// LastSample is the end of the newest packet, in Unix nanoseconds.
func (s *Station) LastSample() int64 {
	if s.newest == none {
		return 0
	}
	return (s.newest + 1) * 1e9
}

// Warm reports whether the station has run long enough to judge its gaps.
func (s *Station) Warm() bool { return s.newest != none && s.newest-s.first >= 30 }
