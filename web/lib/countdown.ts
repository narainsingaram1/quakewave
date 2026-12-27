import type { QuakeRecord } from "./session";
import type { City } from "./types";

export type Outlook = "none" | "counting" | "late" | "shaking" | "passed";

export interface CityStatus {
  city: City;
  km: number;
  /** Sensor time the S-wave is due. */
  s: number;
  /** Whole seconds left while counting. */
  left: number;
  /** Seconds between the alert and the S-wave. Under one second counts as none. */
  warning: number;
  outlook: Outlook;
}

const SHAKING_MS = 15_000;

/** What each city can expect, nearest first. */
export function cityStatus(quake: QuakeRecord | null, cities: City[], now: number): CityStatus[] {
  if (!quake || quake.alertedAt === null) return [];
  const alerted = quake.alertedAt;
  return quake.targets
    .flatMap((t) => {
      const city = cities.find((c) => c.id === t.id);
      if (!city) return [];
      const warning = (t.s - alerted) / 1000;
      const outlook: Outlook =
        warning < 1 ? "late" : now < t.s ? "counting" : now < t.s + SHAKING_MS ? "shaking" : "passed";
      return [{ city, km: t.km, s: t.s, left: Math.max(0, Math.ceil((t.s - now) / 1000)), warning, outlook }];
    })
    .sort((a, b) => a.s - b.s);
}

/** One sentence for screen readers and the page's live region. */
export function announce(quake: QuakeRecord | null, rows: CityStatus[]): string {
  if (!quake || quake.alertedAt === null) return "";
  if (quake.state === "ended") return `Earthquake over. Final estimate magnitude ${quake.mag.toFixed(1)}.`;
  const next = rows.find((r) => r.outlook === "counting");
  const lead = `Simulated alert. Estimated magnitude ${quake.mag.toFixed(1)}.`;
  return next ? `${lead} Shaking expected next in ${next.city.name}.` : lead;
}
