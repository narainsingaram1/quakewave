package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/replay"
	"github.com/quakewave/quakewave/services/internal/sites"
)

func reply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "The request could not be read.")
		return false
	}
	return true
}

var idPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,80}$`)

func (g *gateway) routes() http.Handler {
	mux := http.NewServeMux()
	read, write, login := newLimiter(20, 60), newLimiter(4, 12), newLimiter(0.2, 6)

	get := func(path string, h http.HandlerFunc) { mux.HandleFunc("GET "+path, read.wrap(h)) }
	rows := func(path, sql string, args func(*http.Request) []any) {
		get(path, func(w http.ResponseWriter, r *http.Request) {
			var a []any
			if args != nil {
				if a = args(r); a == nil {
					fail(w, http.StatusBadRequest, "That ID is not valid.")
					return
				}
			}
			ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
			defer cancel()
			out, err := g.store.JSON(ctx, sql, a...)
			if err != nil {
				slog.Warn("query failed", "path", path, "error", err)
				fail(w, http.StatusServiceUnavailable, "Stored results are unavailable right now. Live alerts still work.")
				return
			}
			reply(w, out)
		})
	}
	ids := func(names ...string) func(*http.Request) []any {
		return func(r *http.Request) (out []any) {
			for _, n := range names {
				v := r.PathValue(n)
				if !idPattern.MatchString(v) {
					return nil
				}
				out = append(out, v)
			}
			return
		}
	}

	get("/api/status", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, map[string]any{"service": "quakewave", "version": obs.Env("QW_VERSION", "dev"), "database": g.dbUp.Load(), "simulation": true})
	})
	get("/api/stations", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("feed") == "live" {
			live, err := sites.Live(g.data)
			if err != nil {
				fail(w, http.StatusInternalServerError, "The station list could not be read.")
				return
			}
			reply(w, live)
			return
		}
		reply(w, g.stations)
	})
	get("/api/targets", func(w http.ResponseWriter, _ *http.Request) { reply(w, g.targets) })
	get("/api/replays", func(w http.ResponseWriter, _ *http.Request) {
		list, err := replay.List(filepath.Join(g.data, "replays"))
		if err != nil {
			fail(w, http.StatusInternalServerError, "The recordings could not be read.")
			return
		}
		for i := range list {
			for j := range list[i].Stations {
				list[i].Stations[j].Channels = nil
			}
		}
		reply(w, list)
	})
	rows("/api/runs", `SELECT to_jsonb(r) || jsonb_build_object('events', (SELECT count(*) FROM events e WHERE e.run_id = r.id)) FROM runs r ORDER BY started_at DESC LIMIT 100`, nil)
	rows("/api/runs/{id}/events", `SELECT jsonb_build_object('id', id, 'revision', revision, 'status', status, 'origin', origin, 'magnitude', magnitude,
		'depthKm', depth_km, 'lat', ST_Y(epicenter::geometry), 'lon', ST_X(epicenter::geometry),
		'nearestTargets', (SELECT jsonb_agg(x) FROM (SELECT t.id, round((ST_Distance(t.position, e.epicenter) / 1000)::numeric, 1) AS km FROM targets t ORDER BY t.position <-> e.epicenter LIMIT 3) x))
		FROM events e WHERE run_id = $1 ORDER BY origin`, ids("id"))
	rows("/api/runs/{id}/events/{event}/revisions", `SELECT jsonb_build_object('revision', v.revision, 'decidedAt', v.decided_at, 'state', a.state, 'estimate', v.estimate)
		FROM event_revisions v LEFT JOIN alerts a USING (run_id, event_id, revision) WHERE run_id = $1 AND event_id = $2 ORDER BY v.revision`, ids("id", "event"))
	rows("/api/benchmarks", `SELECT jsonb_build_object('benchmark', benchmark, 'detector', detector, 'earthquake', earthquake, 'result', result) FROM benchmark_results ORDER BY benchmark DESC, detector, earthquake LIMIT 5000`, nil)

	get("/api/session", g.auth.whoami)
	mux.HandleFunc("POST /api/session", login.wrap(g.auth.login))
	mux.HandleFunc("DELETE /api/session", write.wrap(g.auth.logout))
	mux.HandleFunc("POST /api/admin/replay", write.wrap(g.auth.admin(g.command)))
	mux.HandleFunc("POST /api/admin/scorers/kill", write.wrap(g.auth.admin(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Name string }
		if !readJSON(w, r, &in) {
			return
		}
		if !idPattern.MatchString(in.Name) {
			fail(w, http.StatusBadRequest, "Choose a scorer to kill.")
			return
		}
		if err := g.scorers.Kill(r.Context(), in.Name); err != nil {
			fail(w, http.StatusConflict, "Could not kill "+in.Name+": "+err.Error()+".")
			return
		}
		reply(w, map[string]string{"killed": in.Name})
	})))
	mux.HandleFunc("GET /ws", read.wrap(g.socket))
	mux.Handle("GET /", static(obs.Env("QW_WEB", "../web/out")))
	return g.protect(mux)
}

// protect adds security headers and refuses cross-site writes.
func (g *gateway) protect(next http.Handler) http.Handler {
	allowed := strings.Split(obs.Env("QW_ALLOWED_ORIGINS", ""), ",")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://s3.amazonaws.com; worker-src 'self' blob:; connect-src 'self' ws: wss: https://earthquake.usgs.gov https://s3.amazonaws.com; frame-ancestors 'none'")
		if o := r.Header.Get("Origin"); o != "" && !sameHost(o, r.Host) {
			ok := false
			for _, a := range allowed {
				ok = ok || a != "" && a == o
			}
			if ok {
				h.Set("Access-Control-Allow-Origin", o)
				h.Set("Access-Control-Allow-Credentials", "true")
				h.Set("Access-Control-Allow-Headers", "Content-Type")
				h.Set("Access-Control-Allow-Methods", "GET, POST, DELETE")
				h.Set("Vary", "Origin")
				if r.Method == http.MethodOptions {
					w.WriteHeader(http.StatusNoContent)
					return
				}
			} else if r.Method != http.MethodGet && r.Method != http.MethodHead {
				fail(w, http.StatusForbidden, "Requests from other sites are not allowed.")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func sameHost(origin, host string) bool {
	u, err := url.Parse(origin)
	return err == nil && u.Host == host
}

// command forwards a replay control to ingest.
func (g *gateway) command(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action    string   `json:"action"`
		ReplayID  string   `json:"replayId,omitempty"`
		RunID     string   `json:"runId,omitempty"`
		Speed     float64  `json:"speed,omitempty"`
		Drop      []string `json:"dropStations,omitempty"`
		DropPct   float64  `json:"dropPercent,omitempty"`
		Clustered bool     `json:"clustered,omitempty"`
		Delay     float64  `json:"addedDelaySeconds,omitempty"`
		Seed      uint64   `json:"seed,omitempty"`
		Lead      float64  `json:"leadSeconds,omitempty"`
		Tail      float64  `json:"tailSeconds,omitempty"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	for _, id := range append([]string{in.ReplayID, in.RunID}, in.Drop...) {
		if id != "" && !idPattern.MatchString(id) {
			fail(w, http.StatusBadRequest, "That ID is not valid.")
			return
		}
	}
	raw, _ := json.Marshal(in)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, obs.Env("QW_INGEST", "http://localhost:9101")+"/v1/command", bytes.NewReader(raw))
	if err != nil {
		fail(w, http.StatusInternalServerError, "The replay service address is wrong.")
		return
	}
	req.Header.Set("Authorization", "Bearer "+obs.Env("QW_INTERNAL_TOKEN", "dev-internal-token"))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		fail(w, http.StatusBadGateway, "The replay service is not answering. It usually restarts within a few seconds.")
		return
	}
	defer res.Body.Close()
	var out map[string]string
	if json.NewDecoder(res.Body).Decode(&out) != nil {
		fail(w, http.StatusBadGateway, "The replay service gave an unexpected answer.")
		return
	}
	if res.StatusCode != http.StatusOK {
		fail(w, http.StatusConflict, capitalise(out["error"])+".")
		return
	}
	reply(w, out)
}

func capitalise(s string) string {
	if s == "" {
		return "The replay service refused"
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

func (g *gateway) socket(w http.ResponseWriter, r *http.Request) {
	opts := &websocket.AcceptOptions{CompressionMode: websocket.CompressionContextTakeover}
	for _, o := range strings.Split(obs.Env("QW_ALLOWED_ORIGINS", ""), ",") {
		if u, err := url.Parse(o); err == nil && u.Host != "" {
			opts.OriginPatterns = append(opts.OriginPatterns, u.Host)
		}
	}
	conn, err := websocket.Accept(w, r, opts)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	f := g.replay
	if r.URL.Query().Get("feed") == "live" {
		f = g.live
	}
	since, _ := strconv.ParseUint(r.URL.Query().Get("since"), 10, 64)
	c, first := f.join(r.URL.Query().Get("epoch"), since)
	defer f.leave(c)
	ctx := conn.CloseRead(r.Context()) // browsers only listen
	send := func(raw []byte) error {
		t, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return conn.Write(t, websocket.MessageText, raw)
	}
	for _, raw := range first {
		if send(raw) != nil {
			return
		}
	}
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case raw, ok := <-c.out:
			if !ok {
				conn.Close(websocket.StatusTryAgainLater, "reconnect to catch up")
				return
			}
			if send(raw) != nil {
				return
			}
		case <-ping.C:
			t, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := conn.Ping(t)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

// static serves the exported dashboard.
func static(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := filepath.Join(dir, filepath.Clean("/"+r.URL.Path))
		if strings.HasPrefix(r.URL.Path, "/_next/static/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if _, err := os.Stat(p); err != nil {
			if _, err := os.Stat(p + ".html"); err == nil {
				http.ServeFile(w, r, p+".html")
				return
			}
		}
		files.ServeHTTP(w, r)
	})
}
