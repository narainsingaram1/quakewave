package seedlink

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strings"
	"testing"

	"github.com/quakewave/quakewave/services/internal/mseed"
)

// serve is a small SeedLink server that plays recorded data.
func serve(t *testing.T, conn net.Conn, records [][]byte, commands chan<- string) {
	r := bufio.NewReader(conn)
	for {
		s, err := r.ReadString('\n')
		if err != nil {
			return
		}
		s = strings.TrimSpace(s)
		commands <- s
		switch {
		case s == "HELLO":
			fmt.Fprint(conn, "SeedLink v3.1 test\r\nTest network\r\n")
		case s == "STATION NONE CI":
			fmt.Fprint(conn, "ERROR\r\n")
		case s == "END":
			for i, rec := range records {
				fmt.Fprintf(conn, "SL%06X", i+100)
				if _, err := conn.Write(rec); err != nil {
					return
				}
			}
			conn.Close()
			return
		default:
			fmt.Fprint(conn, "OK\r\n")
		}
	}
}

func load(t *testing.T) (records [][]byte) {
	raw, err := os.ReadFile("../../../data/replays/ridgecrest-m71/waveforms.mseed")
	if err != nil {
		t.Fatal(err)
	}
	var id string
	for ; len(raw) >= 512; raw = raw[512:] {
		s := string(raw[8:13])
		if id == "" {
			id = s
		}
		if s != id {
			break
		}
		records = append(records, raw[:512])
	}
	// The file holds one channel after another; a live feed mixes them.
	sort.SliceStable(records, func(i, j int) bool {
		a, _ := mseed.Parse(records[i])
		b, _ := mseed.Parse(records[j])
		return a.Start.Before(b.Start)
	})
	return
}

func TestConversationAndAssembly(t *testing.T) {
	records := load(t)
	first, err := mseed.Parse(records[0])
	if err != nil {
		t.Fatal(err)
	}
	id := first.Network + "." + first.Station
	bad := append([]byte(nil), records[0]...)
	bad[6] = 'X'
	records = append(records, bad)

	client, server := net.Pipe()
	commands := make(chan string, 100)
	go serve(t, server, records, commands)
	var got, broken int
	var ready []Ready
	asm := &Assembler{MaxHold: 8}
	c := &Client{
		Stations: map[string]string{id: "HN", "CI.NONE": "HN"},
		Resume:   func(s string) (uint32, bool) { return 0x100, s == id },
		OnRecord: func(s string, seq uint32, r *mseed.Record) {
			got++
			ready = append(ready, asm.Add(s, r)...)
		},
		OnBad: func([]byte, error) { broken++ },
	}
	if err := c.converse(client); err != io.EOF {
		t.Fatalf("ended with %v", err)
	}
	if got != len(records)-1 || broken != 1 {
		t.Fatalf("got %d records and %d broken, sent %d", got, broken, len(records))
	}
	close(commands)
	resumed := false
	for s := range commands {
		resumed = resumed || s == "DATA 0000E8"
	}
	if !resumed {
		t.Error("did not resume from the last sequence number")
	}
	if len(ready) < 150 {
		t.Fatalf("assembled only %d seconds", len(ready))
	}
	for i := 1; i < len(ready); i++ {
		if ready[i].Seq != ready[i-1].Seq+1 {
			t.Fatalf("second %d follows %d", ready[i].Seq, ready[i-1].Seq)
		}
	}
}
