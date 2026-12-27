// Package bus wraps Redpanda: topics, schemas, delivery guarantees and trace
// propagation.
//
// Delivery is at-least-once everywhere. Producers wait for a majority of
// replicas, consumers commit only after their output is safe, and message IDs
// are deterministic so that repeats do nothing.
package bus

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/sasl/scram"
	"github.com/twmb/franz-go/pkg/sr"
	"go.opentelemetry.io/otel"
	"google.golang.org/protobuf/proto"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/obs"
	"github.com/quakewave/quakewave/services/internal/seis"
)

// Topic names.
const (
	Raw     = "waveforms.raw.v1"
	Windows = "waveforms.windows.v1"
	Picks   = "picks.v1"
	Events  = "events.v1"
	Alerts  = "alerts.v1"
	Health  = "station.health.v1"
	Runs    = "runs.v1"
	Dead    = "dead-letter.v1"
)

type topic struct {
	partitions int32
	retention  time.Duration
	message    proto.Message
	compact    bool
}

// waveforms.windows.v1 has enough partitions for the largest number of scorers.
var topics = map[string]topic{
	Raw:     {12, 24 * time.Hour, &qwv1.RawPacket{}, false},
	Windows: {24, time.Hour, &qwv1.Window{}, false},
	Picks:   {3, 7 * 24 * time.Hour, &qwv1.Pick{}, false},
	Events:  {3, 30 * 24 * time.Hour, &qwv1.EventRevision{}, false},
	Alerts:  {3, 30 * 24 * time.Hour, &qwv1.Alert{}, false},
	Health:  {3, 7 * 24 * time.Hour, &qwv1.StationHealth{}, false},
	Runs:    {1, 0, &qwv1.RunState{}, true},
	Dead:    {1, 7 * 24 * time.Hour, &qwv1.DeadLetter{}, false},
}

var header sr.ConfluentHeader

// Bus is a producer plus the settings needed to open consumers.
type Bus struct {
	svc     *obs.Service
	brokers []string
	opts    []kgo.Opt
	client  *kgo.Client
	ids     map[string]int
}

// Connect waits for the brokers, creates missing topics and registers schemas.
func Connect(ctx context.Context, svc *obs.Service) (*Bus, error) {
	b := &Bus{svc: svc, brokers: strings.Split(obs.Env("QW_BROKERS", "localhost:19092"), ","), ids: map[string]int{}}
	b.opts = []kgo.Opt{kgo.SeedBrokers(b.brokers...), kgo.ClientID("quakewave-" + svc.Name),
		kgo.RetryTimeout(30 * time.Second), kgo.MetadataMaxAge(30 * time.Second),
		kgo.ConnIdleTimeout(time.Minute), kgo.DialTimeout(3 * time.Second),
		// A vanished broker never answers. Give up on it quickly and ask the
		// others who took over.
		kgo.RequestTimeoutOverhead(3 * time.Second), kgo.MetadataMinAge(250 * time.Millisecond)}
	if obs.Env("QW_KAFKA_TLS", "") == "true" {
		cfg := &tls.Config{MinVersion: tls.VersionTLS12}
		if f := obs.Env("QW_KAFKA_CA", ""); f != "" {
			pem, err := os.ReadFile(f)
			if err != nil {
				return nil, err
			}
			cfg.RootCAs = x509.NewCertPool()
			if !cfg.RootCAs.AppendCertsFromPEM(pem) {
				return nil, errors.New("QW_KAFKA_CA holds no certificate")
			}
		}
		b.opts = append(b.opts, kgo.DialTLSConfig(cfg))
	}
	if u := obs.Env("QW_KAFKA_USER", ""); u != "" {
		b.opts = append(b.opts, kgo.SASL(scram.Auth{User: u, Pass: obs.Env("QW_KAFKA_PASSWORD", "")}.AsSha256Mechanism()))
	}
	var err error
	b.client, err = kgo.NewClient(append([]kgo.Opt{
		kgo.RequiredAcks(kgo.AllISRAcks()), // majority of replicas
		kgo.ProducerLinger(0),
		kgo.ProduceRequestTimeout(3 * time.Second),
		// Below the brokers' limit of 1 MiB, or a full batch during catch-up
		// would be refused.
		kgo.ProducerBatchMaxBytes(900_000),
		kgo.ProducerBatchCompression(kgo.Lz4Compression(), kgo.NoCompression()),
		kgo.RecordDeliveryTimeout(2 * time.Minute),
	}, b.opts...)...)
	if err != nil {
		return nil, err
	}
	if err := retry(ctx, "brokers", b.ensureTopics); err != nil {
		return nil, err
	}
	if err := retry(ctx, "schema registry", b.registerSchemas); err != nil {
		return nil, err
	}
	return b, nil
}

func retry(ctx context.Context, what string, f func(context.Context) error) error {
	wait := 250 * time.Millisecond
	for {
		c, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := f(c)
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		slog.Warn("waiting for "+what, "error", err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait = min(wait*2, 5*time.Second)
	}
}

func (b *Bus) ensureTopics(ctx context.Context) error {
	adm := kadm.NewClient(b.client)
	replicas := int16(obs.EnvFloat("QW_REPLICATION", 1))
	have, err := adm.ListTopics(ctx)
	if err != nil {
		return err
	}
	for name, t := range topics {
		if have.Has(name) {
			continue
		}
		str := func(s string) *string { return &s }
		cfg := map[string]*string{"cleanup.policy": str("delete"), "retention.ms": str(fmt.Sprint(t.retention.Milliseconds()))}
		if t.compact {
			cfg = map[string]*string{"cleanup.policy": str("compact")}
		}
		_, err := adm.CreateTopic(ctx, t.partitions, replicas, cfg, name)
		if err != nil && !errors.Is(err, kerr.TopicAlreadyExists) {
			return fmt.Errorf("create %s: %w", name, err)
		}
	}
	return nil
}

func (b *Bus) registerSchemas(ctx context.Context) error {
	rc, err := sr.NewClient(sr.URLs(obs.Env("QW_SCHEMA_REGISTRY", "http://localhost:18081")))
	if err != nil {
		return err
	}
	for name := range topics {
		s, err := rc.CreateSchema(ctx, name+"-value", sr.Schema{Schema: qwv1.Schema, Type: sr.TypeProtobuf})
		if err != nil {
			return err // an incompatible schema is refused here
		}
		b.ids[name] = s.ID
	}
	return nil
}

// Client exposes the producer client for admin calls.
func (b *Bus) Client() *kgo.Client { return b.client }

// Close flushes pending messages.
func (b *Bus) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = b.client.Flush(ctx)
	b.client.Close()
}

// Message is anything that carries Meta.
type Message interface {
	proto.Message
	GetMeta() *qwv1.Meta
}

// Record encodes a message for a topic, stamping this service's hop.
func (b *Bus) Record(ctx context.Context, topicName, key string, m Message, received time.Time) (*kgo.Record, error) {
	meta := m.GetMeta()
	if meta == nil {
		return nil, errors.New("message has no meta")
	}
	meta.SchemaVersion = seis.SchemaVersion
	meta.Hops = append(meta.Hops, &qwv1.Hop{Service: b.svc.Name, Instance: b.svc.Instance, ReceivedNs: received.UnixNano(), PublishedNs: time.Now().UnixNano()})
	index := m.ProtoReflect().Descriptor().Index()
	buf, err := header.AppendEncode(nil, b.ids[topicName], []int{index})
	if err != nil {
		return nil, err
	}
	if buf, err = (proto.MarshalOptions{}).MarshalAppend(buf, m); err != nil {
		return nil, err
	}
	r := &kgo.Record{Topic: topicName, Key: []byte(key), Value: buf}
	otel.GetTextMapPropagator().Inject(ctx, carrier{r})
	return r, nil
}

// Publish sends records and returns once the brokers have accepted all of them.
func (b *Bus) Publish(ctx context.Context, recs ...*kgo.Record) error {
	if len(recs) == 0 {
		return nil
	}
	if err := b.client.ProduceSync(ctx, recs...).FirstErr(); err != nil {
		return err
	}
	for _, r := range recs {
		obs.Messages.WithLabelValues(r.Topic, "out").Inc()
	}
	return nil
}

// Send encodes and publishes one message.
func (b *Bus) Send(ctx context.Context, topicName, key string, m Message, received time.Time) error {
	r, err := b.Record(ctx, topicName, key, m, received)
	if err != nil {
		return err
	}
	return b.Publish(ctx, r)
}

// Decode reads a record written by Record or by the Python scorer.
func Decode(r *kgo.Record, m proto.Message) error {
	_, rest, err := header.DecodeID(r.Value)
	if err != nil {
		return err
	}
	if _, rest, err = header.DecodeIndex(rest, 4); err != nil {
		return err
	}
	obs.Messages.WithLabelValues(r.Topic, "in").Inc()
	return proto.Unmarshal(rest, m)
}

// Reject moves an unreadable message to the dead-letter topic with a reason.
func (b *Bus) Reject(ctx context.Context, r *kgo.Record, reason string) error {
	obs.Rejected.WithLabelValues(reason).Inc()
	slog.Warn("message rejected", "topic", r.Topic, "reason", reason, "partition", r.Partition, "offset", r.Offset)
	return b.Send(ctx, Dead, string(r.Key), &qwv1.DeadLetter{
		Meta:        &qwv1.Meta{MessageId: seis.ID("dead", r.Topic, r.Partition, r.Offset)},
		SourceTopic: r.Topic, Service: b.svc.Name, Reason: reason, Payload: r.Value,
	}, time.Now())
}

// GroupConfig describes a consumer that shares partitions with its replicas.
type GroupConfig struct {
	Group  string
	Topics []string
	// CommitLag keeps the committed position this far in the past, so a
	// restarted service re-reads enough to rebuild its state.
	CommitLag time.Duration
	Assigned  func(ctx context.Context, partitions map[string][]int32)
	Lost      func(partitions map[string][]int32)
	// Idle is called when no message has arrived for a moment.
	Idle func(ctx context.Context) error
}

type mark struct {
	offset int64
	when   time.Time
}

// RunGroup consumes until the context ends. handle must publish its output
// before returning; only then does the position move.
func (b *Bus) RunGroup(ctx context.Context, cfg GroupConfig, handle func(context.Context, []*kgo.Record) error) error {
	var mu sync.Mutex
	marks := map[string]map[int32][]mark{}
	session := time.Duration(obs.EnvFloat("QW_SESSION_SECONDS", 6) * float64(time.Second))
	drop := func(_ context.Context, _ *kgo.Client, m map[string][]int32) {
		mu.Lock()
		for t, ps := range m {
			for _, p := range ps {
				delete(marks[t], p)
			}
		}
		mu.Unlock()
		if cfg.Lost != nil {
			cfg.Lost(m)
		}
	}
	cl, err := kgo.NewClient(append([]kgo.Opt{
		kgo.ConsumerGroup(cfg.Group), kgo.ConsumeTopics(cfg.Topics...), kgo.DisableAutoCommit(),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtEnd().Relative(0)),
		kgo.SessionTimeout(session), kgo.HeartbeatInterval(session / 6), kgo.RebalanceTimeout(session * 2),
		kgo.FetchMaxWait(100 * time.Millisecond), kgo.FetchMinBytes(1), kgo.BlockRebalanceOnPoll(),
		kgo.OnPartitionsAssigned(func(ctx context.Context, _ *kgo.Client, m map[string][]int32) {
			slog.Info("partitions assigned", "partitions", m)
			if cfg.Assigned != nil {
				cfg.Assigned(ctx, m)
			}
		}),
		kgo.OnPartitionsRevoked(drop), kgo.OnPartitionsLost(drop),
	}, b.opts...)...)
	if err != nil {
		return err
	}
	// Plain Close would wait for ever here: polling blocks rebalances, and
	// leaving the group is one.
	defer cl.CloseAllowingRebalance()

	commit := func() {
		offsets := map[string]map[int32]kgo.EpochOffset{}
		limit := time.Now().Add(-cfg.CommitLag)
		mu.Lock()
		for t, parts := range marks {
			for p, ms := range parts {
				k := -1
				for i, m := range ms {
					if !m.when.After(limit) {
						k = i
					}
				}
				if k < 0 {
					continue
				}
				if offsets[t] == nil {
					offsets[t] = map[int32]kgo.EpochOffset{}
				}
				offsets[t][p] = kgo.EpochOffset{Epoch: -1, Offset: ms[k].offset}
				parts[p] = append([]mark(nil), ms[k+1:]...)
			}
		}
		mu.Unlock()
		if len(offsets) > 0 {
			c, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			cl.CommitOffsetsSync(c, offsets, func(_ *kgo.Client, _ *kmsgReq, _ *kmsgResp, err error) {
				if err != nil {
					slog.Warn("commit failed; messages will be re-read", "error", err)
				}
			})
		}
	}
	lastCommit := time.Now()
	for ctx.Err() == nil {
		pollCtx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		fetches := cl.PollRecords(pollCtx, 1000)
		cancel()
		fetches.EachError(func(t string, p int32, err error) {
			if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
				slog.Warn("fetch error", "topic", t, "partition", p, "error", err)
			}
		})
		if recs := fetches.Records(); len(recs) > 0 {
			if err := handle(ctx, recs); err != nil {
				if ctx.Err() != nil {
					break
				}
				// Leaving without committing makes the group re-read this batch.
				return fmt.Errorf("handle batch: %w", err)
			}
			mu.Lock()
			for _, r := range recs {
				if marks[r.Topic] == nil {
					marks[r.Topic] = map[int32][]mark{}
				}
				ms := marks[r.Topic][r.Partition]
				if n := len(ms); n > 0 && r.Timestamp.Sub(ms[n-1].when) < 100*time.Millisecond {
					ms[n-1].offset = r.Offset + 1
				} else {
					ms = append(ms, mark{r.Offset + 1, r.Timestamp})
				}
				marks[r.Topic][r.Partition] = ms
			}
			mu.Unlock()
		}
		if cfg.Idle != nil {
			if err := cfg.Idle(ctx); err != nil && ctx.Err() == nil {
				return fmt.Errorf("idle work: %w", err)
			}
		}
		if cfg.CommitLag == 0 || time.Since(lastCommit) > time.Second {
			commit()
			lastCommit = time.Now()
		}
		cl.AllowRebalance()
	}
	commit()
	return ctx.Err()
}

// Tail reads every partition of the topics without joining a group. from is how
// far back to start; use FromStart for the whole topic. caughtUp, if set, is
// called once when the tail has reached the position the topic had at the start.
func (b *Bus) Tail(ctx context.Context, from time.Duration, names []string, caughtUp func(), handle func(*kgo.Record)) error {
	start := kgo.NewOffset().AtStart()
	if from != FromStart {
		start = kgo.NewOffset().AfterMilli(time.Now().Add(-from).UnixMilli())
	}
	var ends kadm.ListedOffsets
	if err := retry(ctx, "topic offsets", func(c context.Context) (err error) {
		ends, err = kadm.NewClient(b.client).ListEndOffsets(c, names...)
		if err == nil {
			err = ends.Error()
		}
		return err
	}); err != nil {
		return err
	}
	cl, err := kgo.NewClient(append([]kgo.Opt{kgo.ConsumeTopics(names...), kgo.ConsumeResetOffset(start),
		kgo.FetchMaxWait(100 * time.Millisecond), kgo.FetchMinBytes(1)}, b.opts...)...)
	if err != nil {
		return err
	}
	defer cl.Close()
	quietSince := time.Now()
	position := map[string]map[int32]int64{}
	reached := func() bool {
		done := true
		ends.Each(func(o kadm.ListedOffset) {
			if o.Offset > 0 && position[o.Topic][o.Partition] < o.Offset {
				done = false
			}
		})
		// Partitions with nothing recent never move, so a quiet second is enough.
		return done || time.Since(quietSince) > time.Second
	}
	for ctx.Err() == nil {
		c, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		fetches := cl.PollFetches(c)
		cancel()
		fetches.EachRecord(func(r *kgo.Record) {
			quietSince = time.Now()
			if position[r.Topic] == nil {
				position[r.Topic] = map[int32]int64{}
			}
			position[r.Topic][r.Partition] = r.Offset + 1
			handle(r)
		})
		if caughtUp != nil && reached() {
			caughtUp()
			caughtUp = nil
		}
	}
	return ctx.Err()
}

// FromStart makes Tail read a topic from its beginning.
const FromStart time.Duration = -1

// WatchLag exports consumer-group lag for the monitoring stack.
func (b *Bus) WatchLag(ctx context.Context) {
	adm := kadm.NewClient(b.client)
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
		lags, err := adm.Lag(ctx)
		if err != nil {
			continue
		}
		lags.Each(func(l kadm.DescribedGroupLag) {
			for t, n := range l.Lag.TotalByTopic() {
				obs.Lag.WithLabelValues(l.Group, t).Set(float64(n.Lag))
			}
		})
	}
}
