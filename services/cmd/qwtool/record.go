package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/coder/websocket"

	"github.com/quakewave/quakewave/services/internal/geo"
	"github.com/quakewave/quakewave/services/internal/replay"
)

type recorded struct {
	At   float64         `json:"at"`
	Kind string          `json:"kind"`
	Data json.RawMessage `json:"data"`
}

type wave struct {
	Station string    `json:"station"`
	T       float64   `json:"t"`
	V       []float64 `json:"v"`
}

type trace struct {
	T0 float64   `json:"t0"`
	Hz int       `json:"hz"`
	V  []float64 `json:"v"`
}

// record listens to a gateway like a browser does and saves one replay, so the
// public site can show it without any servers.
func record(args []string) error {
	fs := flag.NewFlagSet("record", flag.ExitOnError)
	url := fs.String("url", "ws://localhost:8090/ws", "gateway WebSocket")
	data := fs.String("data", "../data", "data folder")
	out := fs.String("out", "", "file to write")
	runID := fs.String("run", "", "run to record")
	title := fs.String("title", "", "title shown to visitors")
	note := fs.String("note", "", "one sentence about this run")
	keep := fs.Int("traces", 26, "how many waveforms to keep")
	timeout := fs.Duration("timeout", 5*time.Minute, "give up after")
	_ = fs.Parse(args)
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, *url, nil)
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(64 << 20)

	var run struct {
		ID       string  `json:"id"`
		Status   string  `json:"status"`
		ReplayID string  `json:"replayId"`
		Wall     float64 `json:"wall"`
		Sensor   float64 `json:"sensor"`
		Speed    float64 `json:"speed"`
		End      float64 `json:"end"`
	}
	begin := 0.0
	now := func() float64 {
		return math.Round(run.Sensor + (float64(time.Now().UnixNano())/1e6-run.Wall)*run.Speed)
	}
	var updates []recorded
	waves := map[string]map[int64][]float64{}
	lastSystem := ""
	started := false
	setRun := func(raw json.RawMessage) bool {
		if json.Unmarshal(raw, &run) != nil {
			return false
		}
		if !started && run.ID == *runID {
			started, begin = true, run.Sensor
		}
		return started && run.Status == "ended"
	}
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			return fmt.Errorf("connection closed before the replay ended: %w", err)
		}
		var m struct {
			Type, Kind string
			Run, Data  json.RawMessage
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			return err
		}
		if m.Type == "snapshot" && len(m.Run) > 0 && string(m.Run) != "null" {
			setRun(m.Run)
			updates = append(updates, recorded{run.Sensor, "run", m.Run})
			var snap struct {
				Health []json.RawMessage `json:"health"`
			}
			_ = json.Unmarshal(raw, &snap)
			for _, h := range snap.Health {
				updates = append(updates, recorded{now(), "health", h})
			}
			continue
		}
		if m.Type == "update" && m.Kind == "run" {
			done := setRun(m.Data)
			if started {
				updates = append(updates, recorded{now(), "run", m.Data})
			}
			if done {
				break
			}
			continue
		}
		if !started {
			continue
		}
		switch m.Type {
		case "update":
			updates = append(updates, recorded{now(), m.Kind, m.Data})
		case "wave":
			var w wave
			if json.Unmarshal(m.Data, &w) == nil {
				if waves[w.Station] == nil {
					waves[w.Station] = map[int64][]float64{}
				}
				waves[w.Station][int64(w.T/1000)] = w.V
			}
		case "system":
			// Keep changes in the servers, not every heartbeat.
			var s struct {
				Scorers  json.RawMessage
				Database bool
			}
			_ = json.Unmarshal(m.Data, &s)
			key := fmt.Sprint(string(s.Scorers), s.Database)
			if key != lastSystem || len(updates)%40 == 0 {
				lastSystem = key
				updates = append(updates, recorded{now(), "system", m.Data})
			}
		}
	}
	b, err := replay.List(filepath.Join(*data, "replays"))
	if err != nil {
		return err
	}
	var man *replay.Manifest
	for i := range b {
		if b[i].ID == run.ReplayID {
			man = &b[i]
		}
	}
	if man == nil {
		return errors.New("the replay's manifest is missing")
	}
	type site struct {
		ID  string  `json:"id"`
		Lat float64 `json:"lat"`
		Lon float64 `json:"lon"`
	}
	var stations []site
	order := append([]replay.Station(nil), man.Stations...)
	dist := func(s replay.Station) float64 { return geo.DistanceKm(man.Catalog.Lat, man.Catalog.Lon, s.Lat, s.Lon) }
	sort.Slice(order, func(i, j int) bool { return dist(order[i]) < dist(order[j]) })
	for _, s := range order {
		stations = append(stations, site{s.ID, s.Lat, s.Lon})
	}
	// Traces evenly spread in distance, so the plot has no holes or pile-ups.
	traces := map[string]trace{}
	t0, end := int64(math.Ceil(begin/1000)), int64(run.End/1000)
	limit := math.Min(dist(order[len(order)-1]), 260)
	for i := range *keep {
		want := limit * float64(i) / float64(*keep-1)
		best, gap := "", 1e9
		for _, s := range order {
			if _, used := traces[s.ID]; used || len(waves[s.ID]) < int(end-t0)*3/4 {
				continue
			}
			if d := math.Abs(dist(s) - want); d < gap {
				best, gap = s.ID, d
			}
		}
		if best == "" || gap > limit/float64(*keep)*1.5 {
			continue
		}
		v := make([]float64, 0, (end-t0)*25)
		for q := t0; q < end; q++ {
			if x := waves[best][q]; len(x) == 25 {
				v = append(v, x...)
			} else {
				v = append(v, make([]float64, 25)...)
			}
		}
		traces[best] = trace{float64(t0 * 1000), 25, v}
	}
	file := map[string]any{"id": filepath.Base((*out)[:len(*out)-len(filepath.Ext(*out))]), "title": *title, "note": *note, "replayId": man.ID, "place": man.Place,
		"catalog": man.Catalog, "start": begin, "end": run.End, "recordedAt": time.Now().UTC().Format(time.RFC3339),
		"stations": stations, "updates": updates, "waves": traces}
	raw, err := json.Marshal(file)
	if err != nil {
		return err
	}
	fmt.Printf("%s: %d updates, %d traces, %.1f MB\n", *out, len(updates), len(traces), float64(len(raw))/1e6)
	return os.WriteFile(*out, raw, 0o644)
}
