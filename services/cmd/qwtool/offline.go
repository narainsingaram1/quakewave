package main

import (
	"bufio"
	"container/heap"
	"encoding/binary"
	"encoding/json"
	"flag"
	"io"
	"math"
	"os"
	"sort"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/alert"
	"github.com/quakewave/quakewave/services/internal/assoc"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/seis"
	"github.com/quakewave/quakewave/services/internal/sites"
	"github.com/quakewave/quakewave/services/internal/traveltime"
	"github.com/quakewave/quakewave/services/internal/window"
)

// travelTimes writes the table the dashboard uses to draw wavefronts.
func travelTimes(args []string) error {
	tt := traveltime.New()
	const step, maxKm = 4, 600
	out := map[string]any{"stepKm": step, "vpvs": traveltime.VpVs}
	p := map[string][]float64{}
	for _, z := range []float64{3, 8, 14} {
		var row []float64
		for d := 0; d <= maxKm; d += step {
			row = append(row, math.Round(tt.P(float64(d), z)*1000)/1000)
		}
		p[jsonNumber(z)] = row
	}
	out["p"] = p
	return json.NewEncoder(os.Stdout).Encode(out)
}

func jsonNumber(v float64) string { b, _ := json.Marshal(v); return string(b) }

type arrival struct {
	at      int64
	station int
	seq     int64
}
type arrivals []arrival

func (a arrivals) Len() int           { return len(a) }
func (a arrivals) Less(i, j int) bool { return a[i].at < a[j].at }
func (a arrivals) Swap(i, j int)      { a[i], a[j] = a[j], a[i] }
func (a *arrivals) Push(x any)        { *a = append(*a, x.(arrival)) }
func (a *arrivals) Pop() any          { o := *a; x := o[len(o)-1]; *a = o[:len(o)-1]; return x }

// windows cuts a bundle into windows exactly as ingest and the windower would,
// and streams them to stdout as fixed-size binary records:
//
//	station uint32, end sample int64, available ns int64, samples 4800 B, mask 150 B
func windows(args []string) error {
	fs := flag.NewFlagSet("windows", flag.ExitOnError)
	dir := fs.String("dir", "", "folder holding bundles")
	id := fs.String("id", "", "bundle name")
	median := fs.Float64("delay", 0.6, "median network delay, seconds")
	spread := fs.Float64("spread", 0.45, "spread of the network delay")
	_ = fs.Parse(args)
	b, err := replay.Load(*dir, *id)
	if err != nil {
		return err
	}
	delay := replay.Delay{Median: *median, Spread: *spread, Seed: 1}
	m := b.Manifest
	var q arrivals
	stations := make([]*window.Station, len(m.Stations))
	for i := range m.Stations {
		var gain [3]float64
		for c, code := range seis.Components {
			gain[c] = m.Stations[i].Channels[code].Sensitivity
		}
		stations[i] = window.NewStation(window.Config{MaxWait: 0.5}, gain)
		for s := int64(math.Ceil(m.StartTime)); s < int64(m.EndTime); s++ {
			q = append(q, arrival{(s+1)*1e9 + int64(delay.For(m.Stations[i].ID, s)*1e9), i, s})
		}
	}
	heap.Init(&q)
	w := bufio.NewWriterSize(os.Stdout, 1<<20)
	defer w.Flush()
	head := make([]byte, 20)
	for q.Len() > 0 {
		a := heap.Pop(&q).(arrival)
		p := b.Packet("bench", &m.Stations[a.station], a.seq)
		if p == nil {
			continue
		}
		for _, o := range stations[a.station].Push(p, a.at) {
			binary.LittleEndian.PutUint32(head, uint32(a.station))
			binary.LittleEndian.PutUint64(head[4:], uint64(o.EndSample))
			binary.LittleEndian.PutUint64(head[12:], uint64(o.Available))
			for _, part := range [][]byte{head, o.Samples, o.Mask} {
				if _, err := w.Write(part); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

type offlinePick struct {
	Station   string  `json:"station"`
	Phase     string  `json:"phase"`
	Onset     int64   `json:"onset"`
	End       int64   `json:"end"`
	Available int64   `json:"available"`
	Conf      float32 `json:"conf"`
	Pd        float64 `json:"pd"`
	PdWindow  float32 `json:"pdWindow"`
}

type offlineRevision struct {
	Event    string             `json:"event"`
	Revision uint32             `json:"revision"`
	State    string             `json:"state"`
	Decided  float64            `json:"decided"`
	Origin   float64            `json:"origin"`
	Lat      float64            `json:"lat"`
	Lon      float64            `json:"lon"`
	Depth    float64            `json:"depth"`
	Mag      float64            `json:"mag"`
	MagError float64            `json:"magError"`
	ErrorKm  float64            `json:"errorKm"`
	Stations uint32             `json:"stations"`
	Targets  map[string]float64 `json:"targets"`
}

// associate reads picks as JSON lines and writes event revisions. It applies
// the same association and alert rules as the services.
func associate(args []string) error {
	fs := flag.NewFlagSet("associate", flag.ExitOnError)
	data := fs.String("data", "../data", "data folder")
	healthy := fs.String("stations", "", "JSON file listing the stations that were recording")
	tolerance := fs.Float64("tolerance", 0, "override the travel-time tolerance")
	ratio := fs.Float64("ratio", 0, "override the hit ratio")
	anywhere := fs.Bool("anywhere", false, "look for sources outside Southern California too")
	_ = fs.Parse(args)
	ss, ts, err := sites.Load(*data)
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(*healthy)
	if err != nil {
		return err
	}
	var up []string
	if err := json.Unmarshal(raw, &up); err != nil {
		return err
	}
	cfg := assoc.DefaultConfig()
	if *tolerance > 0 {
		cfg.Tolerance = *tolerance
	}
	if *ratio > 0 {
		cfg.MinHitRatio = *ratio
	}
	if *anywhere {
		cfg.Region = assoc.World
	}
	st, tg := sites.ForAssoc(ss, ts)
	e := assoc.New(cfg, traveltime.New(), st, tg, "bench")
	for _, id := range up {
		e.SetHealth(id, true)
	}
	var picks []offlinePick
	dec := json.NewDecoder(bufio.NewReaderSize(os.Stdin, 1<<20))
	for {
		var p offlinePick
		if err := dec.Decode(&p); err == io.EOF {
			break
		} else if err != nil {
			return err
		}
		picks = append(picks, p)
	}
	sort.SliceStable(picks, func(i, j int) bool { return picks[i].Available < picks[j].Available })
	enc := json.NewEncoder(os.Stdout)
	states := map[string]qwv1.AlertState{}
	emit := func(revs []*qwv1.EventRevision) error {
		for _, r := range revs {
			next, ok := alert.Next(states[r.EventId], r)
			if !ok {
				continue
			}
			states[r.EventId] = next
			o := offlineRevision{Event: r.EventId, Revision: r.Revision, State: alert.Name(next), Decided: float64(r.DecidedTimeNs) / 1e9,
				Origin: float64(r.OriginTimeNs) / 1e9, Lat: r.Latitude, Lon: r.Longitude, Depth: r.DepthKm, Mag: r.Magnitude, MagError: r.MagnitudeError,
				ErrorKm: r.HorizontalErrorKm, Stations: r.StationsUsed, Targets: map[string]float64{}}
			for _, t := range r.Targets {
				o.Targets[t.TargetId] = float64(t.SArrivalNs) / 1e9
			}
			if err := enc.Encode(o); err != nil {
				return err
			}
		}
		return nil
	}
	last := int64(0)
	for _, p := range picks {
		ph := qwv1.Phase_PHASE_P
		if p.Phase == "S" {
			ph = qwv1.Phase_PHASE_S
		}
		last = p.Available
		if err := emit(e.Pick(&qwv1.Pick{Station: p.Station, Phase: ph, OnsetTimeNs: p.Onset, WindowEndNs: p.End, AvailableTimeNs: p.Available,
			Confidence: p.Conf, PeakDisplacementM: p.Pd, DisplacementWindowS: p.PdWindow})); err != nil {
			return err
		}
	}
	return emit(e.Idle(last + 200e9))
}
