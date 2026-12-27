package replay

import (
	"hash/fnv"
	"math"
	"math/rand/v2"
)

// Delay is the simulated telemetry delay. It is random but repeatable: the same
// station and second always get the same delay, so two runs can be compared.
type Delay struct {
	Median float64 // seconds
	Spread float64 // sigma of the log
	Seed   uint64
}

// For returns the delay in seconds for one packet.
func (d Delay) For(station string, seq int64) float64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(station))
	base := rand.New(rand.NewPCG(h.Sum64(), d.Seed))
	each := rand.New(rand.NewPCG(h.Sum64()^uint64(seq), d.Seed+1))
	// Most of the variation is between stations; a little is packet to packet.
	return d.Median * math.Exp(d.Spread*(0.85*base.NormFloat64()+0.35*each.NormFloat64()))
}
