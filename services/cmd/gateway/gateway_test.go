package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
)

func run(id string) *qwv1.RunState {
	return &qwv1.RunState{RunId: id, Kind: qwv1.RunKind_RUN_KIND_REPLAY, Status: qwv1.RunStatus_RUN_STATUS_RUNNING, Speed: 1, ClockWallNs: time.Now().UnixNano(), ClockSensorNs: 1e18}
}

func event(run, id string, rev uint32, m float64) *qwv1.EventRevision {
	return &qwv1.EventRevision{Meta: &qwv1.Meta{RunId: run}, EventId: id, Revision: rev, Magnitude: m, Status: qwv1.EventStatus_EVENT_STATUS_ACTIVE}
}

type message struct {
	Type    string
	Epoch   string
	Seq     uint64
	Kind    string
	Updates []struct {
		Seq  uint64
		Kind string
	}
	Events []struct {
		Revision  uint32
		State     string
		AlertedAt *float64
		History   []struct{ Revision uint32 }
	}
}

func parse(t *testing.T, raw []byte) (m message) {
	t.Helper()
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return
}

func TestBrowserCatchesUpFromItsLastUpdate(t *testing.T) {
	f := newFeed()
	f.onRun(run("a"))
	c, first := f.join("", 0)
	snap := parse(t, first[0])
	if snap.Type != "snapshot" {
		t.Fatalf("first message is %q", snap.Type)
	}
	f.onEvent(event("a", "e", 1, 5))
	seen := parse(t, <-c.out)
	f.leave(c)
	f.onEvent(event("a", "e", 2, 5.5)) // missed while away
	f.onEvent(event("a", "e", 3, 6))
	_, first = f.join(seen.Epoch, seen.Seq)
	up := parse(t, first[0])
	if up.Type != "catchup" || len(up.Updates) != 2 || up.Updates[0].Seq != seen.Seq+1 {
		t.Fatalf("got %s with %d updates", up.Type, len(up.Updates))
	}
	// A different gateway has a different epoch, so it sends everything.
	_, first = f.join("another-gateway", seen.Seq)
	full := parse(t, first[0])
	if full.Type != "snapshot" || full.Events[0].Revision != 3 || full.Events[0].State != "updated" || full.Events[0].AlertedAt == nil || len(full.Events[0].History) != 3 {
		t.Fatalf("got %+v", full)
	}
}

func TestRepeatedAndOldRevisionsAreIgnored(t *testing.T) {
	f := newFeed()
	f.onRun(run("a"))
	_, a := f.onEvent(event("a", "e", 1, 5))
	_, b := f.onEvent(event("a", "e", 1, 5))
	_, c := f.onEvent(event("old-run", "e", 2, 5))
	if !a || b || c {
		t.Fatalf("accepted: %v %v %v", a, b, c)
	}
}

func TestSlowBrowserIsDroppedNotWaitedFor(t *testing.T) {
	f := newFeed()
	f.onRun(run("a"))
	c, _ := f.join("", 0)
	for i := range uint32(clientQueue + 10) {
		f.onEvent(event("a", "e", i+1, 5))
	}
	if !c.closed || len(f.clients) != 0 {
		t.Fatal("slow browser still connected")
	}
}

func testAuth(t *testing.T) *auth {
	t.Setenv("QW_ADMIN_PASSWORD", "test-only-password")
	t.Setenv("QW_SESSION_KEY", strings.Repeat("k", 32))
	a, err := newAuth()
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func login(a *auth, user, password string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	a.login(w, httptest.NewRequest("POST", "/api/session", strings.NewReader(`{"user":"`+user+`","password":"`+password+`"}`)))
	return w
}

func TestControlsNeedASignedInAdmin(t *testing.T) {
	a := testAuth(t)
	h := a.admin(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	try := func(c *http.Cookie) int {
		r := httptest.NewRequest("POST", "/api/admin/replay", nil)
		if c != nil {
			r.AddCookie(c)
		}
		w := httptest.NewRecorder()
		h(w, r)
		return w.Code
	}
	if try(nil) != http.StatusUnauthorized {
		t.Error("no cookie was accepted")
	}
	if login(a, "admin", "wrong").Code != http.StatusUnauthorized || login(a, "someone", "test-only-password").Code != http.StatusUnauthorized {
		t.Error("bad credentials were accepted")
	}
	ok := login(a, "admin", "test-only-password")
	c := ok.Result().Cookies()[0]
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode {
		t.Error("cookie is not locked down")
	}
	if try(c) != http.StatusTeapot {
		t.Error("admin was refused")
	}
	forged := *c
	forged.Value = strings.Replace(c.Value, ".", "x.", 1)
	if try(&forged) != http.StatusUnauthorized {
		t.Error("forged cookie was accepted")
	}
}

func TestCrossSiteWritesAreRefused(t *testing.T) {
	g := &gateway{}
	h := g.protect(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	r := httptest.NewRequest("POST", "http://quake.example/api/admin/replay", nil)
	r.Header.Set("Origin", "https://evil.example")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("got %d", w.Code)
	}
}

func TestRateLimit(t *testing.T) {
	l := newLimiter(0.001, 3)
	n := 0
	for range 10 {
		if l.allow("1.2.3.4") {
			n++
		}
	}
	if n != 3 || !l.allow("5.6.7.8") {
		t.Fatalf("allowed %d", n)
	}
}
