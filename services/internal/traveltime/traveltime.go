// Package traveltime predicts P and S arrival times in a layered crust.
//
// The velocity model is the standard Southern California model of Hadley and
// Kanamori (1977). For each source depth and distance the first arrival is the
// earliest of the direct ray and the head wave along every deeper interface.
package traveltime

import "math"

type layer struct{ top, vp float64 }

// Depth in km, velocity in km/s.
var crust = []layer{{0, 5.5}, {5.5, 6.3}, {16, 6.7}, {32, 7.8}}

// VpVs is the ratio of P to S speed.
const VpVs = 1.73

const (
	maxDistKm  = 800
	maxDepthKm = 30
	distStep   = 1.0
	depthStep  = 1.0
)

const (
	nDist  = int(maxDistKm/distStep) + 1
	nDepth = int(maxDepthKm/depthStep) + 1
)

// Table holds precomputed first-arrival P times on a regular grid.
type Table struct{ p [nDepth][nDist]float32 }

// New computes the table. It takes a few milliseconds.
func New() *Table {
	t := &Table{}
	for i := 0; i < nDepth; i++ {
		for j := 0; j < nDist; j++ {
			t.p[i][j] = float32(firstArrival(float64(j)*distStep, float64(i)*depthStep))
		}
	}
	return t
}

// P returns the P-wave travel time in seconds.
func (t *Table) P(distKm, depthKm float64) float64 {
	d := math.Min(math.Max(distKm, 0), maxDistKm-1e-6) / distStep
	z := math.Min(math.Max(depthKm, 0), maxDepthKm-1e-6) / depthStep
	i, j := int(z), int(d)
	fz, fd := z-float64(i), d-float64(j)
	a := float64(t.p[i][j])*(1-fd) + float64(t.p[i][j+1])*fd
	b := float64(t.p[i+1][j])*(1-fd) + float64(t.p[i+1][j+1])*fd
	return a*(1-fz) + b*fz
}

// S returns the S-wave travel time in seconds.
func (t *Table) S(distKm, depthKm float64) float64 { return VpVs * t.P(distKm, depthKm) }

func thicknessBetween(k int, a, b float64) float64 {
	top := crust[k].top
	bottom := math.Inf(1)
	if k+1 < len(crust) {
		bottom = crust[k+1].top
	}
	return math.Max(0, math.Min(b, bottom)-math.Max(a, top))
}

func firstArrival(x, depth float64) float64 {
	best := direct(x, depth)
	src := 0
	for k := range crust {
		if depth >= crust[k].top {
			src = k
		}
	}
	for k := src + 1; k < len(crust); k++ {
		if t, ok := headWave(x, depth, k); ok && t < best {
			best = t
		}
	}
	return best
}

// direct traces the up-going ray by bisecting on its ray parameter.
func direct(x, depth float64) float64 {
	if depth < 1e-9 {
		return x / crust[0].vp
	}
	vmax := 0.0
	var h, v []float64
	for k := range crust {
		if d := thicknessBetween(k, 0, depth); d > 0 {
			h, v = append(h, d), append(v, crust[k].vp)
			vmax = math.Max(vmax, crust[k].vp)
		}
	}
	reach := func(p float64) (dist, time float64) {
		for i := range h {
			c := math.Sqrt(math.Max(1e-18, 1-p*p*v[i]*v[i]))
			dist += h[i] * p * v[i] / c
			time += h[i] / (v[i] * c)
		}
		return
	}
	lo, hi := 0.0, 1/vmax
	for range 80 {
		mid := (lo + hi) / 2
		if d, _ := reach(mid); d < x {
			lo = mid
		} else {
			hi = mid
		}
	}
	d, t := reach(lo)
	// Any remaining distance is travelled horizontally at the ray's own speed.
	return t + (x-d)*lo
}

func headWave(x, depth float64, k int) (float64, bool) {
	p := 1 / crust[k].vp
	var crit, t float64
	for i := 0; i < k; i++ {
		// Down from the source, then up to the surface.
		h := thicknessBetween(i, depth, crust[k].top) + thicknessBetween(i, 0, crust[k].top)
		c := math.Sqrt(1 - p*p*crust[i].vp*crust[i].vp)
		crit += h * p * crust[i].vp / c
		t += h * c / crust[i].vp
	}
	if x < crit {
		return 0, false
	}
	return x*p + t, true
}
