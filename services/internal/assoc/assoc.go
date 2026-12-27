// Package assoc groups picks from several stations into one earthquake and
// estimates where it is, when it began and how big it is.
//
// It runs on event time: "now" is the newest sensor-clock time seen in the
// input, never the wall clock. The same picks therefore give the same answer
// at any replay speed and after a restart.
package assoc

import (
	"math"
	"slices"
	"sort"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/geo"
	"github.com/quakewave/quakewave/services/internal/seis"
	"github.com/quakewave/quakewave/services/internal/traveltime"
)

// Station is a sensor site the associator may expect to hear from.
type Station struct {
	ID       string
	Lat, Lon float64
}

// Target is a city shown with a countdown.
type Target struct {
	ID       string
	Lat, Lon float64
}

// Config holds every threshold. The values are tuned on validation earthquakes
// only and frozen before the benchmark runs.
type Config struct {
	MinStations int
	// Largest travel-time misfit for a pick to count as support, in seconds.
	Tolerance float64
	// Share of healthy stations inside the triggered area that must agree.
	MinHitRatio float64
	// Below this share an existing event is cancelled.
	CancelHitRatio float64
	// Coverage is reduced when fewer than this share of the stations within
	// CoverageKm of the source is healthy.
	MinCoverage float64
	CoverageKm  float64
	// Sources are looked for inside this box.
	Region Box
}

// Box is an area in degrees.
type Box struct{ MinLat, MaxLat, MinLon, MaxLon float64 }

// Southern California is where the system is tuned and measured. World lifts the
// limit, for tests on recordings from elsewhere.
var (
	SouthernCalifornia = Box{31.5, 37.5, -121.5, -113.5}
	World              = Box{-90, 90, -180, 180}
)

// DefaultConfig is what the services and the benchmark both use.
func DefaultConfig() Config {
	return Config{MinStations: 4, Tolerance: 1.3, MinHitRatio: 0.5, CancelHitRatio: 0.25, MinCoverage: 0.4, CoverageKm: 80, Region: SouthernCalifornia}
}

const (
	sec          = 1e9
	bufferS      = 40.0 // how long an unexplained pick is kept
	finalAfterS  = 45.0 // quiet time after which an event is final
	finalMaxS    = 150.0
	silentGraceS = 1.6 // a pick needs this long after onset to reach us
	maxArrivals  = 24  // the earliest arrivals decide the location
	sizedBy      = 16  // nearest measurements used for the magnitude
	coarse       = 0.1
	fine         = 0.02
	minDispS     = 0.4 // shortest P-wave snippet used for magnitude
	strongerBy   = 0.8 // magnitudes above an event before a new one is considered
	unsized      = 2.5 // stands in for an event whose size is still unknown
	searchDeg    = 1.6 // how far from the newest station a source is looked for
)

var searchDepths = []float64{3, 8, 14}

type arrival struct {
	station int
	onset   float64 // seconds, relative to the engine's epoch
	conf    float64
	// Peak displacement measurements, longest window last.
	disp []disp
	// Longest stretch of signal seen after the onset, measured or not.
	span float64
}

type disp struct{ pd, window float64 }

type event struct {
	id       string
	revision uint32
	status   qwv1.EventStatus
	arrivals map[int]*arrival
	loc      solution
	mag      float64
	magErr   float64
	last     *qwv1.EventRevision
	lastPick float64
	model    string
}

type solution struct {
	lat, lon, depth, origin float64
	rms, err                float64
	used, silent            int
	hitRatio                float64
	cost                    float64
}

// Engine associates picks for one run.
type Engine struct {
	cfg      Config
	tt       *traveltime.Table
	stations []Station
	index    map[string]int
	targets  []Target
	runID    string

	epoch   int64
	now     float64
	healthy []bool
	seen    []bool
	buffer  map[int]*arrival // newest unexplained P per station
	events  []*event
	model   string
}

// New creates an engine for one run.
func New(cfg Config, tt *traveltime.Table, stations []Station, targets []Target, runID string) *Engine {
	e := &Engine{cfg: cfg, tt: tt, stations: stations, targets: targets, runID: runID,
		index: map[string]int{}, buffer: map[int]*arrival{},
		healthy: make([]bool, len(stations)), seen: make([]bool, len(stations))}
	for i, s := range stations {
		e.index[s.ID] = i
	}
	return e
}

func (e *Engine) rel(ns int64) float64 { return float64(ns-e.epoch) / sec }
func (e *Engine) abs(s float64) int64  { return e.epoch + int64(math.Round(s*1e3))*1e6 }

// SetHealth records whether a station can be trusted to speak up. Silence from
// an unhealthy station means nothing.
func (e *Engine) SetHealth(station string, ok bool) {
	if i, found := e.index[station]; found {
		e.healthy[i], e.seen[i] = ok, true
	}
}

// Adopt restores an event published before a restart, so the engine carries on
// from its last revision instead of declaring it again.
func (e *Engine) Adopt(r *qwv1.EventRevision) {
	if e.epoch == 0 {
		e.epoch = r.OriginTimeNs
	}
	ev := &event{id: r.EventId, revision: r.Revision, status: r.Status, arrivals: map[int]*arrival{},
		mag: r.Magnitude, magErr: r.MagnitudeError, last: r, lastPick: e.rel(r.DecidedTimeNs), model: r.ModelVersion,
		loc: solution{lat: r.Latitude, lon: r.Longitude, depth: r.DepthKm, origin: e.rel(r.OriginTimeNs),
			err: r.HorizontalErrorKm, rms: r.RmsResidualS, used: int(r.StationsUsed), silent: int(r.StationsSilent), hitRatio: 1}}
	for _, a := range r.Arrivals {
		if i, ok := e.index[a.Station]; ok {
			ev.arrivals[i] = &arrival{station: i, onset: e.rel(a.OnsetTimeNs), conf: 1}
		}
	}
	for i, old := range e.events {
		if old.id == ev.id {
			if old.revision < ev.revision {
				e.events[i] = ev
			}
			return
		}
	}
	e.events = append(e.events, ev)
}

// Advance moves the clock and returns events that became final.
func (e *Engine) Advance(nowNs int64) []*qwv1.EventRevision {
	if e.epoch == 0 {
		e.epoch = nowNs
	}
	e.now = math.Max(e.now, e.rel(nowNs))
	for i, a := range e.buffer {
		if e.now-a.onset > bufferS {
			delete(e.buffer, i)
		}
	}
	return e.finish(e.now)
}

// Idle closes quiet events using the stations' clock. It leaves the engine's own
// clock alone: if scoring falls behind, stations must not look silent just
// because their picks are still on the way.
func (e *Engine) Idle(nowNs int64) []*qwv1.EventRevision {
	if e.epoch == 0 {
		return nil
	}
	return e.finish(e.rel(nowNs) - 10)
}

func (e *Engine) finish(now float64) []*qwv1.EventRevision {
	var out []*qwv1.EventRevision
	for _, ev := range e.events {
		if ev.status == qwv1.EventStatus_EVENT_STATUS_ACTIVE &&
			(now-ev.lastPick > finalAfterS || now-ev.loc.origin > finalMaxS) {
			ev.status = qwv1.EventStatus_EVENT_STATUS_FINAL
			e.now = math.Max(e.now, now)
			out = append(out, e.publish(ev))
		}
	}
	return out
}

// coverageReduced reports whether too few stations near a point are healthy.
func (e *Engine) coverageReduced(lat, lon float64) bool {
	total, ok := 0, 0
	for i, s := range e.stations {
		if geo.DistanceKm(lat, lon, s.Lat, s.Lon) <= e.cfg.CoverageKm {
			total++
			if e.healthy[i] {
				ok++
			}
		}
	}
	return ok < e.cfg.MinStations || float64(ok) < e.cfg.MinCoverage*float64(total)
}

// Pick feeds one detection in and returns any new event revisions.
func (e *Engine) Pick(p *qwv1.Pick) []*qwv1.EventRevision {
	out := e.Advance(max(p.AvailableTimeNs, p.WindowEndNs))
	i, ok := e.index[p.Station]
	if !ok {
		return out
	}
	e.model = p.ModelVersion
	a := &arrival{station: i, onset: e.rel(p.OnsetTimeNs), conf: float64(p.Confidence), span: float64(p.WindowEndNs-p.OnsetTimeNs) / sec}
	if p.PeakDisplacementM > 0 {
		a.disp = []disp{{p.PeakDisplacementM, float64(p.DisplacementWindowS)}}
	}

	// 1. Does a known earthquake already explain it?
	for _, ev := range slices.Backward(e.events) {
		if r, claimed := e.offer(ev, a, p.Phase); claimed {
			if r != nil {
				out = append(out, r)
			}
			return out
		}
	}
	if p.Phase != qwv1.Phase_PHASE_P {
		return out // S-waves alone never start an event
	}
	// 2. Otherwise hold it and see whether enough stations now agree.
	if old, dup := e.buffer[i]; dup && math.Abs(old.onset-a.onset) < 3 {
		merge(old, a)
	} else {
		e.buffer[i] = a
	}
	if r := e.declare(e.buffer[i]); r != nil {
		out = append(out, r)
	}
	return out
}

// merge folds a later look at the same arrival into the first one.
func merge(old, a *arrival) {
	old.disp = append(old.disp, a.disp...)
	old.span = math.Max(old.span, a.span)
	if a.conf > old.conf {
		old.conf = a.conf
	}
	// Later windows see more signal, so nudge the onset towards them.
	old.onset += 0.3 * (a.onset - old.onset)
}

// offer asks whether an event explains an arrival, updating it if so.
func (e *Engine) offer(ev *event, a *arrival, ph qwv1.Phase) (*qwv1.EventRevision, bool) {
	s := e.stations[a.station]
	d := geo.DistanceKm(ev.loc.lat, ev.loc.lon, s.Lat, s.Lon)
	tp := ev.loc.origin + e.tt.P(d, ev.loc.depth)
	ts := ev.loc.origin + e.tt.S(d, ev.loc.depth)
	tol := e.cfg.Tolerance + 0.02*(tp-ev.loc.origin) + math.Min(2, ev.loc.err/12)
	if a.onset < tp-tol || a.onset > ts+25+0.3*(ts-tp) {
		return nil, false
	}
	if ev.status != qwv1.EventStatus_EVENT_STATUS_ACTIVE {
		return nil, ev.status == qwv1.EventStatus_EVENT_STATUS_FINAL || math.Abs(a.onset-tp) < tol
	}
	if ph == qwv1.Phase_PHASE_P && math.Abs(a.onset-tp) <= tol {
		if old, dup := ev.arrivals[a.station]; dup {
			if math.Abs(old.onset-a.onset) < 3 {
				merge(old, a)
			}
		} else {
			ev.arrivals[a.station] = a
			ev.lastPick = e.now
		}
		delete(e.buffer, a.station)
		return e.update(ev), true
	}
	// A later arrival far stronger than this earthquake can explain is not its
	// coda. It may be the mainshock after a foreshock, so let it stand alone.
	if ph == qwv1.Phase_PHASE_P && a.onset > tp+tol && math.Abs(a.onset-ts) > 2+0.08*(ts-tp) {
		if m, w := e.stationMagnitude(a, ev.loc); w > 0 && m > math.Max(ev.mag, unsized)+strongerBy {
			return nil, false
		}
	}
	// Coda or an S-wave: explained, but it adds nothing to the location.
	return nil, true
}

// declare looks for an earthquake that explains a new pick together with others.
func (e *Engine) declare(first *arrival) *qwv1.EventRevision {
	// Two stations can only share a P-wave if the gap between their picks is
	// no longer than the wave needs to cross from one to the other. This rules
	// out nearly all noise before the expensive search.
	at := e.stations[first.station]
	arr := []*arrival{}
	for _, a := range e.buffer {
		st := e.stations[a.station]
		if d := geo.DistanceKm(at.Lat, at.Lon, st.Lat, st.Lon); math.Abs(a.onset-first.onset) <= d/5.5+2*e.cfg.Tolerance {
			arr = append(arr, a)
		}
	}
	if len(arr) < e.cfg.MinStations {
		return nil
	}
	// Keep the stations nearest to the new pick. Going by time instead would
	// let stray picks from far away crowd out the real ones.
	slices.SortFunc(arr, func(a, b *arrival) int {
		sa, sb := e.stations[a.station], e.stations[b.station]
		return cmpFloat(geo.DistanceKm(at.Lat, at.Lon, sa.Lat, sa.Lon), geo.DistanceKm(at.Lat, at.Lon, sb.Lat, sb.Lon))
	})
	if len(arr) > maxArrivals {
		arr = arr[:maxArrivals]
	}
	sortArrivals(arr)
	loc, support := e.locate(arr, nil, at)
	if len(support) < e.cfg.MinStations || loc.hitRatio < e.cfg.MinHitRatio {
		return nil
	}
	// A poor first location can leave some arrivals unexplained. If they fit an
	// earthquake we already know about, improve that one; never declare twice.
	for _, ev := range e.events {
		if ev.status == qwv1.EventStatus_EVENT_STATUS_CANCELLED {
			continue
		}
		if e.isLargerAftermath(ev, loc, support) {
			continue
		}
		if math.Abs(ev.loc.origin-loc.origin) < 20 && geo.DistanceKm(ev.loc.lat, ev.loc.lon, loc.lat, loc.lon) < 150 {
			for _, a := range support {
				delete(e.buffer, a.station)
				if _, dup := ev.arrivals[a.station]; !dup && ev.status == qwv1.EventStatus_EVENT_STATUS_ACTIVE {
					ev.arrivals[a.station] = a
				}
			}
			if ev.status != qwv1.EventStatus_EVENT_STATUS_ACTIVE {
				return nil
			}
			return e.update(ev)
		}
	}
	ev := &event{status: qwv1.EventStatus_EVENT_STATUS_ACTIVE, arrivals: map[int]*arrival{}, lastPick: e.now}
	for _, a := range support {
		ev.arrivals[a.station] = a
		delete(e.buffer, a.station)
	}
	ev.loc = loc
	// Built from the earliest pick, which a rebuilt engine sees again.
	slot := int64(math.Floor(float64(e.abs(support[0].onset)) / 10e9))
	ev.id = seis.ID("event", e.runID, e.stations[support[0].station].ID, slot)
	// A mainshock can reach the same station in the same slot as its foreshock.
	for n := 2; slices.ContainsFunc(e.events, func(o *event) bool { return o.id == ev.id }); n++ {
		ev.id = seis.ID("event", e.runID, e.stations[support[0].station].ID, slot, n)
	}
	ev.mag, ev.magErr = e.magnitude(ev)
	e.events = append(e.events, ev)
	return e.publish(ev)
}

// isLargerAftermath reports whether arrivals form a separate, clearly larger
// earthquake that began after a known one.
func (e *Engine) isLargerAftermath(ev *event, loc solution, support []*arrival) bool {
	if loc.origin-ev.loc.origin < 2.5 {
		return false
	}
	next := &event{loc: loc, arrivals: map[int]*arrival{}}
	for _, a := range support {
		next.arrivals[a.station] = a
	}
	m, _ := e.magnitude(next)
	return m > math.Max(ev.mag, unsized)+strongerBy-0.2
}

func sortArrivals(arr []*arrival) {
	slices.SortFunc(arr, func(a, b *arrival) int {
		if a.onset != b.onset {
			return cmpFloat(a.onset, b.onset)
		}
		return a.station - b.station
	})
}

func (e *Engine) update(ev *event) *qwv1.EventRevision {
	if len(ev.arrivals) < e.cfg.MinStations {
		return nil // adopted moments ago; wait for its picks to come back
	}
	arr := make([]*arrival, 0, len(ev.arrivals))
	for _, a := range ev.arrivals {
		arr = append(arr, a)
	}
	sortArrivals(arr)
	if len(arr) > maxArrivals {
		arr = arr[:maxArrivals] // the nearest stations carry the information
	}
	loc, support := e.locate(arr, &ev.loc, Station{})
	if len(support) >= e.cfg.MinStations {
		ev.loc = loc
	}
	if ev.loc.hitRatio < e.cfg.CancelHitRatio {
		ev.status = qwv1.EventStatus_EVENT_STATUS_CANCELLED
		return e.publish(ev)
	}
	if m, me := e.magnitude(ev); me > 0 || e.tooSmallToMeasure(ev) {
		ev.mag, ev.magErr = m, me // an early size that did not hold up is withdrawn
	}
	if e.changed(ev) {
		return e.publish(ev)
	}
	return nil
}

// changed decides whether an update is worth telling anyone about.
func (e *Engine) changed(ev *event) bool {
	l := ev.last
	if l == nil {
		return true
	}
	since := e.now - e.rel(l.DecidedTimeNs)
	moved := geo.DistanceKm(ev.loc.lat, ev.loc.lon, l.Latitude, l.Longitude)
	dm := math.Abs(ev.mag - l.Magnitude)
	dt := math.Abs(ev.loc.origin - e.rel(l.OriginTimeNs))
	if since < 0.5 {
		return false
	}
	if l.Magnitude == 0 && ev.mag > 0 || dm >= 0.3 || moved >= 15 {
		return true
	}
	if since < 2 {
		return false
	}
	grew := len(ev.arrivals) >= int(l.StationsUsed)*3/2+1
	return dm >= 0.15 || moved >= 4 || dt >= 0.8 || grew && since > 4
}

// locate grid-searches for the source that best explains the arrivals. Stations
// that should have triggered and did not count against a candidate.
//
// With a prior solution it searches around that, otherwise around a station.
func (e *Engine) locate(arr []*arrival, prior *solution, o Station) (solution, []*arrival) {
	best := solution{cost: math.Inf(1)}
	try := func(lat, lon, depth float64) {
		if s := e.score(arr, lat, lon, depth, best.cost); s.cost < best.cost {
			best = s
		}
	}
	if prior == nil {
		in := e.cfg.Region
		for lat := math.Max(in.MinLat, o.Lat-searchDeg); lat <= math.Min(in.MaxLat, o.Lat+searchDeg); lat += coarse {
			for lon := math.Max(in.MinLon, o.Lon-searchDeg); lon <= math.Min(in.MaxLon, o.Lon+searchDeg); lon += coarse {
				try(lat, lon, 8)
			}
		}
	} else {
		for la := -4; la <= 4; la++ {
			for lo := -4; lo <= 4; lo++ {
				try(prior.lat+float64(la)*coarse, prior.lon+float64(lo)*coarse, 8)
			}
		}
	}
	c := best
	for la := -6; la <= 6; la++ {
		for lo := -6; lo <= 6; lo++ {
			for _, z := range searchDepths {
				try(c.lat+float64(la)*fine, c.lon+float64(lo)*fine, z)
			}
		}
	}
	best.err = e.uncertainty(arr, best)
	var support []*arrival
	for _, a := range arr {
		if math.Abs(e.residual(a, best)) <= e.cfg.Tolerance {
			support = append(support, a)
		}
	}
	e.evidence(arr, support, &best)
	return best, support
}

func (e *Engine) residual(a *arrival, s solution) float64 {
	st := e.stations[a.station]
	return a.onset - s.origin - e.tt.P(geo.DistanceKm(s.lat, s.lon, st.Lat, st.Lon), s.depth)
}

// score rates one candidate source. It stops early once it cannot beat limit.
func (e *Engine) score(arr []*arrival, lat, lon, depth, limit float64) solution {
	var buf [64]float64
	o := buf[:0]
	far := 0.0
	for _, a := range arr {
		st := e.stations[a.station]
		d := geo.DistanceKm(lat, lon, st.Lat, st.Lon)
		far = math.Max(far, d)
		o = append(o, a.onset-e.tt.P(d, depth))
	}
	var buf2 [64]float64
	sorted := append(buf2[:0], o...)
	slices.Sort(sorted)
	// The origin time that the most arrivals agree on within the tolerance.
	origin, support := sorted[len(sorted)/2], 0
	for i := range sorted {
		j := sort.SearchFloat64s(sorted, sorted[i]+2*e.cfg.Tolerance)
		if j-i > support {
			support, origin = j-i, sorted[(i+j-1)/2]
		}
	}
	cost, sq := 0.0, 0.0
	for i := range o {
		r := math.Abs(o[i] - origin)
		cost += math.Min(r, 2*e.cfg.Tolerance)
		if r <= e.cfg.Tolerance {
			sq += r * r
		}
	}
	s := solution{lat: lat, lon: lon, depth: depth, origin: origin, used: support}
	s.rms = math.Sqrt(sq / math.Max(1, float64(support)))
	// Arrivals left unexplained hurt more than small misfits. The slight pull
	// towards the triggered stations settles otherwise open solutions.
	s.cost = cost/float64(len(arr)) + 0.6*float64(len(arr)-support)/float64(len(arr)) + far*0.0006
	if s.cost < limit {
		s.cost += 0.12 * e.silentPenalty(arr, s)
	}
	return s
}

// silentPenalty counts healthy stations close to the source that should have
// reported by now but have not, each at most once and at most three in all.
func (e *Engine) silentPenalty(arr []*arrival, s solution) float64 {
	n := 0.0
	for i, st := range e.stations {
		if !e.healthy[i] {
			continue
		}
		if math.Abs(st.Lat-s.lat) > 0.6 || math.Abs(st.Lon-s.lon) > 0.7 {
			continue
		}
		d := geo.DistanceKm(s.lat, s.lon, st.Lat, st.Lon)
		if d > 60 || s.origin+e.tt.P(d, s.depth) > e.now-silentGraceS {
			continue
		}
		hit := false
		for _, a := range arr {
			if a.station == i {
				hit = true
				break
			}
		}
		if !hit {
			if n++; n >= 3 {
				break
			}
		}
	}
	return n
}

// evidence measures how many of the stations the P-wave has already passed
// actually triggered.
func (e *Engine) evidence(arr, support []*arrival, s *solution) {
	s.used = len(support)
	if len(support) == 0 {
		return
	}
	var d []float64
	hit := map[int]bool{}
	for _, a := range support {
		st := e.stations[a.station]
		d = append(d, geo.DistanceKm(s.lat, s.lon, st.Lat, st.Lon))
		hit[a.station] = true
	}
	sort.Float64s(d)
	// Judge inside the area that has triggered. Small earthquakes never reach
	// distant stations, so their silence is not evidence.
	reach := d[min(len(d)-1, max(3, len(d)*3/4))]
	inside, silent := 0, 0
	for i, st := range e.stations {
		dist := geo.DistanceKm(s.lat, s.lon, st.Lat, st.Lon)
		if dist > reach+1e-6 {
			continue
		}
		if hit[i] {
			inside++
		} else if e.healthy[i] && s.origin+e.tt.P(dist, s.depth) < e.now-silentGraceS {
			silent++
		}
	}
	s.silent = silent
	s.hitRatio = float64(inside) / math.Max(1, float64(inside+silent))
}

// uncertainty is the radius over which the misfit stays close to its minimum.
func (e *Engine) uncertainty(arr []*arrival, s solution) float64 {
	limit := s.cost + 0.12
	worst := 1.5
	for k := 0; k < 8; k++ {
		sin, cos := math.Sincos(float64(k) * math.Pi / 4)
		for _, r := range []float64{3, 6, 10, 16, 25, 40, 60, 90} {
			c := e.score(arr, s.lat+r*cos/111.2, s.lon+r*sin/(111.2*math.Cos(s.lat*math.Pi/180)), s.depth, limit)
			if c.cost > limit {
				break
			}
			worst = math.Max(worst, r)
		}
	}
	return worst
}

// magnitude uses the peak-displacement relationship of Kuyuk & Allen (2013):
//
//	M = 5.39 + 1.23 log10(Pd) + 1.38 log10(R)
//
// with Pd in cm and R the epicentral distance in km. It saturates early in very
// large earthquakes, which is why the error grows for short windows.
func (e *Engine) magnitude(ev *event) (float64, float64) {
	type reading struct{ km, m, window float64 }
	var near []reading
	for _, a := range ev.arrivals {
		if m, w := e.stationMagnitude(a, ev.loc); w > 0 {
			st := e.stations[a.station]
			near = append(near, reading{geo.DistanceKm(ev.loc.lat, ev.loc.lon, st.Lat, st.Lon), m, w})
		}
	}
	slices.SortFunc(near, func(a, b reading) int { return cmpFloat(a.km, b.km) })
	var ms []float64
	longest := 0.0
	for _, r := range near[:min(len(near), sizedBy)] {
		ms = append(ms, r.m)
		longest = math.Max(longest, r.window)
	}
	if len(ms) == 0 || e.tooSmallToMeasure(ev) {
		return 0, 0
	}
	sort.Float64s(ms)
	m := ms[len(ms)/2]
	if len(ms)%2 == 0 {
		m = (m + ms[len(ms)/2-1]) / 2
	}
	short := 0.0
	if longest < 3 {
		short = 0.25 * (3 - longest) / 3
	}
	return math.Round(m*100) / 100, math.Sqrt(0.31*0.31/float64(len(ms)) + 0.25*0.25 + short*short)
}

// tooSmallToMeasure reports whether most nearby stations saw the P-wave but no
// clear displacement. The few that did are then the noisy ones, and using only
// them would make a tiny earthquake look large.
func (e *Engine) tooSmallToMeasure(ev *event) bool {
	type site struct {
		km       float64
		measured bool
	}
	var near []site
	for _, a := range ev.arrivals {
		if a.span < 0.8 {
			continue // too early to tell
		}
		st := e.stations[a.station]
		near = append(near, site{geo.DistanceKm(ev.loc.lat, ev.loc.lon, st.Lat, st.Lon), len(a.disp) > 0})
	}
	if len(near) < 3 {
		return false
	}
	slices.SortFunc(near, func(a, b site) int { return cmpFloat(a.km, b.km) })
	near = near[:min(len(near), 8)]
	n := 0
	for _, s := range near {
		if s.measured {
			n++
		}
	}
	return 2*n < len(near)
}

func (e *Engine) stationMagnitude(a *arrival, s solution) (float64, float64) {
	st := e.stations[a.station]
	d := geo.DistanceKm(s.lat, s.lon, st.Lat, st.Lon)
	sp := e.tt.S(d, s.depth) - e.tt.P(d, s.depth)
	pd, window := 0.0, 0.0
	for _, x := range a.disp {
		// Leave out windows that may already contain the S-wave.
		if x.window >= minDispS && x.window <= math.Max(sp*0.95, minDispS) && x.window > window {
			pd, window = x.pd, x.window
		}
	}
	if pd <= 0 || d > 250 {
		return 0, 0
	}
	return 5.39 + 1.23*math.Log10(pd*100) + 1.38*math.Log10(math.Max(d, 3)), window
}

func (e *Engine) publish(ev *event) *qwv1.EventRevision {
	ev.revision++
	if ev.model == "" {
		ev.model = e.model
	}
	l := ev.loc
	r := &qwv1.EventRevision{
		Meta: &qwv1.Meta{SchemaVersion: seis.SchemaVersion, RunId: e.runID, SensorTimeNs: e.abs(e.now),
			MessageId: seis.ID("rev", e.runID, ev.id, ev.revision)},
		Region: seis.Region, EventId: ev.id, Revision: ev.revision, Status: ev.status,
		OriginTimeNs: e.abs(l.origin), Latitude: round(l.lat, 4), Longitude: round(l.lon, 4), DepthKm: l.depth,
		HorizontalErrorKm: l.err, Magnitude: ev.mag, MagnitudeError: round(ev.magErr, 3),
		StationsUsed: uint32(len(ev.arrivals)), StationsSilent: uint32(l.silent), RmsResidualS: round(l.rms, 3),
		DecidedTimeNs: e.abs(e.now), ModelVersion: ev.model, CoverageReduced: e.coverageReduced(l.lat, l.lon),
	}
	for _, a := range ev.arrivals {
		st := e.stations[a.station]
		m, _ := e.stationMagnitude(a, l)
		r.Arrivals = append(r.Arrivals, &qwv1.StationArrival{Station: st.ID, OnsetTimeNs: e.abs(a.onset),
			ResidualS: round(e.residual(a, l), 3), EpicentralKm: round(geo.DistanceKm(l.lat, l.lon, st.Lat, st.Lon), 1), Magnitude: round(m, 2)})
	}
	slices.SortFunc(r.Arrivals, func(a, b *qwv1.StationArrival) int { return cmpFloat(a.EpicentralKm, b.EpicentralKm) })
	for _, t := range e.targets {
		d := geo.DistanceKm(l.lat, l.lon, t.Lat, t.Lon)
		r.Targets = append(r.Targets, &qwv1.TargetArrival{TargetId: t.ID, EpicentralKm: round(d, 1), SArrivalNs: e.abs(l.origin + e.tt.S(d, l.depth))})
	}
	ev.last = r
	return r
}

func round(v float64, places int) float64 {
	p := math.Pow10(places)
	return math.Round(v*p) / p
}

func cmpFloat(a, b float64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}
