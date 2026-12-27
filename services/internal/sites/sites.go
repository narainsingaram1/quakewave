// Package sites loads the station network and the cities shown with countdowns.
package sites

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/quakewave/quakewave/services/internal/assoc"
)

// Station is one site in the fixed network.
type Station struct {
	ID  string  `json:"id"`
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
}

// Target is a city.
type Target struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	Population int     `json:"population"`
}

// Load reads both lists from the data folder.
func Load(data string) (stations []Station, targets []Target, err error) {
	var n struct {
		Stations []Station `json:"stations"`
	}
	if err = read(filepath.Join(data, "stations", "network.json"), &n); err != nil {
		return
	}
	// The public feed carries some stations outside the fixed network.
	live, err := Live(data)
	if err != nil {
		return
	}
	known := map[string]bool{}
	for _, s := range n.Stations {
		known[s.ID] = true
	}
	for _, s := range live {
		if !known[s.ID] {
			n.Stations = append(n.Stations, s)
		}
	}
	var t struct {
		Targets []Target `json:"targets"`
	}
	err = read(filepath.Join(data, "targets.json"), &t)
	return n.Stations, t.Targets, err
}

// Live lists the stations on the public feed.
func Live(data string) ([]Station, error) {
	var n struct {
		Stations []Station `json:"stations"`
	}
	err := read(filepath.Join(data, "stations", "live.json"), &n)
	return n.Stations, err
}

func read(path string, v any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, v)
}

// ForAssoc converts to the associator's types.
func ForAssoc(ss []Station, ts []Target) (a []assoc.Station, b []assoc.Target) {
	for _, s := range ss {
		a = append(a, assoc.Station{ID: s.ID, Lat: s.Lat, Lon: s.Lon})
	}
	for _, t := range ts {
		b = append(b, assoc.Target{ID: t.ID, Lat: t.Lat, Lon: t.Lon})
	}
	return
}
