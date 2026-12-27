package seedlink

import (
	"sort"

	"github.com/quakewave/quakewave/services/internal/mseed"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/seis"
)

// Ready is a station-second that can be published.
type Ready struct {
	Station string
	Seq     int64
	Data    *replay.Second
}

// Assembler cuts live records, which start at any time and hold one channel
// each, into aligned three-component seconds.
type Assembler struct {
	// MaxHold is how many seconds newer data may run ahead before a partial
	// second is released with its gaps marked.
	MaxHold  int64
	stations map[string]*pending
}

type pending struct {
	seconds  map[int64]*replay.Second
	newest   int64
	released int64
}

// Add feeds one record in and returns the seconds it completes, in order.
func (a *Assembler) Add(id string, r *mseed.Record) []Ready {
	c := seis.ComponentIndex(r.Channel[len(r.Channel)-1:])
	if c < 0 || r.SampleRate != seis.Rate {
		return nil
	}
	if a.stations == nil {
		a.stations = map[string]*pending{}
	}
	p := a.stations[id]
	if p == nil {
		p = &pending{seconds: map[int64]*replay.Second{}}
		a.stations[id] = p
	}
	first := mseed.Index(r.Start, seis.Rate)
	for i, v := range r.Samples {
		k := first + int64(i)
		sec := k / seis.Rate
		if sec <= p.released {
			continue
		}
		s := p.seconds[sec]
		if s == nil {
			s = replay.NewSecond()
			p.seconds[sec] = s
		}
		j := int(k % seis.Rate)
		s.Counts[c][j] = v
		seis.SetBit(s.Mask[c], j)
		p.newest = max(p.newest, sec)
	}
	keys := make([]int64, 0, len(p.seconds))
	for k := range p.seconds {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	var out []Ready
	for _, k := range keys {
		if !p.seconds[k].Complete() && p.newest-k <= a.MaxHold {
			break
		}
		out = append(out, Ready{id, k, p.seconds[k]})
		p.released = k
		delete(p.seconds, k)
	}
	return out
}
