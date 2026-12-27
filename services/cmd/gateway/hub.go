package main

import (
	"encoding/json"
	"math"
	"sync"
	"time"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/alert"
	"github.com/quakewave/quakewave/services/internal/runclock"
	"github.com/quakewave/quakewave/services/internal/seis"
	"github.com/quakewave/quakewave/services/internal/store"
)

// Times sent to browsers are milliseconds on the sensor clock.
func ms(ns int64) float64 { return math.Round(float64(ns)/1e5) / 10 }

type runView struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	Status     string   `json:"status"`
	ReplayID   string   `json:"replayId,omitempty"`
	Wall       float64  `json:"wall"`
	Sensor     float64  `json:"sensor"`
	Speed      float64  `json:"speed"`
	End        float64  `json:"end,omitempty"`
	Dropped    []string `json:"dropped"`
	AddedDelay float64  `json:"addedDelay"`
	Faults     []string `json:"faults"`
}

type targetView struct {
	ID string  `json:"id"`
	S  float64 `json:"s"`
	Km float64 `json:"km"`
}

type arrivalView struct {
	Station string  `json:"station"`
	T       float64 `json:"t"`
	Km      float64 `json:"km"`
	Mag     float64 `json:"mag,omitempty"`
}

type eventView struct {
	ID              string        `json:"id"`
	Revision        uint32        `json:"revision"`
	State           string        `json:"state"`
	Origin          float64       `json:"origin"`
	Lat             float64       `json:"lat"`
	Lon             float64       `json:"lon"`
	Depth           float64       `json:"depth"`
	ErrorKm         float64       `json:"errorKm"`
	Mag             float64       `json:"mag"`
	MagError        float64       `json:"magError"`
	Used            uint32        `json:"used"`
	Silent          uint32        `json:"silent"`
	CoverageReduced bool          `json:"coverageReduced"`
	Decided         float64       `json:"decided"`
	Received        float64       `json:"received"` // sensor clock when the gateway had it
	Model           string        `json:"model"`
	Targets         []targetView  `json:"targets"`
	Arrivals        []arrivalView `json:"arrivals"`
	// For browsers that join late: when the first alert went out, and how the
	// estimate has moved since.
	AlertedAt *float64   `json:"alertedAt"`
	History   []stepView `json:"history"`
}

type stepView struct {
	At       float64 `json:"at"`
	Mag      float64 `json:"mag"`
	Revision uint32  `json:"revision"`
}

type pickView struct {
	Station string  `json:"station"`
	Phase   string  `json:"phase"`
	T       float64 `json:"t"`
	Conf    float64 `json:"conf"`
}

type healthView struct {
	Station string  `json:"station"`
	OK      bool    `json:"ok"`
	Reason  string  `json:"reason,omitempty"`
	Delay   float64 `json:"delay"`
}

type waveView struct {
	Station string    `json:"station"`
	T       float64   `json:"t"`
	V       []float64 `json:"v"`
}

type scorerView struct {
	Name  string `json:"name"`
	Ready bool   `json:"ready"`
}

type systemView struct {
	Scorers  []scorerView `json:"scorers"`
	Database bool         `json:"database"`
	Packets  int64        `json:"packets"`
	Picks    int64        `json:"picks"`
	// Median milliseconds from packet accepted to pick, over recent picks.
	LatencyMs float64 `json:"latencyMs"`
}

// update is one numbered change. A browser that reconnects asks for everything
// after the last number it saw.
type update struct {
	Seq  uint64 `json:"seq"`
	Kind string `json:"kind"`
	Data any    `json:"data"`
}

type snapshot struct {
	Type   string       `json:"type"`
	Epoch  string       `json:"epoch"`
	Seq    uint64       `json:"seq"`
	Now    float64      `json:"now"` // server wall clock, to correct the browser's
	Run    *runView     `json:"run"`
	Events []*eventView `json:"events"`
	Picks  []pickView   `json:"picks"`
	Health []healthView `json:"health"`
	System systemView   `json:"system"`
}

const (
	historySize = 20000 // updates kept for catching up
	clientQueue = 512
)

type client struct {
	out    chan []byte
	closed bool
}

// feed is what one audience sees: the newest replay, or the live network.
type feed struct {
	mu      sync.Mutex
	epoch   string
	seq     uint64
	history []update
	clients map[*client]struct{}

	run     *qwv1.RunState
	events  map[string]*eventView
	order   []string
	states  map[string]qwv1.AlertState
	picks   map[string]pickView
	pickIDs []string
	health  map[string]healthView
	mean    map[string]float64
	system  systemView
	delays  []float64
}

func newFeed() *feed {
	f := &feed{epoch: seis.ID("epoch", time.Now().UnixNano()), clients: map[*client]struct{}{}}
	f.clear()
	return f
}

func (f *feed) clear() {
	f.events, f.order, f.states = map[string]*eventView{}, nil, map[string]qwv1.AlertState{}
	f.picks, f.pickIDs = map[string]pickView{}, nil
	f.health, f.mean, f.delays = map[string]healthView{}, map[string]float64{}, nil
	f.system.Packets, f.system.Picks, f.system.LatencyMs = 0, 0, 0
}

func viewRun(r *qwv1.RunState) *runView {
	if r == nil {
		return nil
	}
	v := &runView{ID: r.RunId, Kind: store.RunKind(r.Kind), Status: store.RunStatus(r.Status), ReplayID: r.ReplayId,
		Wall: ms(r.ClockWallNs), Sensor: ms(r.ClockSensorNs), Speed: r.Speed, End: ms(r.EndSensorNs),
		Dropped: r.DroppedStations, AddedDelay: r.AddedDelayS, Faults: r.Faults}
	if v.Dropped == nil {
		v.Dropped = []string{}
	}
	if v.Faults == nil {
		v.Faults = []string{}
	}
	return v
}

// push numbers an update, remembers it and sends it. The caller holds the lock.
func (f *feed) push(kind string, data any) {
	f.seq++
	u := update{f.seq, kind, data}
	f.history = append(f.history, u)
	if len(f.history) > historySize {
		f.history = append([]update(nil), f.history[historySize/4:]...)
	}
	f.send(map[string]any{"type": "update", "epoch": f.epoch, "seq": u.Seq, "kind": u.Kind, "data": u.Data})
}

func (f *feed) send(v any) {
	if len(f.clients) == 0 {
		return
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return
	}
	for c := range f.clients {
		select {
		case c.out <- raw:
		default:
			// Too slow: disconnect. It will reconnect and catch up.
			f.drop(c)
		}
	}
}

func (f *feed) drop(c *client) {
	if !c.closed {
		c.closed = true
		close(c.out)
		delete(f.clients, c)
	}
}

func (f *feed) snapshot() snapshot {
	s := snapshot{Type: "snapshot", Epoch: f.epoch, Seq: f.seq, Now: ms(time.Now().UnixNano()), Run: viewRun(f.run),
		Events: []*eventView{}, Picks: []pickView{}, Health: []healthView{}, System: f.system}
	for _, id := range f.order {
		s.Events = append(s.Events, f.events[id])
	}
	for _, id := range f.pickIDs {
		s.Picks = append(s.Picks, f.picks[id])
	}
	for _, h := range f.health {
		s.Health = append(s.Health, h)
	}
	return s
}

// join adds a browser. If it names a position we still remember, it gets only
// what it missed; otherwise it gets a full snapshot.
func (f *feed) join(epoch string, since uint64) (*client, [][]byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := &client{out: make(chan []byte, clientQueue)}
	f.clients[c] = struct{}{}
	var first [][]byte
	add := func(v any) {
		if raw, err := json.Marshal(v); err == nil {
			first = append(first, raw)
		}
	}
	oldest := f.seq + 1
	if len(f.history) > 0 {
		oldest = f.history[0].Seq
	}
	if epoch == f.epoch && since <= f.seq && since+1 >= oldest {
		missed := []update{}
		for _, u := range f.history {
			if u.Seq > since {
				missed = append(missed, u)
			}
		}
		add(map[string]any{"type": "catchup", "epoch": f.epoch, "seq": f.seq, "now": ms(time.Now().UnixNano()), "updates": missed})
	} else {
		add(f.snapshot())
	}
	return c, first
}

func (f *feed) leave(c *client) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.drop(c)
}

func (f *feed) onRun(r *qwv1.RunState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.run != nil && r.RunId < f.run.RunId {
		return // an older run
	}
	fresh := f.run == nil || f.run.RunId != r.RunId
	// Checkpoints arrive every second; only real changes are worth sending.
	same := !fresh && f.run.Status == r.Status && f.run.ClockWallNs == r.ClockWallNs && f.run.AddedDelayS == r.AddedDelayS && len(f.run.DroppedStations) == len(r.DroppedStations)
	f.run = r
	if fresh {
		f.clear()
	}
	if !same && !(r.Kind == qwv1.RunKind_RUN_KIND_LIVE && !fresh) {
		f.push("run", viewRun(r))
	}
}

func (f *feed) current(id string) bool { return f.run != nil && f.run.RunId == id }

func (f *feed) onEvent(e *qwv1.EventRevision) (qwv1.AlertState, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.current(e.Meta.RunId) {
		return 0, false
	}
	if old := f.events[e.EventId]; old != nil && old.Revision >= e.Revision {
		return 0, false // a repeat
	}
	state, ok := alert.Next(f.states[e.EventId], e)
	if !ok {
		return 0, false
	}
	f.states[e.EventId] = state
	v := &eventView{ID: e.EventId, Revision: e.Revision, State: alert.Name(state), Origin: ms(e.OriginTimeNs), Lat: e.Latitude, Lon: e.Longitude,
		Depth: e.DepthKm, ErrorKm: e.HorizontalErrorKm, Mag: e.Magnitude, MagError: e.MagnitudeError, Used: e.StationsUsed, Silent: e.StationsSilent,
		CoverageReduced: e.CoverageReduced, Decided: ms(e.DecidedTimeNs), Received: ms(runclock.SensorAt(f.run, time.Now())), Model: e.ModelVersion}
	for _, t := range e.Targets {
		v.Targets = append(v.Targets, targetView{t.TargetId, ms(t.SArrivalNs), t.EpicentralKm})
	}
	for _, a := range e.Arrivals {
		v.Arrivals = append(v.Arrivals, arrivalView{a.Station, ms(a.OnsetTimeNs), a.EpicentralKm, a.Magnitude})
	}
	if old := f.events[e.EventId]; old != nil {
		v.AlertedAt, v.History = old.AlertedAt, old.History
	} else {
		f.order = append(f.order, e.EventId)
	}
	if v.AlertedAt == nil && (state == alert.Issued || state == alert.Updated) {
		v.AlertedAt = &v.Received
	}
	v.History = append(v.History[:len(v.History):len(v.History)], stepView{v.Received, v.Mag, v.Revision})
	f.events[e.EventId] = v
	f.push("event", v)
	return state, true
}

func (f *feed) onPick(p *qwv1.Pick) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.current(p.Meta.RunId) {
		return
	}
	phase := "P"
	if p.Phase == qwv1.Phase_PHASE_S {
		phase = "S"
	}
	if h := p.Meta.Hops; len(h) >= 2 {
		f.delays = append(f.delays, float64(h[len(h)-1].PublishedNs-h[0].PublishedNs)/1e6)
		if len(f.delays) > 200 {
			f.delays = f.delays[100:]
		}
	}
	// Overlapping windows see the same arrival; show it once.
	key := p.Station + phase
	t := ms(p.OnsetTimeNs)
	if old, ok := f.picks[key]; ok && math.Abs(old.T-t) < 4000 {
		return
	}
	v := pickView{p.Station, phase, t, math.Round(float64(p.Confidence)*100) / 100}
	if _, ok := f.picks[key]; !ok {
		f.pickIDs = append(f.pickIDs, key)
	}
	f.picks[key] = v
	f.system.Picks++
	f.push("pick", v)
}

func (f *feed) onHealth(h *qwv1.StationHealth) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.current(h.Meta.RunId) {
		return
	}
	v := healthView{Station: h.Station, OK: h.Healthy, Delay: math.Round(h.DelayS*100) / 100}
	if !h.Healthy {
		v.Reason = h.Reason
	}
	old, seen := f.health[h.Station]
	f.health[h.Station] = v
	if !seen || old.OK != v.OK {
		f.push("health", v)
	}
}

// onWave sends a thinned trace. It is not numbered: a browser that was away has
// no use for old waveforms.
func (f *feed) onWave(p *qwv1.RawPacket) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.current(p.Meta.RunId) || len(p.Components) == 0 {
		return
	}
	f.system.Packets++
	z := p.Components[0]
	mean, ok := f.mean[p.Station]
	if !ok && len(z.Counts) > 0 {
		for _, c := range z.Counts {
			mean += float64(c)
		}
		mean /= float64(len(z.Counts))
	}
	const step = 4
	v := make([]float64, 0, len(z.Counts)/step)
	for i := 0; i+step <= len(z.Counts); i += step {
		peak := 0.0
		for _, c := range z.Counts[i : i+step] {
			mean += 0.0005 * (float64(c) - mean)
			if d := float64(c) - mean; math.Abs(d) > math.Abs(peak) {
				peak = d
			}
		}
		// Millimetres per second (squared), three significant figures.
		v = append(v, sig(peak/z.Sensitivity*1000))
	}
	f.mean[p.Station] = mean
	f.send(map[string]any{"type": "wave", "data": waveView{p.Station, float64(p.Sequence * 1000), v}})
}

func sig(x float64) float64 {
	if x == 0 {
		return 0
	}
	p := math.Pow10(2 - int(math.Floor(math.Log10(math.Abs(x)))))
	return math.Round(x*p) / p
}

func (f *feed) onSystem(scorers []scorerView, db bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.system.Scorers, f.system.Database = scorers, db
	if n := len(f.delays); n > 0 {
		d := append([]float64(nil), f.delays[max(0, n-60):]...)
		for i := 1; i < len(d); i++ {
			for j := i; j > 0 && d[j] < d[j-1]; j-- {
				d[j], d[j-1] = d[j-1], d[j]
			}
		}
		f.system.LatencyMs = math.Round(d[len(d)/2])
	}
	f.send(map[string]any{"type": "system", "data": f.system})
}
