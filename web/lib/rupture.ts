import type { Shock } from "./play";
import { intensity } from "./shaking";
import { destination } from "./traveltime";
import type { Point } from "./world";

/*
 * Large earthquakes break a long stretch of fault, not a point. Sizes are the
 * averages of Wells and Coppersmith (1994). Shaking is Allen, Wald and Worden
 * (2012) again, in their version for distance to the fault.
 */

/** Below this the broken stretch is too short to matter on this map. */
export const LINE_FROM = 6.5;
export const faultLength = (mag: number): number => 10 ** (-2.44 + 0.59 * mag);
const faultWidth = (mag: number): number => 10 ** (-1.01 + 0.32 * mag);

export function faultIntensity(mag: number, km: number): number {
  const near = 1 + 0.813 * Math.exp(mag - 5);
  return Math.min(10, Math.max(1, 3.95 + 0.913 * mag - 1.107 * Math.log(Math.hypot(km, near))));
}

const DEG = Math.PI / 180;
/** Shaking from size, depth and, if it has a direction, the line of the fault. */
export function estimate(q: Shock): (at: Point, km: number) => number {
  if (q.strike === undefined || q.mag < LINE_FROM) return (_, km) => intensity(q.mag, km, q.depth);
  const half = faultLength(q.mag) / 2;
  const top = Math.max(0, q.depth - faultWidth(q.mag) / 2);
  const [sin, cos] = [Math.sin(q.strike * DEG), Math.cos(q.strike * DEG)];
  return (at, km) => {
    // Flat ground is close enough where it matters; far away, only the distance counts.
    const lon = ((at.lon - q.lon + 540) % 360) - 180;
    const east = lon * 111.2 * Math.cos(((at.lat + q.lat) / 2) * DEG);
    const north = (at.lat - q.lat) * 111.2;
    const along = Math.max(0, Math.abs(east * sin + north * cos) - half);
    const across = east * cos - north * sin;
    const flat = km > 2000 ? km - half : Math.hypot(along, across);
    return faultIntensity(q.mag, Math.hypot(flat, top));
  };
}

/** The ends of the broken stretch, with some points between so that it bends with the globe. */
export function faultLine(q: Shock): [number, number][] {
  if (q.strike === undefined || q.mag < LINE_FROM) return [];
  const half = faultLength(q.mag) / 2;
  const out = [-1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1].map((f) => destination(q, Math.abs(f) * half, (q.strike! + (f < 0 ? 180 : 0)) * DEG));
  return out;
}

/** The way the nearest plate edge runs, as a first guess for a fault there. Null if none is within `most` km. */
export function nearestEdge(at: Point, lines: [number, number][][], most = 400): number | null {
  let [best, strike] = [most, null as number | null];
  const cos = Math.cos(at.lat * DEG);
  for (const line of lines) for (let i = 1; i < line.length; i++) {
    const [ax, ay, bx, by] = [line[i - 1]!, line[i]!].flatMap(([lon, lat]) => [(((lon - at.lon + 540) % 360) - 180) * cos * 111.2, (lat - at.lat) * 111.2]) as [number, number, number, number];
    const [dx, dy] = [bx - ax, by - ay];
    const f = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    const km = Math.hypot(ax + f * dx, ay + f * dy);
    if (km < best) [best, strike] = [km, Math.round(((Math.atan2(dx, dy) / DEG) + 360) % 180)];
  }
  return strike;
}
