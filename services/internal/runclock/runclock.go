// Package runclock maps wall time to the sensor clock of a replay.
package runclock

import (
	"sync"
	"time"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
)

// SensorAt converts a wall-clock moment to sensor time for a run.
func SensorAt(r *qwv1.RunState, wall time.Time) int64 {
	if r.Status != qwv1.RunStatus_RUN_STATUS_RUNNING {
		return r.ClockSensorNs
	}
	return r.ClockSensorNs + int64(float64(wall.UnixNano()-r.ClockWallNs)*r.Speed)
}

// WallAt converts sensor time back to a wall-clock moment for a running run.
func WallAt(r *qwv1.RunState, sensor int64) time.Time {
	return time.Unix(0, r.ClockWallNs+int64(float64(sensor-r.ClockSensorNs)/r.Speed))
}

// Tracker keeps the newest state of every run.
type Tracker struct {
	mu   sync.RWMutex
	runs map[string]*qwv1.RunState
}

// NewTracker returns an empty tracker.
func NewTracker() *Tracker { return &Tracker{runs: map[string]*qwv1.RunState{}} }

// Set stores a run's state.
func (t *Tracker) Set(r *qwv1.RunState) {
	t.mu.Lock()
	t.runs[r.RunId] = r
	t.mu.Unlock()
}

// Get returns a run's state, or nil.
func (t *Tracker) Get(id string) *qwv1.RunState {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.runs[id]
}

// Now is the run's current sensor time, or 0 when the run is unknown.
func (t *Tracker) Now(id string) int64 {
	if r := t.Get(id); r != nil {
		return SensorAt(r, time.Now())
	}
	return 0
}

// All returns every known run.
func (t *Tracker) All() []*qwv1.RunState {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make([]*qwv1.RunState, 0, len(t.runs))
	for _, r := range t.runs {
		out = append(out, r)
	}
	return out
}
