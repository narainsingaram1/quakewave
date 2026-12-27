package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
	"golang.org/x/time/rate"

	"github.com/quakewave/quakewave/services/internal/obs"
)

const (
	cookieName = "qw_session"
	sessionFor = 8 * time.Hour
	roleAdmin  = "admin"
)

type session struct {
	User string `json:"u"`
	Role string `json:"r"`
	Exp  int64  `json:"e"`
}

// auth signs sessions into a cookie, so any gateway replica can check them.
type auth struct {
	user   string
	hash   []byte
	key    []byte
	secure bool
}

func newAuth() (*auth, error) {
	a := &auth{user: obs.Env("QW_ADMIN_USER", "admin"), secure: obs.Env("QW_COOKIE_SECURE", "true") == "true"}
	if h := obs.Env("QW_ADMIN_PASSWORD_HASH", ""); h != "" {
		a.hash = []byte(h)
	} else if p := obs.Env("QW_ADMIN_PASSWORD", ""); p != "" {
		h, err := bcrypt.GenerateFromPassword([]byte(p), bcrypt.DefaultCost)
		if err != nil {
			return nil, err
		}
		a.hash = h
	} else {
		slog.Warn("no admin password set; the failure controls are disabled")
	}
	if k := obs.Env("QW_SESSION_KEY", ""); len(k) >= 32 {
		a.key = []byte(k)
	} else if k != "" {
		return nil, errors.New("QW_SESSION_KEY must be at least 32 characters")
	} else {
		a.key = make([]byte, 32)
		if _, err := rand.Read(a.key); err != nil {
			return nil, err
		}
	}
	return a, nil
}

func (a *auth) sign(payload string) string {
	m := hmac.New(sha256.New, a.key)
	m.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (a *auth) check(r *http.Request) *session {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return nil
	}
	payload, mac, ok := strings.Cut(c.Value, ".")
	if !ok || !hmac.Equal([]byte(mac), []byte(a.sign(payload))) {
		return nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil
	}
	var s session
	if json.Unmarshal(raw, &s) != nil || time.Now().Unix() > s.Exp {
		return nil
	}
	return &s
}

func (a *auth) login(w http.ResponseWriter, r *http.Request) {
	var in struct{ User, Password string }
	if !readJSON(w, r, &in) {
		return
	}
	// Always spend the time of a real comparison, whatever the user name.
	hash := a.hash
	if len(hash) == 0 {
		hash = []byte("$2a$10$Zm2k.XhZqHwRx6pZwFKBxeqqgNkFy0X2ZFyQmwqN8ay3ug3FDYKCy")
	}
	bad := bcrypt.CompareHashAndPassword(hash, []byte(in.Password)) != nil
	if bad || in.User != a.user || len(a.hash) == 0 {
		slog.Warn("sign-in failed", "ip", clientIP(r))
		fail(w, http.StatusUnauthorized, "That user name and password do not match.")
		return
	}
	s := session{User: in.User, Role: roleAdmin, Exp: time.Now().Add(sessionFor).Unix()}
	raw, _ := json.Marshal(s)
	payload := base64.RawURLEncoding.EncodeToString(raw)
	http.SetCookie(w, a.cookie(payload+"."+a.sign(payload), int(sessionFor.Seconds())))
	slog.Info("signed in", "user", s.User, "ip", clientIP(r))
	reply(w, map[string]string{"user": s.User, "role": s.Role})
}

func (a *auth) logout(w http.ResponseWriter, _ *http.Request) {
	http.SetCookie(w, a.cookie("", -1))
	w.WriteHeader(http.StatusNoContent)
}

func (a *auth) cookie(value string, age int) *http.Cookie {
	return &http.Cookie{Name: cookieName, Value: value, Path: "/", MaxAge: age, HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteStrictMode}
}

func (a *auth) whoami(w http.ResponseWriter, r *http.Request) {
	if s := a.check(r); s != nil {
		reply(w, map[string]string{"user": s.User, "role": s.Role})
		return
	}
	reply(w, map[string]any{"user": nil, "role": "viewer"})
}

func (a *auth) admin(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s := a.check(r)
		if s == nil {
			fail(w, http.StatusUnauthorized, "Sign in to use the controls.")
			return
		}
		if s.Role != roleAdmin {
			fail(w, http.StatusForbidden, "Your account cannot use the controls.")
			return
		}
		slog.Info("admin action", "user", s.User, "path", r.URL.Path)
		h(w, r)
	}
}

// limiter allows each address a steady rate with a burst.
type limiter struct {
	mu    sync.Mutex
	rate  rate.Limit
	burst int
	seen  map[string]*visitor
}

type visitor struct {
	*rate.Limiter
	last time.Time
}

func newLimiter(perSecond float64, burst int) *limiter {
	return &limiter{rate: rate.Limit(perSecond), burst: burst, seen: map[string]*visitor{}}
}

func (l *limiter) wrap(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !l.allow(clientIP(r)) {
			w.Header().Set("Retry-After", "5")
			fail(w, http.StatusTooManyRequests, "Too many requests. Wait a few seconds and try again.")
			return
		}
		h(w, r)
	}
}

func (l *limiter) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.seen) > 10000 {
		for k, v := range l.seen {
			if time.Since(v.last) > time.Minute {
				delete(l.seen, k)
			}
		}
	}
	v := l.seen[ip]
	if v == nil {
		v = &visitor{Limiter: rate.NewLimiter(l.rate, l.burst)}
		l.seen[ip] = v
	}
	v.last = time.Now()
	return v.Allow()
}

// clientIP trusts X-Forwarded-For only when told a proxy sets it.
func clientIP(r *http.Request) string {
	if obs.Env("QW_TRUST_PROXY", "") == "true" {
		parts := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		if ip := strings.TrimSpace(parts[len(parts)-1]); ip != "" {
			return ip
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
