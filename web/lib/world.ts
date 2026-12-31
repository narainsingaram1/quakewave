import { intensity, ROUGH_DEPTH } from "./shaking";
import { distanceKm } from "./traveltime";

export interface Point { lat: number; lon: number }
export interface WorldQuake extends Point { year: number; mag: number; depth: number; place: string; event?: string }
export interface Town extends Point { name: string; country: string; population: number }

/** P and S first arrivals from the ak135 model, by depth and distance. */
export interface WorldTable { km: number[]; depths: number[]; p: number[][]; s: number[][] }

const bracket = (axis: number[], v: number): [number, number] => {
  const x = Math.min(Math.max(v, axis[0]!), axis.at(-1)!);
  let i = 0;
  while (i < axis.length - 2 && axis[i + 1]! <= x) i++;
  return [i, (x - axis[i]!) / (axis[i + 1]! - axis[i]!)];
};

export class WorldTimes {
  constructor(private t: WorldTable) {}
  get reach(): number { return this.t.km.at(-1)!; }
  private read(grid: number[][], km: number, depth: number): number {
    const [i, f] = bracket(this.t.km, km);
    const [j, g] = bracket(this.t.depths, depth);
    const row = (r: number[]) => r[i]! * (1 - f) + r[i + 1]! * f;
    return row(grid[j]!) * (1 - g) + row(grid[j + 1]!) * g;
  }
  p(km: number, depth: number): number { return this.read(this.t.p, km, depth); }
  s(km: number, depth: number): number { return this.read(this.t.s, km, depth); }
}

/**
 * Seconds from the P-wave reaching the fourth-nearest station to the alert, the
 * median over the Southern California benchmark. Elsewhere it is an assumption:
 * that a network there would stream and process its data as quickly.
 */
export const ALERT_OVERHEAD = 1.9;
const NEEDED = 4;
/** Beyond this there is no usable open network, only distant stations. */
export const SPARSE_KM = 150;

/** The world's open stations, in one-degree cells so that a search stays local. */
export class Stations {
  private cells = new Map<number, number[]>();
  constructor(readonly at: number[]) {
    for (let i = 0; i < at.length; i += 2) {
      const k = Stations.key(Math.floor(at[i]!), Math.floor(at[i + 1]!));
      const c = this.cells.get(k);
      if (c) c.push(i);
      else this.cells.set(k, [i]);
    }
  }
  private static key(lat: number, lon: number): number { return (lat + 90) * 360 + ((((lon + 180) % 360) + 360) % 360); }

  /** Distance to the fourth-nearest station, or Infinity past `limit` km. */
  fourth(p: Point, limit = 1000): number {
    const best = [Infinity, Infinity, Infinity, Infinity];
    const cos = Math.max(0.02, Math.cos((Math.min(89, Math.abs(p.lat) + limit / 111) * Math.PI) / 180));
    const [y, x] = [Math.floor(p.lat), Math.floor(p.lon)];
    for (let ring = 0; ring <= 180; ring++) {
      // Everything in this ring is at least this far away.
      const nearest = Math.max(0, ring - 1) * 111 * cos;
      if (nearest > Math.min(best[NEEDED - 1]!, limit)) break;
      for (let dy = -ring; dy <= ring; dy++) {
        if (y + dy < -90 || y + dy > 90) continue;
        const step = Math.abs(dy) === ring || ring === 0 ? 1 : 2 * ring;
        for (let dx = -ring; dx <= ring; dx += step) {
          for (const i of this.cells.get(Stations.key(y + dy, x + dx)) ?? []) {
            const d = distanceKm(p, { lat: this.at[i]!, lon: this.at[i + 1]! });
            if (d >= best[NEEDED - 1]!) continue;
            best[NEEDED - 1] = d;
            best.sort((a, b) => a - b);
          }
        }
      }
    }
    return best[NEEDED - 1]! <= limit ? best[NEEDED - 1]! : Infinity;
  }
}

export interface Forecast {
  quake: WorldQuake;
  km: number;
  mmi: number;
  /** Seconds of warning, or null where too few open stations are near the source. */
  warning: number | null;
}

/** Warning at a place, or null if fewer than four open stations are near the source. */
export function warningAt(source: Point & { depth: number }, place: Point, stations: Stations, times: WorldTimes): number | null {
  const near = stations.fourth(source, SPARSE_KM);
  if (near === Infinity) return null;
  return times.s(distanceKm(source, place), source.depth) - times.p(near, source.depth) - ALERT_OVERHEAD;
}

/** Past earthquakes a place would feel at `least` or more, strongest first. */
export function felt(place: Point, quakes: WorldQuake[], stations: Stations, times: WorldTimes, least = 4): Forecast[] {
  const out: Forecast[] = [];
  for (const quake of quakes) {
    // The shaking formula is for shallow earthquakes; very deep ones break it.
    if (Math.abs(quake.lat - place.lat) > 15 || quake.depth > ROUGH_DEPTH) continue;
    const km = distanceKm(place, quake);
    if (km > 1500) continue;
    const mmi = intensity(quake.mag, km, quake.depth);
    if (mmi >= least) out.push({ quake, km, mmi, warning: warningAt(quake, place, stations, times) });
  }
  return out.sort((a, b) => b.mmi - a.mmi);
}

export const readQuakes = (rows: [number, number, number, number, number, string, string?][]): WorldQuake[] =>
  rows.map(([year, mag, lat, lon, depth, place, event]) => ({ year, mag, lat, lon, depth, place, ...(event ? { event } : {}) }));
export const readTowns = (rows: [string, string, number, number, number][]): Town[] =>
  rows.map(([name, country, lat, lon, population]) => ({ name, country, lat, lon, population }));

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Towns whose name starts with the text, then those that contain it, largest first. */
export function search(towns: Town[], text: string, limit = 8): Town[] {
  const q = plain(text.trim());
  if (q.length < 2) return [];
  const starts: Town[] = [];
  const holds: Town[] = [];
  for (const t of towns) {
    if (plain(`${t.name}, ${t.country}`).startsWith(q)) starts.push(t);
    else if (plain(t.name).includes(q)) holds.push(t);
    if (starts.length >= limit) break;
  }
  return [...starts, ...holds].slice(0, limit);
}
