// Command gateway stores alerts, streams updates to browsers and serves the
// REST API and the dashboard.
//
// Two paths run side by side. The live path turns events into browser updates
// without touching the database. The storage path saves the same events and
// waits, if it must, for the database to come back. Both apply the same alert
// rules, so they agree.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/alert"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/sites"
	"github.com/quakewave/quakewave/services/internal/store"
)

type gateway struct {
	bus      *bus.Bus
	store    *store.Store
	auth     *auth
	scorers  scorerControl
	replay   *feed
	live     *feed
	stations []sites.Station
	targets  []sites.Target
	data     string
	dbUp     atomic.Bool
	kick     chan struct{}
}

func main() {
	ctx, svc, done := obs.Start("gateway")
	defer done()
	g := &gateway{replay: newFeed(), live: newFeed(), data: obs.Env("QW_DATA", "../data"), kick: make(chan struct{}, 1), scorers: newScorerControl()}
	var err error
	if g.stations, g.targets, err = sites.Load(g.data); err != nil {
		obs.Fatal("cannot read the station network", err)
	}
	if g.auth, err = newAuth(); err != nil {
		obs.Fatal("sign-in is misconfigured", err)
	}
	if g.store, err = store.Open(ctx, obs.Env("QW_DATABASE_URL", "postgres://quakewave:quakewave@localhost:15432/quakewave")); err != nil {
		obs.Fatal("cannot configure the database", err)
	}
	defer g.store.Close()
	if g.bus, err = bus.Connect(ctx, svc); err != nil {
		obs.Fatal("cannot reach the message log", err)
	}
	defer g.bus.Close()

	go g.prepareDatabase(ctx)
	go g.tail(ctx, func() { svc.Ready(true) })
	go g.persist(ctx)
	go g.relay(ctx)
	go g.watch(ctx)
	go g.bus.WatchLag(ctx)

	srv := &http.Server{Addr: obs.Env("QW_ADDR", ":8080"), Handler: g.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: 1 << 16}
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(c)
	}()
	slog.Info("listening", "addr", srv.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		obs.Fatal("web server stopped", err)
	}
}

// prepareDatabase keeps trying, so a missing database never blocks live alerts.
func (g *gateway) prepareDatabase(ctx context.Context) {
	for ctx.Err() == nil {
		c, cancel := context.WithTimeout(ctx, 20*time.Second)
		err := g.store.Migrate(c)
		if err == nil {
			err = g.store.SaveSites(c, g.stations, g.targets)
		}
		if err == nil {
			err = g.importBenchmark(c)
		}
		cancel()
		if err == nil {
			g.dbUp.Store(true)
			slog.Info("database ready")
			return
		}
		slog.Warn("waiting for the database", "error", err)
		sleep(ctx, 2*time.Second)
	}
}

func (g *gateway) importBenchmark(ctx context.Context) error {
	raw, err := os.ReadFile(filepath.Join(g.data, "benchmark", "results.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var file struct {
		ID        string `json:"id"`
		Detectors map[string]struct {
			Earthquakes []json.RawMessage `json:"earthquakes"`
		} `json:"detectors"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		return err
	}
	for name, d := range file.Detectors {
		for _, row := range d.Earthquakes {
			var id struct {
				ID string `json:"id"`
			}
			if err := json.Unmarshal(row, &id); err != nil {
				return err
			}
			if err := g.store.SaveBenchmark(ctx, file.ID, name, id.ID, row); err != nil {
				return err
			}
		}
	}
	return nil
}

func (g *gateway) feedFor(run string) *feed {
	if run == "live" {
		return g.live
	}
	return g.replay
}

// tail is the live path.
func (g *gateway) tail(ctx context.Context, ready func()) {
	started := make(chan struct{})
	go func() {
		_ = g.bus.Tail(ctx, bus.FromStart, []string{bus.Runs}, func() { close(started) }, func(r *kgo.Record) {
			var s qwv1.RunState
			if bus.Decode(r, &s) == nil {
				g.feedFor(s.RunId).onRun(&s)
			}
		})
	}()
	select {
	case <-started:
	case <-ctx.Done():
		return
	}
	go func() {
		_ = g.bus.Tail(ctx, 5*time.Second, []string{bus.Raw}, nil, func(r *kgo.Record) {
			var p qwv1.RawPacket
			if bus.Decode(r, &p) == nil && p.Meta != nil {
				g.feedFor(p.Meta.RunId).onWave(&p)
			}
		})
	}()
	_ = g.bus.Tail(ctx, 10*time.Minute, []string{bus.Events, bus.Picks, bus.Health}, ready, func(r *kgo.Record) {
		switch r.Topic {
		case bus.Events:
			var e qwv1.EventRevision
			if bus.Decode(r, &e) != nil || e.Meta == nil {
				return
			}
			_, span := bus.StartSpan(ctx, r, "alert to browser", trace.WithSpanKind(trace.SpanKindServer), trace.WithAttributes(attribute.String("qw.event", e.EventId), attribute.Bool("qw.has_pick", true)))
			state, fresh := g.feedFor(e.Meta.RunId).onEvent(&e)
			span.SetAttributes(attribute.String("qw.alert_state", alert.Name(state)))
			span.End()
			if h := e.Meta.Hops; fresh && len(h) > 0 {
				obs.Stage.WithLabelValues("event_to_browser").Observe(time.Since(time.Unix(0, h[len(h)-1].PublishedNs)).Seconds())
				obs.Stage.WithLabelValues("packet_to_browser").Observe(time.Since(time.Unix(0, h[0].PublishedNs)).Seconds())
			}
		case bus.Picks:
			var p qwv1.Pick
			if bus.Decode(r, &p) == nil && p.Meta != nil {
				g.feedFor(p.Meta.RunId).onPick(&p)
			}
		case bus.Health:
			var h qwv1.StationHealth
			if bus.Decode(r, &h) == nil && h.Meta != nil {
				g.feedFor(h.Meta.RunId).onHealth(&h)
			}
		}
	})
}

// persist is the storage path. When the database is down it holds its place in
// the topics and carries on once the database returns.
func (g *gateway) persist(ctx context.Context) {
	for ctx.Err() == nil {
		err := g.bus.RunGroup(ctx, bus.GroupConfig{Group: "gateway-store", Topics: []string{bus.Runs, bus.Picks, bus.Events}}, func(ctx context.Context, recs []*kgo.Record) error {
			var b store.Batch
			for _, r := range recs {
				var err error
				switch r.Topic {
				case bus.Runs:
					m := &qwv1.RunState{}
					if err = bus.Decode(r, m); err == nil {
						b.Runs = append(b.Runs, m)
					}
				case bus.Picks:
					m := &qwv1.Pick{}
					if err = bus.Decode(r, m); err == nil && m.Meta != nil {
						b.Picks = append(b.Picks, m)
					}
				case bus.Events:
					m := &qwv1.EventRevision{}
					if err = bus.Decode(r, m); err == nil && m.Meta != nil {
						b.Events = append(b.Events, m)
					}
				}
				if err != nil {
					if err := g.bus.Reject(ctx, r, "undecodable message"); err != nil {
						return err
					}
				}
			}
			wait := 200 * time.Millisecond
			for {
				c, cancel := context.WithTimeout(ctx, 10*time.Second)
				saved, err := g.store.Save(c, b)
				cancel()
				if err == nil {
					g.dbUp.Store(true)
					for _, s := range saved.States {
						obs.Alerts.WithLabelValues(alert.Name(s)).Inc()
					}
					if len(saved.States) > 0 {
						select {
						case g.kick <- struct{}{}:
						default:
						}
					}
					return nil
				}
				if ctx.Err() != nil {
					return ctx.Err()
				}
				g.dbUp.Store(false)
				slog.Warn("cannot save; will retry", "error", err)
				sleep(ctx, wait)
				wait = min(wait*2, 3*time.Second)
			}
		})
		if ctx.Err() == nil {
			slog.Warn("storage consumer restarting", "error", err)
			sleep(ctx, time.Second)
		}
	}
}

// relay publishes alerts that were stored together with their message.
func (g *gateway) relay(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-g.kick:
		case <-time.After(time.Second):
		}
		if !g.dbUp.Load() {
			continue
		}
		c, cancel := context.WithTimeout(ctx, 20*time.Second)
		_, err := g.store.Relay(c, func(ctx context.Context, a *qwv1.Alert) error {
			return g.bus.Send(ctx, bus.Alerts, a.EventId, a, time.Now())
		})
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("alert relay will retry", "error", err)
		}
	}
}

// watch reports which scorers are up and whether the database answers.
func (g *gateway) watch(ctx context.Context) {
	for ctx.Err() == nil {
		c, cancel := context.WithTimeout(ctx, 2*time.Second)
		scorers, err := g.scorers.List(c)
		if err != nil {
			slog.Debug("cannot list scorers", "error", err)
		}
		if g.dbUp.Load() && g.store.Ping(c) != nil {
			g.dbUp.Store(false)
		} else if !g.dbUp.Load() && g.store.Ping(c) == nil {
			g.dbUp.Store(true)
		}
		cancel()
		if scorers == nil {
			scorers = []scorerView{}
		}
		g.replay.onSystem(scorers, g.dbUp.Load())
		g.live.onSystem(scorers, g.dbUp.Load())
		sleep(ctx, time.Second)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
