// Command ingest reads a replay or the live feed and publishes one-second
// packets per station.
package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"path/filepath"
	"time"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
)

func main() {
	ctx, svc, done := obs.Start("ingest")
	defer done()
	b, err := bus.Connect(ctx, svc)
	if err != nil {
		obs.Fatal("cannot reach the message log", err)
	}
	defer b.Close()
	data := obs.Env("QW_DATA", "../data")

	if obs.Env("QW_MODE", "replay") == "live" {
		if err := runLive(ctx, svc, b, data); err != nil && ctx.Err() == nil {
			obs.Fatal("live feed stopped", err)
		}
		return
	}
	p := &player{
		bus: b, dir: filepath.Join(data, "replays"), commands: make(chan command),
		delay: replay.Delay{Median: obs.EnvFloat("QW_DELAY_MEDIAN", 0.6), Spread: obs.EnvFloat("QW_DELAY_SPREAD", 0.45), Seed: 1},
	}
	if err := p.restore(ctx); err != nil {
		obs.Fatal("cannot restore the last run", err)
	}
	p.routes(svc.Mux, obs.Env("QW_INTERNAL_TOKEN", "dev-internal-token"))
	svc.Ready(true)
	if err := p.loop(ctx); err != nil && ctx.Err() == nil {
		obs.Fatal("replay stopped", err)
	}
}

// restore finds the replay that was playing before a restart.
func (p *player) restore(ctx context.Context) error {
	c, cancel := context.WithCancel(ctx)
	defer cancel()
	var last *qwv1.RunState
	err := p.bus.Tail(c, bus.FromStart, []string{bus.Runs}, cancel, func(r *kgoRecord) {
		var s qwv1.RunState
		if bus.Decode(r, &s) == nil && s.Kind == qwv1.RunKind_RUN_KIND_REPLAY && (last == nil || s.RunId >= last.RunId) {
			last = &s
		}
	})
	if ctx.Err() != nil {
		return err
	}
	if last != nil && last.Status != qwv1.RunStatus_RUN_STATUS_ENDED {
		slog.Info("resuming replay after restart", "run", last.RunId, "checkpoint", time.Unix(0, last.CheckpointSensorNs).UTC())
		p.resume = last
	}
	return nil
}

func (p *player) routes(mux *http.ServeMux, token string) {
	secured := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+token {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("POST /v1/command", secured(func(w http.ResponseWriter, r *http.Request) {
		var c command
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&c); err != nil {
			http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
			return
		}
		c.reply = make(chan result, 1)
		select {
		case p.commands <- c:
		case <-r.Context().Done():
			return
		}
		res := <-c.reply
		w.Header().Set("Content-Type", "application/json")
		if res.err != nil {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": res.err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"runId": res.runID})
	}))
}

func seconds(ns int64) float64 { return float64(ns) / 1e9 }
func ns(s float64) int64       { return int64(math.Round(s * 1e9)) }
