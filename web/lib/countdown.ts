import type { Place } from "./place";
import type { QuakeRecord } from "./session";
import { intensity, shakingWord } from "./shaking";
import { distanceKm, type TravelTimes } from "./traveltime";
import type { City } from "./types";

export type Outlook = "none" | "counting" | "late" | "shaking" | "passed";

export interface Status {
  id: string;
  name: string;
  km: number;
  /** Sensor time the S-wave is due. */
  s: number;
  /** Whole seconds left while counting. */
  left: number;
  /** Seconds between the alert and the S-wave. Under one second counts as none. */
  warning: number;
  outlook: Outlook;
  /** Expected shaking, on the Mercalli scale. */
  mmi: number;
}

const SHAKING_MS = 15_000;

/** What each city can expect, nearest first. */
export function cityStatus(quake: QuakeRecord | null, cities: City[], now: number): Status[] {
  if (!quake || quake.alertedAt === null) return [];
  return quake.targets
    .flatMap((t) => {
      const city = cities.find((c) => c.id === t.id);
      if (!city) return [];
      return [status(quake, quake.alertedAt!, city.id, city.name, t.km, t.s, now)];
    })
    .sort((a, b) => a.s - b.s);
}

/** The same for the visitor's own place, which the server never hears about. */
export function placeStatus(quake: QuakeRecord | null, place: Place | null, times: TravelTimes, now: number): Status | null {
  if (!quake || quake.alertedAt === null || !place) return null;
  const km = distanceKm(quake, place);
  return status(quake, quake.alertedAt, "place", place.name, km, quake.origin + times.s(km, quake.depth) * 1000, now);
}

function status(quake: QuakeRecord, alerted: number, id: string, name: string, km: number, s: number, now: number): Status {
  const warning = (s - alerted) / 1000;
  const outlook: Outlook = warning < 1 ? "late" : now < s ? "counting" : now < s + SHAKING_MS ? "shaking" : "passed";
  return { id, name, km, s, left: Math.max(0, Math.ceil((s - now) / 1000)), warning, outlook, mmi: intensity(quake.mag, km, quake.depth) };
}

/** One sentence for screen readers and the page's live region. */
export function announce(quake: QuakeRecord | null, rows: Status[], mine: Status | null = null): string {
  if (!quake || quake.alertedAt === null) return "";
  if (quake.state === "ended") return `Earthquake over. Final estimate magnitude ${quake.mag.toFixed(1)}.`;
  const next = rows.find((r) => r.outlook === "counting");
  const lead = `Simulated alert. Estimated magnitude ${quake.mag.toFixed(1)}.`;
  if (mine) return `${lead} ${shakingWord(mine.mmi)} shaking expected at your place${mine.outlook === "late" ? ", with no warning possible" : ""}.`;
  return next ? `${lead} Shaking expected next in ${next.name}.` : lead;
}
