package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/seis"
	"github.com/quakewave/quakewave/services/internal/store"
)

// audit reads a finished run back from the message log and checks the promises:
// every packet arrived, nothing was scored short, no alert went out twice.
func audit(args []string) error {
	fs := flag.NewFlagSet("audit", flag.ExitOnError)
	runID := fs.String("run", "", "run to check")
	data := fs.String("data", "../data", "data folder")
	back := fs.Duration("back", 20*time.Minute, "how far back to read")
	_ = fs.Parse(args)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cl, err := kgo.NewClient(kgo.SeedBrokers(strings.Split(obs.Env("QW_BROKERS", "localhost:19092"), ",")...),
		kgo.ConsumeTopics(bus.Raw, bus.Windows, bus.Picks, bus.Events, bus.Alerts, bus.Runs),
		kgo.ConsumeResetOffset(kgo.NewOffset().AfterMilli(time.Now().Add(-*back).UnixMilli())), kgo.FetchMaxWait(200*time.Millisecond))
	if err != nil {
		return err
	}
	defer cl.Close()
	var run *qwv1.RunState
	raw := map[string]int{}
	win := map[string]int{}
	picks := map[string]int{}
	revisions := map[string]int{}
	alerts := map[string]int{}
	events := map[string]*qwv1.EventRevision{}
	first := map[string]float64{} // event -> sensor time of the first issued alert
	var toPick, toEvent []float64
	rawCopies, alertCopies := 0, 0
	handle := func(r *kgo.Record) {
		switch r.Topic {
		case bus.Runs:
			m := &qwv1.RunState{}
			if bus.Decode(r, m) == nil && m.RunId == *runID {
				run = m
			}
		case bus.Raw:
			var m qwv1.RawPacket
			if bus.Decode(r, &m) == nil && m.Meta.RunId == *runID {
				raw[m.Meta.MessageId]++
				rawCopies++
			}
		case bus.Windows:
			var m qwv1.Window
			if bus.Decode(r, &m) == nil && m.Meta.RunId == *runID {
				win[m.Meta.MessageId]++
			}
		case bus.Picks:
			var m qwv1.Pick
			if bus.Decode(r, &m) == nil && m.Meta.RunId == *runID {
				picks[m.Meta.MessageId]++
				if h := m.Meta.Hops; len(h) >= 3 {
					toPick = append(toPick, float64(h[len(h)-1].PublishedNs-h[len(h)-2].PublishedNs)/1e6)
				}
			}
		case bus.Events:
			m := &qwv1.EventRevision{}
			if bus.Decode(r, m) == nil && m.Meta.RunId == *runID {
				revisions[fmt.Sprint(m.EventId, "/", m.Revision)]++
				if h := m.Meta.Hops; len(h) >= 2 && m.Revision == 1 {
					toEvent = append(toEvent, float64(h[len(h)-1].PublishedNs-h[len(h)-2].PublishedNs)/1e6)
				}
				if events[m.EventId] == nil || events[m.EventId].Revision < m.Revision {
					events[m.EventId] = m
				}
			}
		case bus.Alerts:
			var m qwv1.Alert
			if bus.Decode(r, &m) == nil && m.Meta.RunId == *runID {
				alerts[fmt.Sprint(m.EventId, "/", m.Revision)]++
				alertCopies++
				if m.State == qwv1.AlertState_ALERT_STATE_ISSUED && first[m.EventId] == 0 {
					first[m.EventId] = float64(m.Event.DecidedTimeNs) / 1e9
				}
			}
		}
	}
	quiet := time.Now()
	for ctx.Err() == nil && time.Since(quiet) < 1500*time.Millisecond {
		c, stop := context.WithTimeout(ctx, 300*time.Millisecond)
		f := cl.PollFetches(c)
		stop()
		f.EachRecord(func(r *kgo.Record) {
			quiet = time.Now()
			handle(r)
		})
	}
	if run == nil {
		return fmt.Errorf("run %s not found", *runID)
	}
	b, err := replay.Load(filepath.Join(*data, "replays"), run.ReplayId)
	if err != nil {
		return err
	}
	dropped := map[string]bool{}
	for _, s := range run.DroppedStations {
		dropped[s] = true
	}
	// Packets still "on the way" when the replay ended were never accepted.
	delay := replay.Delay{Median: obs.EnvFloat("QW_DELAY_MEDIAN", 0.6), Spread: obs.EnvFloat("QW_DELAY_SPREAD", 0.45), Seed: 1}
	expected, missing := 0, 0
	m := b.Manifest
	for i := range m.Stations {
		if dropped[m.Stations[i].ID] {
			continue
		}
		for q := int64(math.Ceil(float64(run.StartSensorNs) / 1e9)); q < run.EndSensorNs/1e9; q++ {
			release := float64(q+1) + delay.For(m.Stations[i].ID, q) + run.AddedDelayS
			if release > float64(run.EndSensorNs)/1e9-1.5 || b.Packet("", &m.Stations[i], q) == nil {
				continue
			}
			expected++
			if raw[seis.ID("raw", *runID, m.Stations[i].ID, q)] == 0 {
				missing++
			}
		}
	}
	repeats := func(m map[string]int) (n int) {
		for _, c := range m {
			n += c - 1
		}
		return
	}
	issued, near := 0, 0
	main := map[string]any{}
	for id, e := range events {
		if first[id] > 0 {
			issued++
		}
		if m.Catalog != nil && first[id] > 0 && math.Abs(float64(e.OriginTimeNs)/1e9-m.Catalog.Time) < 4 {
			near++
		}
		if m.Catalog != nil && math.Abs(float64(e.OriginTimeNs)/1e9-m.Catalog.Time) < 30 {
			if main["magnitude"] != nil && main["magnitude"].(float64) > e.Magnitude {
				continue
			}
			main = map[string]any{"id": id, "originErrorS": round2(float64(e.OriginTimeNs)/1e9 - m.Catalog.Time), "revisions": e.Revision, "magnitude": e.Magnitude, "firstAlertAfterOriginS": round2(first[id] - m.Catalog.Time)}
		}
	}
	report := map[string]any{
		"run": *runID, "status": store.RunStatus(run.Status), "faults": run.Faults,
		"packetsExpected": expected, "packetsMissing": missing, "packetsRepeated": rawCopies - len(raw),
		"windows": len(win), "windowsRepeated": repeats(win), "picks": len(picks), "picksRepeated": repeats(picks),
		"events": len(events), "alertsIssued": issued, "alertedEventsForTheSameEarthquake": near, "revisions": len(revisions), "revisionsRepeated": repeats(revisions),
		"alerts": len(alerts), "alertMessagesRepeated": alertCopies - len(alerts), "mainEvent": main,
		"windowToPickMs": quantiles(toPick), "pickToEventMs": quantiles(toEvent),
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(report)
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }

func quantiles(v []float64) map[string]float64 {
	if len(v) == 0 {
		return nil
	}
	s := append([]float64(nil), v...)
	sort.Float64s(s)
	at := func(q float64) float64 { return round2(s[min(len(s)-1, int(q*float64(len(s))))]) }
	return map[string]float64{"n": float64(len(s)), "p50": at(0.5), "p99": at(0.99), "max": round2(s[len(s)-1])}
}
