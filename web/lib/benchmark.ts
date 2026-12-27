export interface Range { n: number; median?: number; low?: number; high?: number; min?: number; max?: number }

export interface QuakeRow {
  id: string; group: string; place: string; time: number; magnitude: number; alerted: boolean;
  alertAfter?: number; firstErrorKm?: number; finalErrorKm?: number; firstMagnitude?: number; finalMagnitude?: number;
  medianWarning?: number | null; blindKm?: number;
  cities?: { id: string; km: number; warning: number }[];
}

export interface StationStats {
  stations: number; recall1: number; recall2: number; recall4: number; precision1: number; precision2: number; precision4: number;
  timingMedianAbs?: number; falsePicksPerStationDay?: number;
}

export interface Detector {
  label: string; version: string; threshold: number; stations: StationStats; earthquakes: QuakeRow[];
  breakdown: Record<"magnitude" | "distance", Record<string, StationStats>>;
  summary: {
    earthquakes: number; qualifying: number; alerted: number; missed: number; missedRate: number; falseAlerts: number; extraAlerts: number;
    quietHours: number; quietFalseAlerts: number; falseAlertRate: number;
    alertAfter: Range; blindKm: Range; cityWarning: Range; firstErrorKm: Range; finalErrorKm: Range;
    firstMagnitudeError: Range; finalMagnitudeError: Range; arrivalError: Range;
  };
}

export interface Benchmark {
  id: string; model: string; listHash: string; rules: string[]; qualifyingMagnitude: number; cityKm: number; processingSeconds: number;
  falseRule: { km: number; seconds: number };
  promotion: { rule: string; value: string; passed: boolean }[];
  detectors: { model: Detector; stalta: Detector };
  quick: boolean;
  showcase: QuakeRow[];
  phasenet?: { note: string; rows: { detector: string; after: string; recall: number; precision: number; n: number }[] };
  clips?: { note: string; rows: { name: string; n: number; recall2: number }[] };
  faults?: { note: string; rows: { name: string; firstAlert: string; change: string; lost: number; duplicates: number; passed: boolean; detail: string }[] };
  system?: { note: string; rows: { measure: string; target: string; value: string; met: boolean }[] };
}

export const percent = (x: number, digits = 0): string => `${(x * 100).toFixed(digits)}%`;
/** "South El Monte, CA" from the catalog's long description. */
export const town = (place: string): string => place.split(" from ").at(-1) ?? place;
export const day = (t: number): string => new Date(t * 1000).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });
