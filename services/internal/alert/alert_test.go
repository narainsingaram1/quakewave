package alert

import (
	"testing"

	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
)

func rev(m float64, s qwv1.EventStatus, reduced bool) *qwv1.EventRevision {
	return &qwv1.EventRevision{Magnitude: m, Status: s, CoverageReduced: reduced}
}

const (
	active    = qwv1.EventStatus_EVENT_STATUS_ACTIVE
	cancelled = qwv1.EventStatus_EVENT_STATUS_CANCELLED
	final     = qwv1.EventStatus_EVENT_STATUS_FINAL
)

func TestTransitions(t *testing.T) {
	for _, c := range []struct {
		name string
		prev qwv1.AlertState
		rev  *qwv1.EventRevision
		want qwv1.AlertState
		ok   bool
	}{
		{"small stays a candidate", None, rev(2.9, active, false), Candidate, true},
		{"large is issued at once", None, rev(5, active, false), Issued, true},
		{"candidate grows into an alert", Candidate, rev(3.6, active, false), Issued, true},
		{"issued then updated", Issued, rev(5.4, active, false), Updated, true},
		{"never withdrawn because the estimate dropped", Updated, rev(3.1, active, false), Updated, true},
		{"reduced coverage blocks issuing", None, rev(5, active, true), Candidate, true},
		{"reduced coverage does not hide an issued alert", Issued, rev(5, active, true), Updated, true},
		{"cancelled", Updated, rev(5, cancelled, false), Cancelled, true},
		{"ended", Updated, rev(5, final, false), Ended, true},
		{"nothing after cancelled", Cancelled, rev(6, active, false), Cancelled, false},
		{"nothing after ended", Ended, rev(6, active, false), Ended, false},
	} {
		got, ok := Next(c.prev, c.rev)
		if got != c.want || ok != c.ok {
			t.Errorf("%s: got %v %v, want %v %v", c.name, got, ok, c.want, c.ok)
		}
	}
}
