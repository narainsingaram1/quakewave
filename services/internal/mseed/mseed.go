// Package mseed decodes miniSEED 2 records, the format used by both the SCEDC
// archive and SeedLink.
package mseed

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

// Record is one decoded miniSEED record.
type Record struct {
	Network, Station, Location, Channel string
	Start                               time.Time
	SampleRate                          float64
	Samples                             []int32
	Length                              int // bytes consumed
}

// ErrShort means the buffer ends before the record does.
var ErrShort = errors.New("mseed: buffer shorter than record")

// Encodings used in the archives we read.
const (
	encInt16  = 1
	encInt32  = 3
	encSteim1 = 10
	encSteim2 = 11
)

// Parse decodes the record at the start of b.
func Parse(b []byte) (*Record, error) {
	if len(b) < 48 {
		return nil, ErrShort
	}
	if q := b[6]; q != 'D' && q != 'R' && q != 'Q' && q != 'M' {
		return nil, fmt.Errorf("mseed: bad quality flag %q", q)
	}
	str := func(a, z int) string { return strings.TrimSpace(string(b[a:z])) }
	r := &Record{Station: str(8, 13), Location: str(13, 15), Channel: str(15, 18), Network: str(18, 20)}

	// SEED does not fix the byte order; a sane year tells us which it is.
	var order binary.ByteOrder = binary.BigEndian
	if y := order.Uint16(b[20:]); y < 1950 || y > 2100 {
		order = binary.LittleEndian
	}
	year, day := order.Uint16(b[20:]), order.Uint16(b[22:])
	if year < 1950 || year > 2100 || day < 1 || day > 366 || b[24] > 23 || b[25] > 59 || b[26] > 60 {
		return nil, errors.New("mseed: bad start time")
	}
	r.Start = time.Date(int(year), 1, 1, int(b[24]), int(b[25]), int(b[26]), int(order.Uint16(b[28:]))*100_000, time.UTC).
		AddDate(0, 0, int(day)-1)
	n := int(order.Uint16(b[30:]))
	r.SampleRate = rate(int16(order.Uint16(b[32:])), int16(order.Uint16(b[34:])))
	// Apply the time correction unless the header says it already was.
	if corr := int32(order.Uint32(b[40:])); corr != 0 && b[36]&0x02 == 0 {
		r.Start = r.Start.Add(time.Duration(corr) * 100 * time.Microsecond)
	}
	dataAt := int(order.Uint16(b[44:]))
	next := int(order.Uint16(b[46:]))

	encoding, exp := -1, 0
	dataOrder := order
	for guard := 0; next != 0 && guard < 32; guard++ {
		if next+8 > len(b) {
			return nil, ErrShort
		}
		switch order.Uint16(b[next:]) {
		case 1000:
			encoding, exp = int(b[next+4]), int(b[next+6])
			if b[next+5] == 1 {
				dataOrder = binary.BigEndian
			} else {
				dataOrder = binary.LittleEndian
			}
		case 1001:
			r.Start = r.Start.Add(time.Duration(int8(b[next+5])) * time.Microsecond)
		}
		following := int(order.Uint16(b[next+2:]))
		if following != 0 && following <= next {
			return nil, errors.New("mseed: blockette chain loops")
		}
		next = following
	}
	if encoding < 0 || exp < 7 || exp > 16 {
		return nil, errors.New("mseed: missing or bad blockette 1000")
	}
	r.Length = 1 << exp
	if len(b) < r.Length {
		return nil, ErrShort
	}
	if n == 0 {
		return r, nil
	}
	if dataAt < 48 || dataAt >= r.Length {
		return nil, errors.New("mseed: bad data offset")
	}
	data := b[dataAt:r.Length]
	var err error
	switch encoding {
	case encInt16:
		if len(data) < 2*n {
			return nil, errors.New("mseed: truncated int16 data")
		}
		r.Samples = make([]int32, n)
		for i := range r.Samples {
			r.Samples[i] = int32(int16(dataOrder.Uint16(data[2*i:])))
		}
	case encInt32:
		if len(data) < 4*n {
			return nil, errors.New("mseed: truncated int32 data")
		}
		r.Samples = make([]int32, n)
		for i := range r.Samples {
			r.Samples[i] = int32(dataOrder.Uint32(data[4*i:]))
		}
	case encSteim1, encSteim2:
		r.Samples, err = steim(data, n, dataOrder, encoding == encSteim2)
	default:
		err = fmt.Errorf("mseed: unsupported encoding %d", encoding)
	}
	return r, err
}

func rate(factor, mult int16) float64 {
	f, m := float64(factor), float64(mult)
	switch {
	case f == 0 || m == 0:
		return 0
	case f > 0 && m > 0:
		return f * m
	case f > 0:
		return -f / m
	case m > 0:
		return -m / f
	default:
		return 1 / (f * m)
	}
}

// steim undoes the difference compression. Each 64-byte frame opens with a word
// of 2-bit codes that say how the other fifteen words are packed.
func steim(data []byte, n int, order binary.ByteOrder, v2 bool) ([]int32, error) {
	diffs := make([]int32, 0, n+7)
	unpack := func(w uint32, count, bits int) {
		for i := count - 1; i >= 0; i-- {
			v := w >> (uint(i) * uint(bits))
			diffs = append(diffs, int32(v<<(32-uint(bits)))>>(32-uint(bits)))
		}
	}
	var first, last int32
	for f := 0; f+64 <= len(data) && len(diffs) < n; f += 64 {
		ctrl := order.Uint32(data[f:])
		for i := 1; i < 16 && len(diffs) < n; i++ {
			w := order.Uint32(data[f+4*i:])
			if f == 0 && i == 1 {
				first = int32(w)
				continue
			}
			if f == 0 && i == 2 {
				last = int32(w)
				continue
			}
			code := ctrl >> (30 - 2*uint(i)) & 3
			sub := w >> 30
			switch {
			case code == 0:
			case code == 1:
				unpack(w, 4, 8)
			case !v2 && code == 2:
				unpack(w, 2, 16)
			case !v2 && code == 3:
				unpack(w, 1, 32)
			case code == 2 && sub == 1:
				unpack(w, 1, 30)
			case code == 2 && sub == 2:
				unpack(w, 2, 15)
			case code == 2 && sub == 3:
				unpack(w, 3, 10)
			case code == 3 && sub == 0:
				unpack(w, 5, 6)
			case code == 3 && sub == 1:
				unpack(w, 6, 5)
			case code == 3 && sub == 2:
				unpack(w, 7, 4)
			default:
				return nil, errors.New("mseed: bad Steim-2 code")
			}
		}
	}
	if len(diffs) < n {
		return nil, fmt.Errorf("mseed: Steim data holds %d of %d samples", len(diffs), n)
	}
	out := make([]int32, n)
	out[0] = first
	for i := 1; i < n; i++ {
		out[i] = out[i-1] + diffs[i]
	}
	if out[n-1] != last {
		return nil, errors.New("mseed: Steim integrity check failed")
	}
	return out, nil
}

// Index converts a time to a sample number on the shared 100 Hz grid.
func Index(t time.Time, rate float64) int64 {
	return int64(math.Round(float64(t.UnixNano()) / 1e9 * rate))
}
