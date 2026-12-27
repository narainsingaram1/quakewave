/** Wave travel times, exported from the same table the associator uses. */
export interface TravelTable { stepKm: number; vpvs: number; p: Record<string, number[]> }

export class TravelTimes {
  constructor(private table: TravelTable) {}

  private row(depth: number): number[] {
    const keys = Object.keys(this.table.p);
    const best = keys.reduce((a, b) => (Math.abs(+b - depth) < Math.abs(+a - depth) ? b : a));
    return this.table.p[best]!;
  }

  /** Seconds for the P-wave to reach a distance. */
  p(km: number, depth: number): number {
    const row = this.row(depth);
    const x = Math.min(Math.max(km / this.table.stepKm, 0), row.length - 1.001);
    const i = Math.floor(x);
    return row[i]! + (row[i + 1]! - row[i]!) * (x - i);
  }

  s(km: number, depth: number): number {
    return this.p(km, depth) * this.table.vpvs;
  }

  /** How far a wavefront has reached after some seconds; 0 before it surfaces. */
  radius(seconds: number, depth: number, phase: "P" | "S"): number {
    const t = phase === "S" ? seconds / this.table.vpvs : seconds;
    const row = this.row(depth);
    if (t <= row[0]!) return 0;
    let lo = 0;
    let hi = row.length - 1;
    if (t >= row[hi]!) return hi * this.table.stepKm;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (row[mid]! <= t) lo = mid;
      else hi = mid;
    }
    return (lo + (t - row[lo]!) / (row[hi]! - row[lo]!)) * this.table.stepKm;
  }
}

export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * r) / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** The point a given distance and bearing away. */
export function destination(from: { lat: number; lon: number }, km: number, bearing: number): [number, number] {
  const d = km / 6371;
  const p = (from.lat * Math.PI) / 180;
  const lat = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(bearing));
  const lon = Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(lat));
  return [from.lon + (lon * 180) / Math.PI, (lat * 180) / Math.PI];
}
