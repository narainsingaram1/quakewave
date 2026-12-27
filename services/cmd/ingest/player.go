package main

import (
	"container/heap"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/rand/v2"
	"slices"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"google.golang.org/protobuf/proto"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/runclock"
	"github.com/quakewave/quakewave/services/internal/seis"
)

type kgoRecord = kgo.Record

// command changes the replay. The gateway sends these for signed-in admins.
type command struct {
	Action   string   `json:"action"` // start, pause, resume, stop, faults
	ReplayID string   `json:"replayId"`
	Speed    float64  `json:"speed"`
	RunID    string   `json:"runId"`
	Drop     []string `json:"dropStations"`
	DropPct  float64  `json:"dropPercent"`
	Cluster  bool     `json:"clustered"`
	Delay    float64  `json:"addedDelaySeconds"`
	Seed     uint64   `json:"seed"`
	// Seconds to play before and after the earthquake; 0 plays everything.
	Lead  float64 `json:"leadSeconds"`
	Tail  float64 `json:"tailSeconds"`
	reply chan result
}

type result struct {
	runID string
	err   error
}

// queued is a station-second waiting for its simulated arrival.
type queued struct {
	release int64 // sensor clock, ns
	station int
	seq     int64
}

type queue []queued

func (q queue) Len() int { return len(q) }
func (q queue) Less(i, j int) bool {
	if q[i].release != q[j].release {
		return q[i].release < q[j].release
	}
	return q[i].station < q[j].station
}
func (q queue) Swap(i, j int) { q[i], q[j] = q[j], q[i] }
func (q *queue) Push(x any)   { *q = append(*q, x.(queued)) }
func (q *queue) Pop() any     { o := *q; x := o[len(o)-1]; *q = o[:len(o)-1]; return x }

type player struct {
	bus      *bus.Bus
	dir      string
	delay    replay.Delay
	commands chan command
	resume   *qwv1.RunState

	bundle    *replay.Bundle
	state     *qwv1.RunState
	queue     queue
	lastSaved time.Time
}

// loop owns all replay state; commands and packets take turns here.
func (p *player) loop(ctx context.Context) error {
	if p.resume != nil {
		if err := p.load(p.resume.ReplayId); err != nil {
			slog.Error("cannot resume replay", "error", err)
		} else {
			p.state = p.resume
			// Repeat a little before the checkpoint. Packet IDs are stable, so
			// packets that did get through are recognised as duplicates.
			p.fill(p.state.CheckpointSensorNs - 2e9)
		}
	}
	for {
		wait := time.Hour
		if p.running() {
			if len(p.queue) == 0 {
				if left := time.Until(runclock.WallAt(p.state, p.state.EndSensorNs)); left > 0 {
					wait = left
				} else if err := p.finish(ctx); err != nil {
					return err
				}
			} else {
				wait = max(0, time.Until(runclock.WallAt(p.state, p.queue[0].release)))
			}
			wait = min(wait, time.Second)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case c := <-p.commands:
			timer.Stop()
			id, err := p.apply(ctx, c)
			c.reply <- result{id, err}
			continue
		case <-timer.C:
		}
		if p.running() {
			if err := p.release(ctx); err != nil {
				return err
			}
		}
	}
}

func (p *player) running() bool {
	return p.state != nil && p.state.Status == qwv1.RunStatus_RUN_STATUS_RUNNING
}

func (p *player) load(id string) error {
	if p.bundle != nil && p.bundle.Manifest.ID == id {
		return nil
	}
	b, err := replay.Load(p.dir, id)
	if err != nil {
		return err
	}
	p.bundle = b
	return nil
}

// fill queues every packet that arrives after a sensor time.
func (p *player) fill(from int64) {
	p.queue = p.queue[:0]
	m := p.bundle.Manifest
	for i := range m.Stations {
		if slices.Contains(p.state.DroppedStations, m.Stations[i].ID) {
			continue
		}
		for q := int64(math.Ceil(seconds(p.state.StartSensorNs))); q < p.state.EndSensorNs/1e9; q++ {
			rel := (q+1)*1e9 + ns(p.delay.For(m.Stations[i].ID, q)+p.state.AddedDelayS)
			if rel > from {
				p.queue = append(p.queue, queued{rel, i, q})
			}
		}
	}
	heap.Init(&p.queue)
}

func (p *player) release(ctx context.Context) error {
	now := runclock.SensorAt(p.state, time.Now())
	received := time.Now()
	var recs []*kgo.Record
	for len(p.queue) > 0 && p.queue[0].release <= now {
		q := heap.Pop(&p.queue).(queued)
		st := &p.bundle.Manifest.Stations[q.station]
		pkt := p.bundle.Packet(p.state.RunId, st, q.seq)
		if pkt == nil {
			continue // the recording itself has a gap here
		}
		pkt.AvailableTimeNs = q.release
		pkt.NetworkDelayS = seconds(q.release - (q.seq+1)*1e9)
		obs.Network.Observe(pkt.NetworkDelayS)
		c, span := otel.Tracer("quakewave").Start(ctx, "ingest packet", trace.WithSpanKind(trace.SpanKindProducer),
			trace.WithAttributes(attribute.String("qw.station", st.ID), attribute.String("qw.run", p.state.RunId), attribute.Float64("qw.network_delay_s", pkt.NetworkDelayS)))
		r, err := p.bus.Record(c, bus.Raw, st.ID, pkt, received)
		span.End()
		if err != nil {
			return err
		}
		recs = append(recs, r)
	}
	// Accepted means acknowledged by the brokers. Only then does the checkpoint
	// move, so a crash can never skip a packet.
	if err := p.bus.Publish(ctx, recs...); err != nil {
		return fmt.Errorf("publish packets: %w", err)
	}
	p.state.CheckpointSensorNs = now
	if time.Since(p.lastSaved) > time.Second {
		return p.save(ctx)
	}
	return nil
}

func (p *player) save(ctx context.Context) error {
	p.lastSaved = time.Now()
	s := proto.Clone(p.state).(*qwv1.RunState)
	s.Meta = &qwv1.Meta{RunId: s.RunId, SensorTimeNs: s.CheckpointSensorNs, MessageId: seis.ID("run", s.RunId, time.Now().UnixNano())}
	return p.bus.Send(ctx, bus.Runs, s.RunId, s, time.Now())
}

func (p *player) finish(ctx context.Context) error {
	p.state.ClockSensorNs = p.state.EndSensorNs
	p.state.ClockWallNs = time.Now().UnixNano()
	p.state.Status = qwv1.RunStatus_RUN_STATUS_ENDED
	p.queue = nil
	slog.Info("replay ended", "run", p.state.RunId)
	return p.save(ctx)
}

func (p *player) apply(ctx context.Context, c command) (string, error) {
	if c.Action != "start" {
		if p.state == nil || p.state.Status == qwv1.RunStatus_RUN_STATUS_ENDED {
			return "", errors.New("no replay is playing")
		}
		if c.RunID != "" && c.RunID != p.state.RunId {
			return "", errors.New("that replay is no longer playing")
		}
	}
	switch c.Action {
	case "start":
		if c.Speed == 0 {
			c.Speed = 1
		}
		if c.Speed < 0.25 || c.Speed > 20 {
			return "", errors.New("speed must be between 0.25 and 20")
		}
		if err := p.load(c.ReplayID); err != nil {
			return "", fmt.Errorf("unknown replay %q", c.ReplayID)
		}
		if p.running() || p.state != nil && p.state.Status == qwv1.RunStatus_RUN_STATUS_PAUSED {
			if err := p.finish(ctx); err != nil {
				return "", err
			}
		}
		m := p.bundle.Manifest
		if c.Lead > 0 && m.Catalog != nil {
			m.StartTime = max(m.StartTime, math.Floor(m.Catalog.Time-c.Lead))
		}
		if c.Tail > 0 && m.Catalog != nil {
			m.EndTime = min(m.EndTime, math.Ceil(m.Catalog.Time+c.Tail))
		}
		now := time.Now()
		p.state = &qwv1.RunState{
			// Sorts by start time.
			RunId: now.UTC().Format("20060102-150405.000") + "-" + m.ID,
			Kind:  qwv1.RunKind_RUN_KIND_REPLAY, Status: qwv1.RunStatus_RUN_STATUS_RUNNING, ReplayId: m.ID, Speed: c.Speed,
			ClockWallNs: now.UnixNano(), ClockSensorNs: ns(m.StartTime), EndSensorNs: ns(m.EndTime), CheckpointSensorNs: ns(m.StartTime), StartSensorNs: ns(m.StartTime),
		}
		if err := p.setFaults(c); err != nil {
			return "", err
		}
		p.fill(0)
		slog.Info("replay started", "run", p.state.RunId, "speed", c.Speed, "dropped", len(p.state.DroppedStations), "delay", c.Delay)
	case "pause", "resume":
		p.state.ClockSensorNs = runclock.SensorAt(p.state, time.Now())
		p.state.ClockWallNs = time.Now().UnixNano()
		p.state.Status = qwv1.RunStatus_RUN_STATUS_RUNNING
		if c.Action == "pause" {
			p.state.Status = qwv1.RunStatus_RUN_STATUS_PAUSED
		}
	case "stop":
		return p.state.RunId, p.finish(ctx)
	case "faults":
		if err := p.setFaults(c); err != nil {
			return "", err
		}
		p.fill(p.state.CheckpointSensorNs)
	default:
		return "", fmt.Errorf("unknown action %q", c.Action)
	}
	return p.state.RunId, p.save(ctx)
}

func (p *player) setFaults(c command) error {
	if c.Delay < 0 || c.Delay > 30 || c.DropPct < 0 || c.DropPct > 100 {
		return errors.New("delay must be 0-30 s and dropped stations 0-100%")
	}
	p.state.AddedDelayS = c.Delay
	p.state.DroppedStations = c.Drop
	if c.DropPct > 0 {
		p.state.DroppedStations = p.choose(c)
	}
	p.state.Faults = nil
	if n := len(p.state.DroppedStations); n > 0 {
		p.state.Faults = append(p.state.Faults, fmt.Sprintf("%d stations offline", n))
	}
	if c.Delay > 0 {
		p.state.Faults = append(p.state.Faults, fmt.Sprintf("packets delayed %g s", c.Delay))
	}
	return nil
}

// choose picks stations to drop: at random, or the ones nearest the source.
func (p *player) choose(c command) []string {
	m := p.bundle.Manifest
	ids := make([]string, len(m.Stations))
	for i, s := range m.Stations {
		ids[i] = s.ID
	}
	n := int(math.Round(float64(len(ids)) * c.DropPct / 100))
	if c.Cluster && m.Catalog != nil {
		near := slices.Clone(m.Stations)
		slices.SortFunc(near, func(a, b replay.Station) int {
			da := math.Hypot(a.Lat-m.Catalog.Lat, (a.Lon-m.Catalog.Lon)*0.82)
			db := math.Hypot(b.Lat-m.Catalog.Lat, (b.Lon-m.Catalog.Lon)*0.82)
			if da < db {
				return -1
			}
			return 1
		})
		for i := range near {
			ids[i] = near[i].ID
		}
		return ids[:n]
	}
	r := rand.New(rand.NewPCG(c.Seed+1, 7))
	r.Shuffle(len(ids), func(i, j int) { ids[i], ids[j] = ids[j], ids[i] })
	ids = ids[:n]
	slices.Sort(ids)
	return ids
}
