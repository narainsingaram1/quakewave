// Package store writes runs, picks, events and alerts to PostgreSQL.
//
// Every write is safe to repeat: rows have stable keys and conflicts are
// ignored, so a message that arrives twice changes nothing.
package store

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/alert"
	"github.com/quakewave/quakewave/services/internal/bus"
	"github.com/quakewave/quakewave/services/internal/sites"
)

//go:embed migrations/*.sql
var migrations embed.FS

// Store is a connection pool with QuakeWave's queries.
type Store struct{ pool *pgxpool.Pool }

// Open prepares the pool. It does not need the database to be up yet.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("QW_DATABASE_URL is not valid") // never echo the password
	}
	cfg.MaxConns = 8
	cfg.ConnConfig.ConnectTimeout = 3 * time.Second
	cfg.HealthCheckPeriod = 5 * time.Second
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	return &Store{pool}, err
}

// Close releases the pool.
func (s *Store) Close() { s.pool.Close() }

// Ping checks the connection.
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

// Migrate applies new migrations, one replica at a time.
func (s *Store) Migrate(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(727001)`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`); err != nil {
			return err
		}
		files, err := fs.Glob(migrations, "migrations/*.sql")
		if err != nil {
			return err
		}
		sort.Strings(files)
		for _, f := range files {
			tag, err := tx.Exec(ctx, `INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, path.Base(f))
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				continue
			}
			sql, err := migrations.ReadFile(f)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, string(sql)); err != nil {
				return fmt.Errorf("%s: %w", f, err)
			}
		}
		return nil
	})
}

// SaveSites stores the network and the cities.
func (s *Store) SaveSites(ctx context.Context, stations []sites.Station, targets []sites.Target) error {
	b := &pgx.Batch{}
	for _, x := range stations {
		b.Queue(`INSERT INTO stations (id, position) VALUES ($1, ST_MakePoint($2, $3)::geography)
			ON CONFLICT (id) DO UPDATE SET position = excluded.position`, x.ID, x.Lon, x.Lat)
	}
	for _, x := range targets {
		b.Queue(`INSERT INTO targets (id, name, position, population) VALUES ($1, $2, ST_MakePoint($3, $4)::geography, $5)
			ON CONFLICT (id) DO UPDATE SET name = excluded.name, position = excluded.position, population = excluded.population`,
			x.ID, x.Name, x.Lon, x.Lat, x.Population)
	}
	return s.pool.SendBatch(ctx, b).Close()
}

// Batch is a set of decoded messages saved in one transaction.
type Batch struct {
	Runs   []*qwv1.RunState
	Picks  []*qwv1.Pick
	Events []*qwv1.EventRevision
}

// Saved reports which alert states were newly stored.
type Saved struct{ States []qwv1.AlertState }

// Save writes a batch. Each new alert and the message announcing it go in
// together or not at all.
func (s *Store) Save(ctx context.Context, b Batch) (saved Saved, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		saved = Saved{}
		q := &pgx.Batch{}
		for _, r := range b.Runs {
			q.Queue(`INSERT INTO runs (id, kind, replay_id, status, speed, faults, started_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
				ON CONFLICT (id) DO UPDATE SET status = excluded.status, speed = excluded.speed, updated_at = now(),
				faults = CASE WHEN cardinality(excluded.faults) > 0 THEN excluded.faults ELSE runs.faults END`,
				r.RunId, RunKind(r.Kind), r.ReplayId, RunStatus(r.Status), r.Speed, nonNil(r.Faults), time.Unix(0, r.ClockWallNs))
		}
		for _, p := range b.Picks {
			phase := "P"
			if p.Phase == qwv1.Phase_PHASE_S {
				phase = "S"
			}
			q.Queue(`INSERT INTO picks (id, run_id, station, phase, onset, confidence, model_version) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
				p.Meta.MessageId, p.Meta.RunId, p.Station, phase, time.Unix(0, p.OnsetTimeNs), p.Confidence, p.ModelVersion)
		}
		if q.Len() > 0 {
			if err := tx.SendBatch(ctx, q).Close(); err != nil {
				return err
			}
		}
		for _, e := range b.Events {
			st, fresh, err := saveEvent(ctx, tx, e)
			if err != nil {
				return err
			}
			if fresh {
				saved.States = append(saved.States, st)
			}
		}
		return nil
	})
	return saved, err
}

func saveEvent(ctx context.Context, tx pgx.Tx, e *qwv1.EventRevision) (qwv1.AlertState, bool, error) {
	run := e.Meta.RunId
	// One writer at a time per earthquake, so states follow each other.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, run+e.EventId); err != nil {
		return 0, false, err
	}
	estimate, err := protojson.Marshal(e)
	if err != nil {
		return 0, false, err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO event_revisions (run_id, event_id, revision, decided_at, estimate) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
		run, e.EventId, e.Revision, time.Unix(0, e.DecidedTimeNs), estimate)
	if err != nil || tag.RowsAffected() == 0 {
		return 0, false, err // seen before
	}
	var prevName string
	err = tx.QueryRow(ctx, `SELECT state FROM alerts WHERE run_id = $1 AND event_id = $2 ORDER BY revision DESC LIMIT 1`, run, e.EventId).Scan(&prevName)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, false, err
	}
	next, ok := alert.Next(parseState(prevName), e)
	if !ok {
		return 0, false, nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO events (run_id, id, revision, status, origin, epicenter, depth_km, magnitude)
		VALUES ($1, $2, $3, $4, $5, ST_MakePoint($6, $7)::geography, $8, $9)
		ON CONFLICT (run_id, id) DO UPDATE SET revision = excluded.revision, status = excluded.status, origin = excluded.origin,
		epicenter = excluded.epicenter, depth_km = excluded.depth_km, magnitude = excluded.magnitude
		WHERE events.revision < excluded.revision`,
		run, e.EventId, e.Revision, alert.Name(next), time.Unix(0, e.OriginTimeNs), e.Longitude, e.Latitude, e.DepthKm, e.Magnitude); err != nil {
		return 0, false, err
	}
	a := alert.New(e, next)
	tag, err = tx.Exec(ctx, `INSERT INTO alerts (run_id, event_id, revision, state, message_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
		run, e.EventId, e.Revision, alert.Name(next), a.Meta.MessageId)
	if err != nil || tag.RowsAffected() == 0 {
		return 0, false, err
	}
	payload, err := proto.Marshal(a)
	if err != nil {
		return 0, false, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO outbox (topic, key, payload) VALUES ($1, $2, $3)`, bus.Alerts, e.EventId, payload)
	return next, err == nil, err
}

// Relay publishes waiting outbox messages in order and marks them sent.
func (s *Store) Relay(ctx context.Context, send func(context.Context, *qwv1.Alert) error) (n int, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// One relay at a time keeps the order.
		var locked bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(727002)`).Scan(&locked); err != nil || !locked {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT id, payload FROM outbox WHERE sent_at IS NULL ORDER BY id LIMIT 100`)
		if err != nil {
			return err
		}
		type item struct {
			ID      int64
			Payload []byte
		}
		items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
		if err != nil {
			return err
		}
		for _, it := range items {
			var a qwv1.Alert
			if err := proto.Unmarshal(it.Payload, &a); err != nil {
				return err
			}
			if err := send(ctx, &a); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE outbox SET sent_at = now() WHERE id = $1`, it.ID); err != nil {
				return err
			}
			n++
		}
		return nil
	})
	return n, err
}

// JSON runs a query whose single column is JSON and returns the rows.
func (s *Store) JSON(ctx context.Context, sql string, args ...any) ([]json.RawMessage, error) {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[json.RawMessage])
	if out == nil {
		out = []json.RawMessage{}
	}
	return out, err
}

// SaveBenchmark stores one row per earthquake per run.
func (s *Store) SaveBenchmark(ctx context.Context, benchmark, detector, earthquake string, result json.RawMessage) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO benchmark_results (benchmark, detector, earthquake, result) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
		benchmark, detector, earthquake, result)
	return err
}

// RunKind spells a run kind for the API and database.
func RunKind(k qwv1.RunKind) string {
	if k == qwv1.RunKind_RUN_KIND_LIVE {
		return "live"
	}
	return "replay"
}

// RunStatus spells a run status.
func RunStatus(s qwv1.RunStatus) string {
	switch s {
	case qwv1.RunStatus_RUN_STATUS_PAUSED:
		return "paused"
	case qwv1.RunStatus_RUN_STATUS_ENDED:
		return "ended"
	}
	return "running"
}

func parseState(s string) qwv1.AlertState {
	for _, x := range []qwv1.AlertState{alert.Candidate, alert.Issued, alert.Updated, alert.Cancelled, alert.Ended} {
		if alert.Name(x) == s {
			return x
		}
	}
	return alert.None
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
