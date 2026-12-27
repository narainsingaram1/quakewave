package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/mseed"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/seedlink"
	"github.com/quakewave/quakewave/services/internal/seis"
)

const liveRun = "live"

// runLive publishes the public feed under the fixed run ID "live".
func runLive(ctx context.Context, svc *obs.Service, b *bus.Bus, data string) error {
	raw, err := os.ReadFile(filepath.Join(data, "stations", "live.json"))
	if err != nil {
		return err
	}
	var file struct {
		Stations []replay.Station `json:"stations"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		return err
	}
	stations := map[string]*replay.Station{}
	bands := map[string]string{}
	for i := range file.Stations {
		s := &file.Stations[i]
		stations[s.ID], bands[s.ID] = s, s.Band
	}

	var mu sync.Mutex
	seqs := map[string]uint32{}
	c, cancel := context.WithCancel(ctx)
	if err := b.Tail(c, bus.FromStart, []string{bus.Runs}, cancel, func(r *kgo.Record) {
		var s qwv1.RunState
		if bus.Decode(r, &s) == nil && s.RunId == liveRun {
			for k, v := range s.SeedlinkSequence {
				seqs[k] = v
			}
		}
	}); ctx.Err() != nil {
		cancel()
		return err
	}
	cancel()

	save := func(status qwv1.RunStatus) error {
		mu.Lock()
		copied := make(map[string]uint32, len(seqs))
		for k, v := range seqs {
			copied[k] = v
		}
		mu.Unlock()
		now := time.Now().UnixNano()
		return b.Send(ctx, bus.Runs, liveRun, &qwv1.RunState{
			Meta:  &qwv1.Meta{RunId: liveRun, SensorTimeNs: now, MessageId: seis.ID("run", liveRun, now)},
			RunId: liveRun, Kind: qwv1.RunKind_RUN_KIND_LIVE, Status: status,
			ClockWallNs: now, ClockSensorNs: now, Speed: 1, SeedlinkSequence: copied,
		}, time.Now())
	}
	if err := save(qwv1.RunStatus_RUN_STATUS_RUNNING); err != nil {
		return err
	}
	go func() {
		for ctx.Err() == nil {
			select {
			case <-ctx.Done():
			case <-time.After(2 * time.Second):
				if err := save(qwv1.RunStatus_RUN_STATUS_RUNNING); err != nil {
					slog.Warn("cannot save live position", "error", err)
				}
			}
		}
	}()

	asm := &seedlink.Assembler{MaxHold: 8}
	client := &seedlink.Client{
		Addr: obs.Env("QW_SEEDLINK", "wss://rtserve.earthscope.org/seedlink"), TLS: obs.Env("QW_SEEDLINK_TLS", "") == "true",
		Stations: bands,
		Resume: func(id string) (uint32, bool) {
			mu.Lock()
			defer mu.Unlock()
			v, ok := seqs[id]
			return v, ok
		},
		OnBad: func(raw []byte, err error) {
			_ = b.Reject(ctx, &kgo.Record{Topic: "seedlink", Key: []byte("unknown"), Value: raw}, "undecodable record")
			slog.Debug("undecodable record", "error", err)
		},
		OnRecord: func(id string, seq uint32, r *mseed.Record) {
			st := stations[id]
			if st == nil {
				return
			}
			received := time.Now()
			var recs []*kgo.Record
			for _, x := range asm.Add(id, r) {
				p := replay.MakePacket(liveRun, st, x.Seq, x.Data)
				p.AvailableTimeNs = received.UnixNano()
				p.NetworkDelayS = seconds(received.UnixNano() - (x.Seq+1)*1e9)
				obs.Network.Observe(p.NetworkDelayS)
				if why := replay.Validate(p); why != "" {
					_ = b.Reject(ctx, &kgo.Record{Topic: "seedlink", Key: []byte(id)}, why)
					continue
				}
				rec, err := b.Record(ctx, bus.Raw, id, p, received)
				if err != nil {
					slog.Error("cannot encode packet", "error", err)
					continue
				}
				recs = append(recs, rec)
			}
			if err := b.Publish(ctx, recs...); err != nil {
				slog.Error("cannot publish live packets", "error", err)
				return // the position does not move, so these are asked for again
			}
			mu.Lock()
			seqs[id] = seq
			mu.Unlock()
		},
	}
	svc.Ready(true)
	return client.Run(ctx)
}
