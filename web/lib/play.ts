import { estimate } from "./rupture";
import { intensity, MATTERS } from "./shaking";
import { distanceKm } from "./traveltime";
import { ALERT_OVERHEAD, SPARSE_KM, type Point, type Stations, type Town, type WorldTimes } from "./world";

/** Any earthquake the world view can play: live, or from the past. */
export interface Shock extends Point { id: string; mag: number; depth: number; place: string; time?: number; year: number; /** USGS id, to find its ShakeMap. */ event?: string;
  /** The way the fault runs, in degrees from north, for an earthquake drawn as a line and not a point. */ strike?: number;
  /** Still being set up, so the map should stay where it is. */ draft?: boolean }

export interface CityRow extends Point { name: string; country: string; km: number; mmi: number; s: number }

/** Seconds from the start to the first possible alert, or null without a near enough network. */
export function alertTime(q: Shock, stations: Stations, times: WorldTimes): number | null {
  const near = stations.fourth(q, SPARSE_KM);
  return near === Infinity ? null : times.p(near, q.depth) + ALERT_OVERHEAD;
}

const FELT = 2.5;
/** The towns that matter most for it, by size and shaking together, nearest first. */
export function townsFor(q: Shock, towns: Town[], times: WorldTimes, most = 9, shaking: (t: Point, km: number) => number = estimate(q)): CityRow[] {
  const felt = towns.flatMap((t) => {
    if (Math.abs(t.lat - q.lat) > 14) return [];
    const km = distanceKm(q, t);
    const mmi = km > 1500 ? 0 : shaking(t, km);
    return mmi < FELT ? [] : [{ t, km, mmi, rank: Math.log10(Math.max(t.population, 1000)) + mmi }];
  }).sort((a, b) => b.rank - a.rank);
  const picked: typeof felt = [];
  for (const f of felt) {
    if (picked.length >= most) break;
    // Leave out suburbs of a town already listed.
    if (picked.every((p) => distanceKm(p.t, f.t) >= Math.min(60, f.km / 2))) picked.push(f);
  }
  return picked.map(({ t, km, mmi }) => ({ lat: t.lat, lon: t.lon, name: t.name, country: t.country, km, mmi, s: times.s(km, q.depth) })).sort((a, b) => a.s - b.s);
}

/** The earthquake that shook the most townspeople at Moderate or more, or null if none did. */
export function mostFelt(quakes: Shock[], towns: Town[]): Shock | null {
  let [best, most] = [null as Shock | null, 0];
  for (const q of quakes) {
    if (intensity(q.mag, 0, q.depth) < MATTERS) continue;
    let sum = 0;
    for (const t of towns) {
      if (Math.abs(t.lat - q.lat) > 8) continue;
      const mmi = intensity(q.mag, distanceKm(q, t), q.depth);
      if (mmi >= MATTERS) sum += t.population * 2 ** (mmi - MATTERS);
    }
    if (sum > most) [best, most] = [q, sum];
  }
  return best;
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

/** How far the wave has come underground, measured from where the earthquake began. */
export function reachBelow(times: WorldTimes, phase: "p" | "s", t: number, depth: number): number {
  const up = times[phase](0, depth);
  return t < up ? (depth * Math.max(0, t)) / up : Math.hypot(depth, reach(times, phase, t, depth));
}
