// Command associator groups picks into earthquakes. One instance is active per
// region: the one that holds the region's partition of picks.v1. The others
// keep station health warm and take over by re-reading recent picks.
package main

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/assoc"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/sites"
	"github.com/quakewave/quakewave/services/internal/traveltime"
)

// lookBack covers the longest an event stays active, at 1x speed.
const lookBack = 150 * time.Second

type run struct {
	engine *assoc.Engine
	used   time.Time
	clock  int64 // newest station-health time
}

type associator struct {
	bus      *bus.Bus
	tt       *traveltime.Table
	stations []assoc.Station
	targets  []assoc.Target

	mu     sync.Mutex
	runs   map[string]*run
	health map[string]map[string]bool // run -> station -> healthy
	owned  bool
}

func main() {
	ctx, svc, done := obs.Start("associator")
	defer done()
	ss, ts, err := sites.Load(obs.Env("QW_DATA", "../data"))
	if err != nil {
		obs.Fatal("cannot read the station network", err)
	}
	b, err := bus.Connect(ctx, svc)
	if err != nil {
		obs.Fatal("cannot reach the message log", err)
	}
	defer b.Close()
	a := &associator{bus: b, tt: traveltime.New(), runs: map[string]*run{}, health: map[string]map[string]bool{}}
	a.stations, a.targets = sites.ForAssoc(ss, ts)

	warm := make(chan struct{})
	go func() {
		_ = b.Tail(ctx, 30*time.Second, []string{bus.Health}, func() { close(warm) }, a.onHealth)
	}()
	select {
	case <-warm:
	case <-ctx.Done():
		return
	}
	svc.Ready(true)
	err = b.RunGroup(ctx, bus.GroupConfig{
		Group: "associator", Topics: []string{bus.Picks}, CommitLag: lookBack,
		Assigned: a.assigned,
		Lost: func(m map[string][]int32) {
			a.mu.Lock()
			defer a.mu.Unlock()
			if len(m[bus.Picks]) > 0 {
				a.runs, a.owned = map[string]*run{}, false
				obs.Active.Set(0)
			}
		},
		Idle: a.idle,
	}, a.handle)
	if err != nil && ctx.Err() == nil {
		obs.Fatal("associator stopped", err)
	}
}

func (a *associator) onHealth(r *kgo.Record) {
	var h qwv1.StationHealth
	if bus.Decode(r, &h) != nil || h.Meta == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	id := h.Meta.RunId
	if a.health[id] == nil {
		a.health[id] = map[string]bool{}
	}
	a.health[id][h.Station] = h.Healthy
	if x := a.runs[id]; x != nil {
		x.engine.SetHealth(h.Station, h.Healthy)
		x.clock = max(x.clock, h.Meta.SensorTimeNs)
	}
}

// assigned runs before any pick is read. Knowing what was already published is
// what lets a standby continue an event instead of declaring it again.
func (a *associator) assigned(ctx context.Context, m map[string][]int32) {
	if len(m[bus.Picks]) == 0 {
		return
	}
	started := time.Now()
	c, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	n := 0
	_ = a.bus.Tail(c, 10*time.Minute, []string{bus.Events}, cancel, func(r *kgo.Record) {
		var e qwv1.EventRevision
		if bus.Decode(r, &e) == nil && e.Meta != nil {
			a.mu.Lock()
			a.run(e.Meta.RunId).engine.Adopt(&e)
			a.mu.Unlock()
			n++
		}
	})
	a.mu.Lock()
	a.owned = true
	a.mu.Unlock()
	obs.Active.Set(1)
	slog.Info("region taken over", "revisions_read", n, "took", time.Since(started).String())
}

func (a *associator) run(id string) *run {
	x := a.runs[id]
	if x == nil {
		x = &run{engine: assoc.New(assoc.DefaultConfig(), a.tt, a.stations, a.targets, id)}
		for s, ok := range a.health[id] {
			x.engine.SetHealth(s, ok)
		}
		a.runs[id] = x
	}
	x.used = time.Now()
	return x
}

func (a *associator) handle(ctx context.Context, recs []*kgo.Record) error {
	received := time.Now()
	for _, r := range recs {
		var p qwv1.Pick
		if err := bus.Decode(r, &p); err != nil || p.Meta == nil || p.OnsetTimeNs == 0 {
			if err := a.bus.Reject(ctx, r, "undecodable pick"); err != nil {
				return err
			}
			continue
		}
		obs.Picks.WithLabelValues(p.Phase.String()).Inc()
		c, span := bus.StartSpan(ctx, r, "associate pick", trace.WithSpanKind(trace.SpanKindConsumer),
			trace.WithAttributes(attribute.String("qw.station", p.Station), attribute.Bool("qw.has_pick", true)))
		a.mu.Lock()
		revisions := a.run(p.Meta.RunId).engine.Pick(&p)
		a.mu.Unlock()
		err := a.publish(c, revisions, p.Meta.Hops, received)
		span.End()
		if err != nil {
			return err
		}
	}
	return nil
}

func (a *associator) publish(ctx context.Context, revisions []*qwv1.EventRevision, hops []*qwv1.Hop, received time.Time) error {
	for _, e := range revisions {
		e.Meta.Hops = append([]*qwv1.Hop(nil), hops...)
		if err := a.bus.Send(ctx, bus.Events, e.EventId, e, received); err != nil {
			return err
		}
		if n := len(hops); n > 0 {
			obs.Stage.WithLabelValues("pick_to_event").Observe(time.Since(time.Unix(0, hops[n-1].PublishedNs)).Seconds())
		}
		slog.Info("event revision", "run", e.Meta.RunId, "event", e.EventId, "revision", e.Revision, "status", e.Status.String(),
			"magnitude", e.Magnitude, "lat", e.Latitude, "lon", e.Longitude, "stations", e.StationsUsed)
	}
	return nil
}

func (a *associator) idle(ctx context.Context) error {
	a.mu.Lock()
	var out []*qwv1.EventRevision
	for id, x := range a.runs {
		if x.clock > 0 {
			out = append(out, x.engine.Idle(x.clock)...)
		}
		if time.Since(x.used) > 10*time.Minute && id != "live" {
			delete(a.runs, id)
			delete(a.health, id)
		}
	}
	a.mu.Unlock()
	return a.publish(ctx, out, nil, time.Now())
}
