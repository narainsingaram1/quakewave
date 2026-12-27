import { distanceKm } from "./traveltime";

const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

/** "18 km northeast of Ridgecrest" */
export function whereabouts(at: { lat: number; lon: number }, cities: { name: string; lat: number; lon: number }[]): string {
  let best: { name: string; lat: number; lon: number } | null = null;
  let km = Infinity;
  for (const c of cities) {
    const d = distanceKm(at, c);
    if (d < km) [best, km] = [c, d];
  }
  if (!best) return "";
  if (km < 3) return `In ${best.name}`;
  const x = (at.lon - best.lon) * Math.cos((at.lat * Math.PI) / 180);
  const y = at.lat - best.lat;
  const i = Math.round((((Math.atan2(x, y) * 180) / Math.PI + 360) % 360) / 45) % 8;
  return `${Math.round(km)} km ${COMPASS[i]} of ${best.name}`;
}

const TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", second: "2-digit",
});
const DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", year: "numeric", month: "long", day: "numeric",
});

export const clock = (ms: number): string => TIME.format(ms);
export const date = (ms: number): string => DATE.format(ms);

/** "5 min ago" */
export function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min ago`;
  return min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

/** "+12.4 s" relative to a moment. */
export function offset(ms: number): string {
  const s = ms / 1000;
  return `${s < 0 ? "\u2212" : "+"}${Math.abs(s).toFixed(0)} s`;
}
