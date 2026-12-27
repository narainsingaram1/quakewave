package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"time"

	"github.com/coder/websocket"
)

type follower struct {
	epoch  string
	seq    uint64
	events map[string]uint32 // event -> newest revision
	got    int
	how    string
}

func (f *follower) listen(ctx context.Context, url string, d time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	if f.epoch != "" {
		url += fmt.Sprintf("?epoch=%s&since=%d", f.epoch, f.seq)
	}
	c, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return err
	}
	defer c.CloseNow()
	c.SetReadLimit(64 << 20)
	type event struct {
		ID       string
		Revision uint32
	}
	note := func(kind string, raw json.RawMessage) {
		var e event
		if kind == "event" && json.Unmarshal(raw, &e) == nil {
			f.events[e.ID] = max(f.events[e.ID], e.Revision)
		}
	}
	for {
		_, raw, err := c.Read(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil // time is up: hang up without a goodbye
			}
			return err
		}
		var m struct {
			Type, Epoch, Kind string
			Seq               uint64
			Data              json.RawMessage
			Events            []event
			Updates           []struct {
				Seq  uint64
				Kind string
				Data json.RawMessage
			}
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			return err
		}
		switch m.Type {
		case "snapshot":
			f.how, f.events = "snapshot", map[string]uint32{}
			for _, e := range m.Events {
				f.events[e.ID] = e.Revision
			}
			f.epoch, f.seq = m.Epoch, m.Seq
		case "catchup":
			f.how = "catchup"
			for _, u := range m.Updates {
				if u.Seq != f.seq+1 {
					return fmt.Errorf("catch-up skipped from %d to %d", f.seq, u.Seq)
				}
				f.seq = u.Seq
				f.got++
				note(u.Kind, u.Data)
			}
		case "update":
			if m.Seq != f.seq+1 {
				return fmt.Errorf("update %d followed %d", m.Seq, f.seq)
			}
			f.seq = m.Seq
			note(m.Kind, m.Data)
		}
	}
}

// reconnect behaves like a browser that loses its connection: it listens, drops
// off, comes back and must end up knowing exactly what a steady browser knows.
func reconnect(args []string) error {
	fs := flag.NewFlagSet("reconnect", flag.ExitOnError)
	url := fs.String("url", "ws://localhost:8090/ws", "gateway WebSocket")
	before := fs.Duration("before", 5*time.Second, "listen first")
	away := fs.Duration("away", 10*time.Second, "stay away")
	after := fs.Duration("after", 5*time.Second, "listen again")
	_ = fs.Parse(args)
	ctx := context.Background()
	f := &follower{events: map[string]uint32{}}
	if err := f.listen(ctx, *url, *before); err != nil {
		return err
	}
	left := f.seq
	time.Sleep(*away)
	if err := f.listen(ctx, *url, *after); err != nil {
		return err
	}
	fresh := &follower{events: map[string]uint32{}}
	if err := fresh.listen(ctx, *url, 700*time.Millisecond); err != nil {
		return err
	}
	same := true
	for id, r := range f.events {
		same = same && fresh.events[id] >= r && fresh.events[id]-r <= 1
	}
	return json.NewEncoder(printer{}).Encode(map[string]any{"leftAt": left, "caughtUp": f.got, "by": f.how, "consistent": same && len(f.events) == len(fresh.events)})
}

type printer struct{}

func (printer) Write(b []byte) (int, error) { return fmt.Print(string(b)) }
