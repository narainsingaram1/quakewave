// Package obs sets up logs, metrics, traces and health checks the same way for
// every service.
package obs

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

var latencyBuckets = []float64{.001, .0025, .005, .01, .025, .05, .1, .2, .25, .35, .5, .75, 1, 2, 5, 10, 30}

var (
	// Messages counts everything read from or written to a topic.
	Messages = promauto.NewCounterVec(prometheus.CounterOpts{Name: "qw_messages_total", Help: "Messages by topic and direction."}, []string{"topic", "direction"})
	// Stage is processing delay: the time from one service publishing a message
	// to the next one finishing with it.
	Stage = promauto.NewHistogramVec(prometheus.HistogramOpts{Name: "qw_stage_seconds", Help: "Processing delay by stage.", Buckets: latencyBuckets}, []string{"stage"})
	// Network is the delay between the sensor and ingest.
	Network = promauto.NewHistogram(prometheus.HistogramOpts{Name: "qw_network_delay_seconds", Help: "Sensor to ingest delay.", Buckets: latencyBuckets})
	// Rejected counts messages sent to the dead-letter topic.
	Rejected = promauto.NewCounterVec(prometheus.CounterOpts{Name: "qw_dead_letter_total", Help: "Messages rejected, by reason."}, []string{"reason"})
	// Stations counts stations by health.
	Stations = promauto.NewGaugeVec(prometheus.GaugeOpts{Name: "qw_stations", Help: "Stations by health."}, []string{"state"})
	// Picks counts detections by phase.
	Picks = promauto.NewCounterVec(prometheus.CounterOpts{Name: "qw_picks_seen_total", Help: "Picks received, by phase."}, []string{"phase"})
	// Alerts counts alert state changes.
	Alerts = promauto.NewCounterVec(prometheus.CounterOpts{Name: "qw_alerts_total", Help: "Alert state changes."}, []string{"state"})
	// Lag is how many messages a consumer group is behind.
	Lag = promauto.NewGaugeVec(prometheus.GaugeOpts{Name: "qw_consumer_lag", Help: "Consumer group lag in messages."}, []string{"group", "topic"})
	// Active is 1 on the associator that currently owns the region.
	Active = promauto.NewGauge(prometheus.GaugeOpts{Name: "qw_associator_active", Help: "1 when this instance owns the region."})
)

// Service is the shared process scaffolding.
type Service struct {
	Name, Instance string
	Mux            *http.ServeMux
	ready          atomic.Bool
}

// Start configures logging, tracing and the metrics server. The context ends on
// SIGTERM or SIGINT.
func Start(name string) (context.Context, *Service, func()) {
	host, _ := os.Hostname()
	level := slog.LevelInfo
	if os.Getenv("QW_DEBUG") != "" {
		level = slog.LevelDebug
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})).With("service", name, "instance", host))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	s := &Service{Name: name, Instance: host, Mux: http.NewServeMux()}

	shutdownTraces := func() {}
	otel.SetTextMapPropagator(propagation.TraceContext{})
	if os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT") != "" {
		if exp, err := otlptracehttp.New(ctx); err == nil {
			tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exp),
				sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", "quakewave-"+name), attribute.String("service.instance.id", host))))
			otel.SetTracerProvider(tp)
			shutdownTraces = func() {
				c, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				_ = tp.Shutdown(c)
			}
		} else {
			slog.Warn("tracing disabled", "error", err)
		}
	}
	s.Mux.Handle("GET /metrics", promhttp.Handler())
	s.Mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	s.Mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !s.ready.Load() {
			http.Error(w, "starting", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("ready"))
	})
	srv := &http.Server{Addr: Env("QW_INTERNAL_ADDR", ":9100"), Handler: s.Mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("internal server failed", "error", err)
			stop()
		}
	}()
	return ctx, s, func() {
		stop()
		c, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(c)
		shutdownTraces()
	}
}

// Ready marks the service as able to take work.
func (s *Service) Ready(ok bool) { s.ready.Store(ok) }

// Fatal logs and exits.
func Fatal(msg string, err error) {
	slog.Error(msg, "error", err)
	os.Exit(1)
}

// Env reads a string setting.
func Env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// EnvFloat reads a numeric setting.
func EnvFloat(key string, fallback float64) float64 {
	if v, err := strconv.ParseFloat(os.Getenv(key), 64); err == nil {
		return v
	}
	return fallback
}
