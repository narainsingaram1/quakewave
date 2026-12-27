// Package alert moves each earthquake through a fixed set of alert states.
//
//	candidate -> issued -> updated ... -> ended
//	     \---------\----------\---------> cancelled
//
// The next state depends only on the previous state and the event revision, so
// every gateway replica, and a replica that restarts, reaches the same answer.
package alert

import (
	qwv1 "github.com/quakewave/quakewave/services/gen/quakewave/v1"
	"github.com/quakewave/quakewave/services/internal/seis"
)

// IssueMagnitude is the smallest estimate that turns a candidate into an alert.
const IssueMagnitude = 3.5

const (
	None      = qwv1.AlertState_ALERT_STATE_UNSPECIFIED
	Candidate = qwv1.AlertState_ALERT_STATE_CANDIDATE
	Issued    = qwv1.AlertState_ALERT_STATE_ISSUED
	Updated   = qwv1.AlertState_ALERT_STATE_UPDATED
	Cancelled = qwv1.AlertState_ALERT_STATE_CANCELLED
	Ended     = qwv1.AlertState_ALERT_STATE_ENDED
)

// Terminal states accept no further changes.
func Terminal(s qwv1.AlertState) bool { return s == Cancelled || s == Ended }

// Next returns the state after a revision. ok is false when the revision must be
// ignored because the alert is already over.
func Next(prev qwv1.AlertState, r *qwv1.EventRevision) (next qwv1.AlertState, ok bool) {
	if Terminal(prev) {
		return prev, false
	}
	switch r.Status {
	case qwv1.EventStatus_EVENT_STATUS_CANCELLED:
		return Cancelled, true
	case qwv1.EventStatus_EVENT_STATUS_FINAL:
		return Ended, true
	}
	if prev == Issued || prev == Updated {
		return Updated, true // never silently withdrawn
	}
	if r.Magnitude >= IssueMagnitude && !r.CoverageReduced {
		return Issued, true
	}
	return Candidate, true
}

// New builds the alert message for a revision. Its ID is stable, so a repeat is
// recognisable.
func New(r *qwv1.EventRevision, state qwv1.AlertState) *qwv1.Alert {
	return &qwv1.Alert{
		Meta: &qwv1.Meta{SchemaVersion: seis.SchemaVersion, RunId: r.Meta.RunId, SensorTimeNs: r.DecidedTimeNs,
			MessageId: seis.ID("alert", r.Meta.RunId, r.EventId, r.Revision), Hops: r.Meta.Hops},
		EventId: r.EventId, Revision: r.Revision, State: state, Event: r, Simulation: true,
	}
}

// Name is the state as the API and database spell it.
func Name(s qwv1.AlertState) string {
	switch s {
	case Candidate:
		return "candidate"
	case Issued:
		return "issued"
	case Updated:
		return "updated"
	case Cancelled:
		return "cancelled"
	case Ended:
		return "ended"
	}
	return "unknown"
}
