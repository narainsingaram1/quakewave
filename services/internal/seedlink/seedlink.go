// Package seedlink reads the public live feed over SeedLink 3.
package seedlink

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/quakewave/quakewave/services/internal/mseed"
)

// Client keeps one connection for all stations, as the operators ask.
type Client struct {
	// Addr is "host:port", or a "wss://" address for SeedLink over WebSocket,
	// which gets through most firewalls.
	Addr string
	TLS  bool
	// Stations as "CI.CLC", each with its band, "HN" or "HH".
	Stations map[string]string
	// Resume returns the last sequence number seen for a station.
	Resume func(station string) (uint32, bool)
	// OnRecord gets every record with its sequence number.
	OnRecord func(station string, seq uint32, r *mseed.Record)
	// OnBad gets records that could not be decoded.
	OnBad func(raw []byte, err error)
}

// Run reads until the context ends, reconnecting with growing waits.
func (c *Client) Run(ctx context.Context) error {
	wait := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := c.session(ctx)
		if ctx.Err() != nil {
			break
		}
		if time.Since(started) > time.Minute {
			wait = time.Second // it worked for a while, so start over
		}
		slog.Warn("live feed disconnected", "error", err, "retry_in", wait.String())
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		wait = min(wait*2, 2*time.Minute)
	}
	return ctx.Err()
}

func (c *Client) session(ctx context.Context) error {
	d := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	var err error
	if strings.HasPrefix(c.Addr, "ws") {
		dial, cancel := context.WithTimeout(ctx, 15*time.Second)
		ws, _, werr := websocket.Dial(dial, c.Addr, nil)
		cancel()
		if werr != nil {
			return werr
		}
		ws.SetReadLimit(1 << 20)
		conn = websocket.NetConn(ctx, ws, websocket.MessageBinary)
	} else if c.TLS {
		conn, err = (&tls.Dialer{NetDialer: d, Config: &tls.Config{MinVersion: tls.VersionTLS12}}).DialContext(ctx, "tcp", c.Addr)
	} else {
		conn, err = d.DialContext(ctx, "tcp", c.Addr)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	return c.converse(conn)
}

type deadliner interface{ SetDeadline(time.Time) error }

// converse runs the handshake and then reads packets. It takes a plain stream
// so tests can stand in for the server.
func (c *Client) converse(conn io.ReadWriter) error {
	extend := func(d time.Duration) {
		if dl, ok := conn.(deadliner); ok {
			_ = dl.SetDeadline(time.Now().Add(d))
		}
	}
	r := bufio.NewReaderSize(conn, 1<<16)
	send := func(cmd string) error {
		extend(20 * time.Second)
		_, err := io.WriteString(conn, cmd+"\r\n")
		return err
	}
	line := func() (string, error) {
		s, err := r.ReadString('\n')
		return strings.TrimSpace(s), err
	}
	if err := send("HELLO"); err != nil {
		return err
	}
	server, err := line()
	if err != nil {
		return err
	}
	if _, err = line(); err != nil {
		return err
	}
	accepted := 0
	for id, band := range c.Stations {
		net, sta, _ := strings.Cut(id, ".")
		if ok, err := ask(send, line, "STATION "+sta+" "+net); err != nil {
			return err
		} else if !ok {
			continue // the server does not carry this station
		}
		if ok, err := ask(send, line, "SELECT "+band+"?.D"); err != nil {
			return err
		} else if !ok {
			continue
		}
		cmd := "DATA"
		if seq, ok := c.Resume(id); ok {
			// Ask again for a few records: the ones still being assembled into
			// full seconds were never published. Repeats are recognised later.
			cmd = fmt.Sprintf("DATA %06X", (seq-24)&0xFFFFFF)
		}
		if ok, err := ask(send, line, cmd); err != nil {
			return err
		} else if ok {
			accepted++
		}
	}
	if accepted == 0 {
		return errors.New("server accepted no stations")
	}
	slog.Info("live feed connected", "server", server, "stations", accepted)
	if err := send("END"); err != nil {
		return err
	}
	pkt := make([]byte, 520)
	for {
		extend(2 * time.Minute) // silence this long means the connection is dead
		if _, err := io.ReadFull(r, pkt); err != nil {
			return err
		}
		if string(pkt[:2]) != "SL" {
			return errors.New("lost packet framing")
		}
		if string(pkt[2:6]) == "INFO" {
			continue
		}
		seq, err := strconv.ParseUint(string(pkt[2:8]), 16, 32)
		if err != nil {
			return fmt.Errorf("bad sequence number: %w", err)
		}
		rec, err := mseed.Parse(pkt[8:])
		if err != nil {
			c.OnBad(append([]byte(nil), pkt[8:]...), err)
			continue
		}
		if len(rec.Samples) > 0 {
			c.OnRecord(rec.Network+"."+rec.Station, uint32(seq), rec)
		}
	}
}

func ask(send func(string) error, line func() (string, error), cmd string) (bool, error) {
	if err := send(cmd); err != nil {
		return false, err
	}
	s, err := line()
	return s == "OK", err
}
