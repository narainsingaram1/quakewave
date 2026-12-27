// Package replay plays recorded earthquakes back as if they were happening now.
package replay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/mseed"
	"github.com/quakewave/quakewave/services/internal/seis"
)

// Channel describes one component of a sensor.
type Channel struct {
	Code        string  `json:"code"`
	Sensitivity float64 `json:"sensitivity"`
}

// Station is one three-component sensor.
type Station struct {
	ID       string             `json:"id"`
	Lat      float64            `json:"lat"`
	Lon      float64            `json:"lon"`
	Band     string             `json:"band,omitempty"`
	Channels map[string]Channel `json:"channels,omitempty"`
}

// Catalog is the published solution, used only for scoring and display.
type Catalog struct {
	Time      float64 `json:"time"`
	Lat       float64 `json:"lat"`
	Lon       float64 `json:"lon"`
	DepthKm   float64 `json:"depthKm"`
	Magnitude float64 `json:"magnitude"`
}

// Manifest describes a bundle.
type Manifest struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	EventID   string    `json:"eventId"`
	Place     string    `json:"place"`
	StartTime float64   `json:"startTime"`
	EndTime   float64   `json:"endTime"`
	Catalog   *Catalog  `json:"catalog"`
	Stations  []Station `json:"stations"`
	Source    string    `json:"source"`
}

// Second is one station-second of raw counts.
type Second struct {
	Counts [3][]int32
	Mask   [3][]byte
}

// Bundle is a loaded recording, cut into aligned one-second pieces.
type Bundle struct {
	Manifest Manifest
	seconds  map[string]map[int64]*Second
}

// List returns the manifests of every bundle in a folder.
func List(dir string) ([]Manifest, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*", "manifest.json"))
	if err != nil {
		return nil, err
	}
	var out []Manifest
	for _, f := range files {
		m, err := readManifest(f)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartTime < out[j].StartTime })
	return out, nil
}

func readManifest(path string) (m Manifest, err error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return m, err
	}
	if err = json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("%s: %w", path, err)
	}
	return m, nil
}

// Load reads one bundle. id must be a plain folder name.
func Load(dir, id string) (*Bundle, error) {
	if id == "" || filepath.Base(id) != id || id == "." || id == ".." {
		return nil, errors.New("bad replay id")
	}
	m, err := readManifest(filepath.Join(dir, id, "manifest.json"))
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, id, "waveforms.mseed"))
	if err != nil {
		return nil, err
	}
	b := &Bundle{Manifest: m, seconds: map[string]map[int64]*Second{}}
	for len(raw) > 0 {
		r, err := mseed.Parse(raw)
		if err != nil {
			if r == nil || r.Length == 0 {
				return nil, fmt.Errorf("%s: %w", id, err)
			}
		} else if r.SampleRate == seis.Rate {
			b.add(r)
		}
		raw = raw[r.Length:]
	}
	return b, nil
}

func (b *Bundle) add(r *mseed.Record) {
	c := seis.ComponentIndex(r.Channel[len(r.Channel)-1:])
	if c < 0 {
		return
	}
	id := r.Network + "." + r.Station
	st := b.seconds[id]
	if st == nil {
		st = map[int64]*Second{}
		b.seconds[id] = st
	}
	first := mseed.Index(r.Start, seis.Rate)
	for i, v := range r.Samples {
		k := first + int64(i)
		s := st[k/seis.Rate]
		if s == nil {
			s = NewSecond()
			st[k/seis.Rate] = s
		}
		j := int(k % seis.Rate)
		s.Counts[c][j] = v
		seis.SetBit(s.Mask[c], j)
	}
}

// NewSecond returns an empty second: all samples missing.
func NewSecond() *Second {
	s := &Second{}
	for c := range s.Counts {
		s.Counts[c] = make([]int32, seis.Rate)
		s.Mask[c] = make([]byte, (seis.Rate+7)/8)
	}
	return s
}

// Complete reports whether every sample of every component is present.
func (s *Second) Complete() bool {
	for c := range s.Mask {
		for i := range seis.Rate {
			if !seis.Bit(s.Mask[c], i) {
				return false
			}
		}
	}
	return true
}

// Packet builds the message for one station-second, or nil if nothing was
// recorded.
func (b *Bundle) Packet(runID string, st *Station, seq int64) *qwv1.RawPacket {
	s := b.seconds[st.ID][seq]
	if s == nil {
		return nil
	}
	return MakePacket(runID, st, seq, s)
}

// MakePacket turns a second of samples into a message. Replay and the live feed
// both go through here, so later services cannot tell them apart.
func MakePacket(runID string, st *Station, seq int64, s *Second) *qwv1.RawPacket {
	p := &qwv1.RawPacket{
		Meta:    &qwv1.Meta{RunId: runID, MessageId: seis.ID("raw", runID, st.ID, seq), SensorTimeNs: seq * 1e9},
		Station: st.ID, SampleRate: seis.Rate, Sequence: seq, Sensor: qwv1.SensorType_SENSOR_TYPE_BROADBAND,
	}
	if st.Band == "HN" {
		p.Sensor = qwv1.SensorType_SENSOR_TYPE_STRONG_MOTION
	}
	for c, code := range seis.Components {
		p.Components = append(p.Components, &qwv1.Component{Code: code, Counts: s.Counts[c], Mask: s.Mask[c], Sensitivity: st.Channels[code].Sensitivity})
	}
	return p
}

// Validate explains why a packet cannot be used, or returns "".
func Validate(p *qwv1.RawPacket) string {
	switch {
	case p.Meta == nil || p.Meta.RunId == "":
		return "missing run id"
	case p.Station == "":
		return "missing station"
	case p.SampleRate != seis.Rate:
		return "unsupported sample rate"
	case len(p.Components) != 3:
		return "needs three components"
	}
	for _, c := range p.Components {
		if len(c.Counts) != seis.Rate || len(c.Mask) != (seis.Rate+7)/8 {
			return "wrong sample count"
		}
		if c.Sensitivity == 0 {
			return "unknown sensitivity"
		}
	}
	return ""
}
