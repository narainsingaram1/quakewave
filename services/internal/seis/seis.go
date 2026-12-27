// Package seis holds the constants and small helpers every service shares.
package seis

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// The whole system works on one grid: 100 samples per second, 4-second windows.
const (
	Rate          = 100
	WindowSamples = 400
	HopSamples    = 25 // 250 ms
	NsPerSample   = int64(1e9) / Rate
	Region        = "socal"
	SchemaVersion = 1
)

// Components is the fixed channel order in a window.
var Components = [3]string{"Z", "N", "E"}

// ComponentIndex maps a component letter to its row, or -1.
func ComponentIndex(code string) int {
	switch code {
	case "Z", "3":
		return 0
	case "N", "1":
		return 1
	case "E", "2":
		return 2
	}
	return -1
}

// ID builds a deterministic message ID.
func ID(parts ...any) string {
	h := sha256.Sum256([]byte(fmt.Sprint(parts...)))
	return hex.EncodeToString(h[:10])
}

// SetBit marks sample i as present.
func SetBit(m []byte, i int) { m[i>>3] |= 1 << (i & 7) }

// Bit reports whether sample i is present.
func Bit(m []byte, i int) bool { return i>>3 < len(m) && m[i>>3]&(1<<(i&7)) != 0 }
