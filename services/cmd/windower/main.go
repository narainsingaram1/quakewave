// Command windower orders packets, marks gaps and publishes overlapping
// four-second windows plus the health of every station.
package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/runclock"
	"github.com/quakewave/quakewave/services/internal/seis"
	"github.com/quakewave/quakewave/services/internal/window"
)

type key struct{ run, station string }

type station struct {
	*window.Station
	partition  int32
	sensor     qwv1.SensorType
	last       *kgo.Record // newest packet, for trace context
	received   time.Time
	delay      float64
	hops       []*qwv1.Hop
	lastHealth time.Time
	wasHealthy bool
	reported   bool
	touched    time.Time
}

type windower struct {
	bus      *bus.Bus
	clock    *runclock.Tracker
	cfg      window.Config
	stations map[key]*station
}

func main() {
	ctx, svc, done := obs.Start("windower")
	defer done()
	b, err := bus.Connect(ctx, svc)
	if err != nil {
		obs.Fatal("cannot reach the message log", err)
	}
	defer b.Close()
	w := &windower{bus: b, clock: runclock.NewTracker(), stations: map[key]*station{},
		cfg: window.Config{MaxWait: obs.EnvFloat("QW_GAP_WAIT", 0.5)}}
	go func() {
		_ = b.Tail(ctx, bus.FromStart, []string{bus.Runs}, func() { svc.Ready(true) }, func(r *kgo.Record) {
			var s qwv1.RunState
			if bus.Decode(r, &s) == nil {
				w.clock.Set(&s)
			}
		})
	}()
	err = b.RunGroup(ctx, bus.GroupConfig{
		Group: "windower", Topics: []string{bus.Raw},
		// Re-read the last few seconds after a restart to refill the windows.
		CommitLag: 8 * time.Second,
		Lost: func(m map[string][]int32) {
			for _, p := range m[bus.Raw] {
				for k, s := range w.stations {
					if s.partition == p {
						delete(w.stations, k)
					}
				}
			}
		},
		Idle: w.tick,
	}, w.handle)
	if err != nil && ctx.Err() == nil {
		obs.Fatal("windower stopped", err)
	}
}

func (w *windower) handle(ctx context.Context, recs []*kgo.Record) error {
	received := time.Now()
	var out []*kgo.Record
	for _, r := range recs {
		var p qwv1.RawPacket
		if err := bus.Decode(r, &p); err != nil {
			if err := w.bus.Reject(ctx, r, "undecodable packet"); err != nil {
				return err
			}
			continue
		}
		if why := replay.Validate(&p); why != "" {
			if err := w.bus.Reject(ctx, r, why); err != nil {
				return err
			}
			continue
		}
		k := key{p.Meta.RunId, p.Station}
		s := w.stations[k]
		if s == nil {
			var gain [3]float64
			for _, c := range p.Components {
				gain[seis.ComponentIndex(c.Code)] = c.Sensitivity
			}
			s = &station{Station: window.NewStation(w.cfg, gain), sensor: p.Sensor}
			w.stations[k] = s
		}
		s.partition, s.last, s.received, s.touched, s.delay, s.hops = r.Partition, r, received, received, p.NetworkDelayS, p.Meta.Hops
		enc, err := w.encode(ctx, k, s, s.Push(&p, p.AvailableTimeNs))
		if err != nil {
			return err
		}
		out = append(out, enc...)
	}
	return w.bus.Publish(ctx, out...)
}

func (w *windower) encode(ctx context.Context, k key, s *station, windows []window.Output) ([]*kgo.Record, error) {
	var out []*kgo.Record
	for _, x := range windows {
		end := x.EndSample * seis.NsPerSample
		c, span := bus.StartSpan(ctx, s.last, "build window", trace.WithSpanKind(trace.SpanKindProducer),
			trace.WithAttributes(attribute.String("qw.station", k.station)))
		r, err := w.bus.Record(c, bus.Windows, k.station, &qwv1.Window{
			Meta:    &qwv1.Meta{RunId: k.run, MessageId: seis.ID("window", k.run, k.station, x.EndSample), SensorTimeNs: end, Hops: append([]*qwv1.Hop(nil), s.hops...)},
			Station: k.station, Sensor: s.sensor, SampleRate: seis.Rate, EndTimeNs: end,
			Samples: x.Samples, Mask: x.Mask, AvailableTimeNs: x.Available,
		}, s.received)
		span.End()
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// tick releases windows held for packets that never came, and reports health.
func (w *windower) tick(ctx context.Context) error {
	var out []*kgo.Record
	healthy, total := 0, 0
	for k, s := range w.stations {
		run := w.clock.Get(k.run)
		if run == nil {
			continue
		}
		if run.Status == qwv1.RunStatus_RUN_STATUS_ENDED {
			if time.Since(s.touched) > 10*time.Second {
				delete(w.stations, k)
			}
			continue
		}
		now := runclock.SensorAt(run, time.Now())
		enc, err := w.encode(ctx, k, s, s.Tick(now))
		if err != nil {
			return err
		}
		out = append(out, enc...)

		silent := seconds(now - s.LastSample())
		h := &qwv1.StationHealth{Station: k.station, LastSampleNs: s.LastSample(), DelayS: s.delay, GapRatio: s.GapRatio(), Healthy: true, Reason: "ok"}
		// Live records span several seconds, so that feed gets more slack.
		limit := 6.0
		if run.Kind == qwv1.RunKind_RUN_KIND_LIVE {
			limit = 30
		}
		switch {
		case silent > limit:
			h.Healthy, h.Reason = false, "no data"
		case h.GapRatio > 0.3 && silent > 0 && s.Warm():
			h.Healthy, h.Reason = false, "gaps"
		}
		total++
		if h.Healthy {
			healthy++
		}
		if s.reported && h.Healthy == s.wasHealthy && time.Since(s.lastHealth) < time.Second {
			continue
		}
		s.lastHealth, s.wasHealthy, s.reported = time.Now(), h.Healthy, true
		h.Meta = &qwv1.Meta{RunId: k.run, SensorTimeNs: now, MessageId: seis.ID("health", k.run, k.station, now)}
		r, err := w.bus.Record(ctx, bus.Health, k.station, h, time.Now())
		if err != nil {
			return err
		}
		out = append(out, r)
	}
	obs.Stations.WithLabelValues("healthy").Set(float64(healthy))
	obs.Stations.WithLabelValues("unhealthy").Set(float64(total - healthy))
	if len(out) > 0 {
		slog.Debug("tick", "messages", len(out))
	}
	return w.bus.Publish(ctx, out...)
}

func seconds(ns int64) float64 { return float64(ns) / 1e9 }
