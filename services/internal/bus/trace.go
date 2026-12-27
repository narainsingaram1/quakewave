package bus

import (
	"context"

	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/trace"
)

type (
	kmsgReq  = kmsg.OffsetCommitRequest
	kmsgResp = kmsg.OffsetCommitResponse
)

// carrier stores W3C trace context in record headers, so one trace follows a
// sample from the sensor packet to the browser.
type carrier struct{ r *kgo.Record }

func (c carrier) Get(key string) string {
	for _, h := range c.r.Headers {
		if h.Key == key {
			return string(h.Value)
		}
	}
	return ""
}

func (c carrier) Set(key, value string) {
	c.r.Headers = append(c.r.Headers, kgo.RecordHeader{Key: key, Value: []byte(value)})
}

func (c carrier) Keys() (k []string) {
	for _, h := range c.r.Headers {
		k = append(k, h.Key)
	}
	return
}

// StartSpan continues the trace carried by a record.
func StartSpan(ctx context.Context, r *kgo.Record, name string, opts ...trace.SpanStartOption) (context.Context, trace.Span) {
	if r != nil {
		ctx = otel.GetTextMapPropagator().Extract(ctx, carrier{r})
	}
	return otel.Tracer("quakewave").Start(ctx, name, opts...)
}
