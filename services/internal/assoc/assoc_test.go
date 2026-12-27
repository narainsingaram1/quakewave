package assoc

import (
	"math"
	"math/rand"
	"sort"
	"testing"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/geo"
	"github.com/quakewave/quakewave/services/internal/traveltime"
)

const t0 = int64(1_600_000_000e9)

var tt = traveltime.New()

func network() (s []Station) {
	for i := 0; i < 12; i++ {
		for j := 0; j < 12; j++ {
			s = append(s, Station{ID: string(rune('A'+i)) + string(rune('A'+j)), Lat: 33 + float64(i)*0.27, Lon: -119.5 + float64(j)*0.3})
		}
	}
	return
}

type quake struct{ lat, lon, depth, mag, reach float64 }

// picks simulates what the scorer would send for one earthquake.
func picks(q quake, stations []Station, seed int64) (out []*qwv1.Pick) {
	r := rand.New(rand.NewSource(seed))
	for _, s := range stations {
		d := geo.DistanceKm(q.lat, q.lon, s.Lat, s.Lon)
		if d > q.reach {
			continue
		}
		onset := tt.P(d, q.depth) + r.NormFloat64()*0.08
		pd := math.Pow(10, (q.mag-5.39-1.38*math.Log10(math.Max(d, 3)))/1.23) / 100
		for _, w := range []float64{0.5, 1, 2, 3} {
			end := t0 + int64((onset+w)*1e9)
			out = append(out, &qwv1.Pick{Station: s.ID, Phase: qwv1.Phase_PHASE_P, OnsetTimeNs: t0 + int64(onset*1e9),
				WindowEndNs: end, AvailableTimeNs: end + 4e8, Confidence: 0.95, PeakDisplacementM: pd, DisplacementWindowS: float32(w), ModelVersion: "test"})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].AvailableTimeNs < out[j].AvailableTimeNs })
	return
}

func engine(st []Station) *Engine {
	e := New(DefaultConfig(), tt, st, []Target{{"la", 34.05, -118.24}}, "run")
	for _, s := range st {
		e.SetHealth(s.ID, true)
	}
	e.Advance(t0 - 10e9)
	return e
}

func feed(e *Engine, ps []*qwv1.Pick) (out []*qwv1.EventRevision) {
	for _, p := range ps {
		out = append(out, e.Pick(p)...)
	}
	return
}

func eventIDs(rs []*qwv1.EventRevision) map[string]int {
	m := map[string]int{}
	for _, r := range rs {
		m[r.EventId]++
	}
	return m
}

func TestLocatesAndSizesAnEarthquake(t *testing.T) {
	st := network()
	q := quake{34.7, -118.0, 9, 5.5, 200}
	revs := feed(engine(st), picks(q, st, 1))
	if len(eventIDs(revs)) != 1 {
		t.Fatalf("want one event, got %v", eventIDs(revs))
	}
	last := revs[len(revs)-1]
	if d := geo.DistanceKm(last.Latitude, last.Longitude, q.lat, q.lon); d > 4 {
		t.Errorf("location off by %.1f km", d)
	}
	if math.Abs(last.Magnitude-q.mag) > 0.15 {
		t.Errorf("magnitude %.2f, want %.1f", last.Magnitude, q.mag)
	}
	if off := float64(last.OriginTimeNs-t0) / 1e9; math.Abs(off) > 0.5 {
		t.Errorf("origin off by %.2f s", off)
	}
	for i, r := range revs {
		if r.Revision != uint32(i+1) {
			t.Fatalf("revision %d at position %d", r.Revision, i)
		}
	}
}

func TestThreeStationsAreNotEnough(t *testing.T) {
	st := network()
	ps := picks(quake{34.7, -118.0, 9, 5.5, 200}, st, 1)
	seen := map[string]bool{}
	var few []*qwv1.Pick
	for _, p := range ps {
		if len(seen) < 3 || seen[p.Station] {
			seen[p.Station] = true
			few = append(few, p)
		}
	}
	if revs := feed(engine(st), few); len(revs) != 0 {
		t.Fatalf("declared an earthquake from %d stations", len(seen))
	}
}

// Four scattered noise picks fit some origin by chance, but the healthy
// stations between them stayed silent.
func TestSilentNeighboursBlockAFalseAlarm(t *testing.T) {
	st := network()
	q := quake{34.7, -118.0, 9, 5.5, 160}
	var far []*qwv1.Pick
	for _, p := range picks(q, st, 1) {
		s := st[engine(st).index[p.Station]]
		if d := geo.DistanceKm(q.lat, q.lon, s.Lat, s.Lon); d > 120 {
			far = append(far, p)
		}
	}
	if len(far) < 16 {
		t.Fatal("test setup")
	}
	if revs := feed(engine(st), far[:20]); len(revs) != 0 {
		t.Fatalf("declared an earthquake although nearer stations were silent: %+v", revs[0])
	}
}

func TestTwoEarthquakesStaySeparate(t *testing.T) {
	st := network()
	a := picks(quake{33.6, -117.0, 9, 4.5, 90}, st, 1)
	b := picks(quake{35.6, -119.0, 9, 4.5, 90}, st, 2)
	for _, p := range b {
		p.OnsetTimeNs += 6e9
		p.WindowEndNs += 6e9
		p.AvailableTimeNs += 6e9
	}
	all := append(a, b...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].AvailableTimeNs < all[j].AvailableTimeNs })
	if ids := eventIDs(feed(engine(st), all)); len(ids) != 2 {
		t.Fatalf("want two events, got %v", ids)
	}
}

// Kill the associator mid-earthquake. The standby adopts what was published,
// re-reads the picks and must continue the same event with the next revision.
func TestStandbyContinuesTheSameEvent(t *testing.T) {
	st := network()
	ps := picks(quake{34.7, -118.0, 9, 5.5, 200}, st, 1)
	for _, cut := range []int{17, 25, 40, 80} {
		first := feed(engine(st), ps[:cut])
		if len(first) == 0 {
			continue
		}
		standby := engine(st)
		for _, r := range first {
			standby.Adopt(r)
		}
		second := feed(standby, ps) // re-reads everything, then goes on
		all := append(first, second...)
		if len(eventIDs(all)) != 1 {
			t.Fatalf("cut %d: %d events", cut, len(eventIDs(all)))
		}
		seen := map[uint32]bool{}
		for _, r := range all {
			if seen[r.Revision] {
				t.Fatalf("cut %d: revision %d published twice", cut, r.Revision)
			}
			seen[r.Revision] = true
		}
	}
}

// Ridgecrest had small earthquakes seconds before the magnitude 7.1. The large
// one must not disappear into the small one's coda.
func TestMainshockRightAfterAForeshock(t *testing.T) {
	st := network()
	small := picks(quake{34.7, -118.0, 8, 3.6, 70}, st, 1)
	large := picks(quake{34.72, -118.02, 8, 6.4, 260}, st, 2)
	for _, p := range large {
		p.OnsetTimeNs += 6e9
		p.WindowEndNs += 6e9
		p.AvailableTimeNs += 6e9
	}
	all := append(small, large...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].AvailableTimeNs < all[j].AvailableTimeNs })
	revs := feed(engine(st), all)
	// Whether it becomes a second event or takes over the first is not
	// important. Its size, time and place are.
	big := revs[0]
	for _, r := range revs {
		if r.Magnitude >= big.Magnitude {
			big = r
		}
	}
	origin := float64(big.OriginTimeNs-t0) / 1e9
	if len(eventIDs(revs)) > 2 || math.Abs(big.Magnitude-6.4) > 0.3 || math.Abs(origin-6) > 1 || geo.DistanceKm(big.Latitude, big.Longitude, 34.72, -118.02) > 10 {
		t.Fatalf("events %v; largest is %.1f at %.1f s", eventIDs(revs), big.Magnitude, origin)
	}
}

// S-waves are stronger than P-waves. Mislabelled as P, they must not start a
// second earthquake.
// The dashboard drops revisions it has already seen for an ID, so a mainshock
// that shared its foreshock's ID would never be shown. Found on the 2016 Visso
// earthquake in Italy.
func TestForeshockAndMainshockGetTheirOwnIDs(t *testing.T) {
	st := network()
	small := picks(quake{34.7, -118.0, 8, 3.2, 60}, st, 1)
	big := picks(quake{34.7, -118.0, 8, 6.2, 200}, st, 2)
	for _, p := range big {
		p.OnsetTimeNs += 5e9
		p.WindowEndNs += 5e9
		p.AvailableTimeNs += 5e9
	}
	all := append(small, big...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].AvailableTimeNs < all[j].AvailableTimeNs })
	e := engine(st)
	revs := feed(e, all)
	if len(e.events) != 2 {
		t.Fatalf("want a foreshock and a mainshock, got %d events", len(e.events))
	}
	if ids := eventIDs(revs); len(ids) != 2 {
		t.Fatalf("two earthquakes share an ID: %v", ids)
	}
}

func TestMislabelledSWavesDoNotStartAnEvent(t *testing.T) {
	st := network()
	q := quake{34.7, -118.0, 9, 5, 150}
	all := picks(q, st, 1)
	for _, p := range picks(q, st, 3) {
		s := st[engine(st).index[p.Station]]
		d := geo.DistanceKm(q.lat, q.lon, s.Lat, s.Lon)
		shift := int64((tt.S(d, q.depth) - tt.P(d, q.depth)) * 1e9)
		p.OnsetTimeNs += shift
		p.WindowEndNs += shift
		p.AvailableTimeNs += shift
		p.PeakDisplacementM *= 6
		all = append(all, p)
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].AvailableTimeNs < all[j].AvailableTimeNs })
	if ids := eventIDs(feed(engine(st), all)); len(ids) != 1 {
		t.Fatalf("events %v", ids)
	}
}

// A magnitude 1.5 on a quiet day once came out as 4.6, because two noisy
// stations measured drift and the rest measured nothing.
func TestTinyEarthquakeIsNotSizedFromItsNoisiestStations(t *testing.T) {
	st := network()
	ps := picks(quake{34.7, -118.0, 8, 4.6, 70}, st, 1)
	loud := map[string]bool{}
	for _, p := range ps {
		if len(loud) < 2 {
			loud[p.Station] = true
		}
		if !loud[p.Station] {
			p.PeakDisplacementM = 0
		}
	}
	revs := feed(engine(st), ps)
	if len(revs) == 0 || revs[len(revs)-1].Magnitude != 0 {
		t.Fatalf("%d revisions, final magnitude %.1f", len(revs), revs[len(revs)-1].Magnitude)
	}
}

// Stray picks across the network, some of them just before the earthquake, must
// not pull the search away from it. This once delayed Ridgecrest by 8 seconds.
func TestStrayPicksDoNotDelayTheAlert(t *testing.T) {
	st := network()
	q := quake{34.7, -118.0, 8, 6, 260}
	clean := feed(engine(st), picks(q, st, 1))
	r := rand.New(rand.NewSource(9))
	noisy := picks(q, st, 1)
	for range 45 {
		s := st[r.Intn(len(st))]
		on := t0 - int64(r.Float64()*30e9)
		noisy = append(noisy, &qwv1.Pick{Station: s.ID, Phase: qwv1.Phase_PHASE_P, OnsetTimeNs: on, WindowEndNs: on + 5e8, AvailableTimeNs: on + 1e9, Confidence: 0.9})
	}
	sort.SliceStable(noisy, func(i, j int) bool { return noisy[i].AvailableTimeNs < noisy[j].AvailableTimeNs })
	for _, rev := range feed(engine(st), noisy) {
		if geo.DistanceKm(rev.Latitude, rev.Longitude, q.lat, q.lon) < 15 {
			if late := float64(rev.DecidedTimeNs-clean[0].DecidedTimeNs) / 1e9; late > 1 {
				t.Fatalf("%.1f s later than without stray picks", late)
			}
			return
		}
	}
	t.Fatal("earthquake not found")
}

func TestBecomesFinal(t *testing.T) {
	st := network()
	e := engine(st)
	feed(e, picks(quake{34.7, -118.0, 9, 5.5, 200}, st, 1))
	out := e.Advance(t0 + 300e9)
	if len(out) != 1 || out[0].Status != qwv1.EventStatus_EVENT_STATUS_FINAL {
		t.Fatalf("got %v", out)
	}
	if len(e.Advance(t0+400e9)) != 0 {
		t.Fatal("ended twice")
	}
}

func BenchmarkDeclare(b *testing.B) {
	st := network()
	ps := picks(quake{34.7, -118.0, 9, 5.5, 200}, st, 1)
	for b.Loop() {
		feed(engine(st), ps[:30])
	}
}
