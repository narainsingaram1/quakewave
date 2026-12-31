import type { Shock } from "./play";
import { faultLength } from "./rupture";
import { intensity } from "./shaking";
import { destination, distanceKm } from "./traveltime";
import type { Point } from "./world";

/*
 * How likely aftershocks are, and one possible month of them.
 *
 * bench/aftershocks.py explains the model, fits it on 1980 to 2009 and tests it
 * on every earthquake of magnitude 6 or more from 2010 to 2024.
 */

interface Class { a: number; sigma: number; least: number; sequences: number }
export interface Model { p: number; c: number; classes: Record<string, Class> }
export interface Bin { said: number; was: number; n: number }
export interface Score { n: number; expected: number; happened: number; skill: number; inside: number; bins: Bin[] }
export interface AftershockFile { model: Model; test: { fitted: number; tested: number; scores: Record<string, Score> }; checks: { mag: number; depth: number; start: number; end: number; least: number; seen: [number, number, number] | null; chance: number }[] }

export const HOUR = 1 / 24;
/** Smallest mainshock the test covered, and the smallest one worth a forecast. */
export const TESTED_FROM = 6;
export const FORECAST_FROM = 5.5;
/** Aftershocks counted before a moment: how many of magnitude 5 or more, from when to when, in days. */
export type Seen = [count: number, from: number, to: number];

const Z = Array.from({ length: 57 }, (_, i) => -3.5 + i / 8);
const BELL = (() => { const w = Z.map((z) => Math.exp((-z * z) / 2)); const sum = w.reduce((a, b) => a + b, 0); return w.map((x) => x / sum); })();

export function omori(m: Model, from: number, to: number): number {
  const q = 1 - m.p;
  return Math.abs(q) < 1e-6 ? Math.log((to + m.c) / (from + m.c)) : ((to + m.c) ** q - (from + m.c) ** q) / q;
}

/** How far from the start aftershocks fall: the length of the fault, and some room. */
export const zoneKm = (mag: number): number => 20 + faultLength(mag);

function levels(m: Model, q: Shock, seen: Seen | null): { a: number[]; w: number[] } {
  const k = Object.values(m.classes).reduce((best, c) => (Math.max(0, q.depth) >= c.least && c.least >= best.least ? c : best), { a: 0, sigma: 0, least: -1, sequences: 0 });
  const a = Z.map((z) => k.a + k.sigma * z);
  if (!seen || seen[2] <= seen[1]) return { a, w: BELL };
  // The aftershocks so far say whether this sequence is a busy one.
  const time = omori(m, seen[1], seen[2]);
  const logs = a.map((x, i) => { const mean = 10 ** (x + q.mag - 5) * time; return Math.log(BELL[i]!) + seen[0] * Math.log(mean) - mean; });
  const top = Math.max(...logs);
  const w = logs.map((l) => Math.exp(l - top));
  const sum = w.reduce((x, y) => x + y, 0);
  return { a, w: w.map((x) => x / sum) };
}

export interface Forecast { chance: number; low: number; high: number; mean: number }
/** The chance of one or more at `least` or above between two times in days, and the range that holds 95 cases in 100. */
export function forecast(m: Model, q: Shock, from: number, to: number, least: number, seen: Seen | null = null): Forecast {
  const { a, w } = levels(m, q, seen);
  const time = omori(m, from, to);
  const means = a.map((x) => 10 ** (x + q.mag - least) * time);
  let [none, mean] = [0, 0];
  means.forEach((u, i) => { none += w[i]! * Math.exp(-u); mean += w[i]! * u; });
  // Count upward until the range is covered. Large counts are read off the means themselves.
  const cut = (share: number) => {
    let sum = 0;
    if (mean > 200) { for (let i = 0; i < means.length; i++) { sum += w[i]!; if (sum >= share) return Math.round(means[i]!); } return Math.round(means.at(-1)!); }
    const terms = means.map((u) => Math.exp(-u));
    for (let n = 0; n < 5000; n++) {
      for (let i = 0; i < terms.length; i++) sum += w[i]! * terms[i]!;
      if (sum >= share) return n;
      for (let i = 0; i < terms.length; i++) terms[i]! *= means[i]! / (n + 1);
    }
    return 5000;
  };
  return { chance: 1 - none, low: cut(0.025), high: cut(0.975), mean };
}

/** Random numbers that repeat for the same seed (mulberry32). */
export function dice(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Aftershock extends Point { day: number; mag: number; depth: number }

/** A spot in the aftershock zone: along the fault if its direction is known, else around the start. */
function spot(q: Shock, roll: () => number): Point {
  const reach = faultLength(q.mag) / 2;
  const bell = () => Math.sqrt(-2 * Math.log(1 - roll())) * Math.cos(2 * Math.PI * roll());
  if (q.strike !== undefined) {
    const along = (2 * roll() - 1) * reach * 1.1;
    const [lon, lat] = destination(q, Math.abs(along), ((q.strike + (along < 0 ? 180 : 0)) * Math.PI) / 180);
    const across = bell() * Math.max(4, reach * 0.12);
    const [x, y] = destination({ lat, lon }, Math.abs(across), ((q.strike + (across < 0 ? 270 : 90)) * Math.PI) / 180);
    return { lat: y, lon: ((x + 540) % 360) - 180 };
  }
  const [lon, lat] = destination(q, Math.abs(bell()) * Math.max(5, reach * 0.6), 2 * Math.PI * roll());
  return { lat, lon: ((lon + 540) % 360) - 180 };
}

/** One possible sequence, drawn from the forecast. A different seed gives a different, equally likely one. */
export function possible(m: Model, q: Shock, from: number, to: number, seed: number, seen: Seen | null = null, most = 1500): Aftershock[] {
  const roll = dice(seed);
  const { a, w } = levels(m, q, seen);
  let [pick, i] = [roll(), 0];
  while (i < w.length - 1 && (pick -= w[i]!) > 0) i++;
  const mean = 10 ** (a[i]! + q.mag - 5) * omori(m, from, to);
  // Waiting times between events in stretched time give the right number at the right moments.
  const out: Aftershock[] = [];
  const all = omori(m, from, to);
  const power = 1 - m.p;
  for (let u = -Math.log(1 - roll()) / mean; u < 1 && out.length < most; u += -Math.log(1 - roll()) / mean) {
    const day = Math.abs(power) < 1e-6 ? (from + m.c) * Math.exp(u * all) - m.c : (u * all * power + (from + m.c) ** power) ** (1 / power) - m.c;
    const mag = Math.min(9.5, 5 - Math.log10(1 - roll()));
    out.push({ ...spot(q, roll), day, mag, depth: Math.max(3, q.depth + (roll() - 0.5) * Math.min(20, q.depth)) });
  }
  return out;
}

/** The chance that aftershocks shake each place at `mmi` or more. Sums the rate over sizes and over spots in the zone. */
export function shakenAgain(m: Model, q: Shock, places: Point[], from: number, to: number, mmi: number, seen: Seen | null = null): number[] {
  const roll = dice(1);
  const spots = Array.from({ length: 120 }, () => spot(q, roll));
  const { a, w } = levels(m, q, seen);
  const time = omori(m, from, to);
  const sizes = Array.from({ length: 20 }, (_, i) => 5.1 + i * 0.2).filter((s) => s <= Math.min(9.2, q.mag + 1));
  // How far each size shakes that hard.
  const far = sizes.map((s) => { let km = 0; while (km < 600 && intensity(s, km + 2, q.depth) >= mmi) km += 2; return intensity(s, 0, q.depth) >= mmi ? km : -1; });
  const share = sizes.map((s) => 10 ** -(s - 0.1 - 5) - 10 ** -(s + 0.1 - 5));
  return places.map((p) => {
    let part = 0;
    for (const s of spots) {
      const km = distanceKm(p, s);
      for (let i = 0; i < sizes.length; i++) if (km <= far[i]!) part += share[i]!;
    }
    part /= spots.length;
    return 1 - a.reduce((none, x, i) => none + w[i]! * Math.exp(-(10 ** (x + q.mag - 5)) * time * part), 0);
  });
}

/** What USGS has listed since an earthquake: magnitude 5 or more, in the zone. */
export async function fetchSince(q: Shock, days: number, signal: AbortSignal): Promise<Aftershock[]> {
  let began = q.time;
  if (!began && q.event) {
    // The list of past earthquakes has only the year; USGS has the second.
    const r = await fetch(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&eventid=${encodeURIComponent(q.event)}`, { signal, referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error(`USGS answered ${r.status}.`);
    began = (await r.json() as { properties: { time: number } }).properties.time;
  }
  if (!began) return [];
  const start = began;
  const p = new URLSearchParams({
    format: "geojson", latitude: q.lat.toFixed(3), longitude: q.lon.toFixed(3), maxradiuskm: String(Math.min(1500, Math.round(zoneKm(q.mag)))), minmagnitude: "4.95",
    starttime: new Date(start + 1000).toISOString(), endtime: new Date(Math.min(Date.now(), start + days * 864e5)).toISOString(), eventtype: "earthquake", orderby: "time-asc", limit: "5000",
  });
  const r = await fetch(`https://earthquake.usgs.gov/fdsnws/event/1/query?${p}`, { signal, referrerPolicy: "no-referrer" });
  if (!r.ok) throw new Error(`USGS answered ${r.status}.`);
  const body = await r.json() as { features: { id: string; properties: { mag: number; time: number }; geometry: { coordinates: [number, number, number | null] } }[] };
  return body.features.filter((f) => f.id !== q.event)
    .map((f) => ({ day: (f.properties.time - start) / 864e5, mag: f.properties.mag, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], depth: f.geometry.coordinates[2] ?? 10 }));
}
