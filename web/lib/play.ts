import { intensity } from "./shaking";
import { destination, distanceKm } from "./traveltime";
import { ALERT_OVERHEAD, SPARSE_KM, type Point, type Stations, type Town, type WorldTimes } from "./world";

/** Any earthquake the world view can play: live, or from the past. */
export interface Shock extends Point { id: string; mag: number; depth: number; place: string; time?: number; year: number }

export interface CityRow { name: string; country: string; km: number; mmi: number; s: number }

/** Seconds from the start to the first possible alert, or null without a near enough network. */
export function alertTime(q: Shock, stations: Stations, times: WorldTimes): number | null {
  const near = stations.fourth(q, SPARSE_KM);
  return near === Infinity ? null : times.p(near, q.depth) + ALERT_OVERHEAD;
}

const FELT = 2.5;
/** The towns that matter most for it, by size and shaking together, nearest first. */
export function townsFor(q: Shock, towns: Town[], times: WorldTimes, most = 9): CityRow[] {
  const felt = towns.flatMap((t) => {
    if (Math.abs(t.lat - q.lat) > 14) return [];
    const km = distanceKm(q, t);
    const mmi = km > 1500 ? 0 : intensity(q.mag, km, q.depth);
    return mmi < FELT ? [] : [{ t, km, mmi, rank: Math.log10(Math.max(t.population, 1000)) + mmi }];
  }).sort((a, b) => b.rank - a.rank);
  const picked: typeof felt = [];
  for (const f of felt) {
    if (picked.length >= most) break;
    // Leave out suburbs of a town already listed.
    if (picked.every((p) => distanceKm(p.t, f.t) >= Math.min(60, f.km / 2))) picked.push(f);
  }
  return picked.map(({ t, km, mmi }) => ({ name: t.name, country: t.country, km, mmi, s: times.s(km, q.depth) })).sort((a, b) => a.s - b.s);
}

/** How far a wave has come after t seconds, or 0 before it surfaces. */
export function reach(times: WorldTimes, phase: "p" | "s", t: number, depth: number): number {
  if (t <= times[phase](0, depth)) return 0;
  let [lo, hi] = [0, times.reach];
  if (t >= times[phase](hi, depth)) return hi;
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2;
    if (times[phase](mid, depth) < t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** A circle on the globe. Longitudes run on past 180 so the line never jumps. */
export function circle(at: Point, km: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i <= 120; i++) {
    const [lon, lat] = destination(at, km, (i / 120) * 2 * Math.PI);
    const last = out.at(-1)?.[0] ?? lon;
    out.push([lon + 360 * Math.round((last - lon) / 360), lat]);
  }
  return out;
}
