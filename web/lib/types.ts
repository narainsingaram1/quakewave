// Times are milliseconds on the sensor clock unless a name says otherwise.

export interface Site { id: string; lat: number; lon: number }
export interface City extends Site { name: string; population: number }

export interface Catalog { time: number; lat: number; lon: number; depthKm: number; magnitude: number }

export interface Run {
  id: string;
  kind: "replay" | "live";
  status: "running" | "paused" | "ended";
  replayId?: string;
  wall: number;
  sensor: number;
  speed: number;
  end?: number;
  dropped: string[];
  addedDelay: number;
  faults: string[];
}

export type AlertState = "candidate" | "issued" | "updated" | "cancelled" | "ended";

export interface Quake {
  id: string;
  revision: number;
  state: AlertState;
  origin: number;
  lat: number;
  lon: number;
  depth: number;
  errorKm: number;
  mag: number;
  magError: number;
  used: number;
  silent: number;
  coverageReduced: boolean;
  decided: number;
  received: number;
  model: string;
  targets: { id: string; s: number; km: number }[];
  arrivals: { station: string; t: number; km: number; mag?: number }[];
  /** Sensor time at which the gateway first had an issued alert, if any. */
  alertedAt: number | null;
  /** Every revision so far, for the history line. */
  history: { at: number; mag: number; revision: number }[];
}

export interface Pick { station: string; phase: "P" | "S"; t: number; conf: number }
export interface Health { station: string; ok: boolean; reason?: string; delay: number }
export interface Wave { station: string; t: number; v: number[] }
export interface Scorer { name: string; ready: boolean }

export interface System {
  scorers: Scorer[];
  database: boolean;
  packets: number;
  picks: number;
  latencyMs: number;
}

export type Update =
  | { kind: "run"; data: Run }
  | { kind: "event"; data: Quake }
  | { kind: "pick"; data: Pick }
  | { kind: "health"; data: Health }
  | { kind: "system"; data: System };

export interface Snapshot {
  type: "snapshot";
  epoch: string;
  seq: number;
  now: number;
  run: Run | null;
  events: Quake[];
  picks: Pick[];
  health: Health[];
  system: System;
}

export interface Recording {
  id: string;
  title: string;
  note: string;
  replayId: string;
  place: string;
  catalog: Catalog;
  start: number;
  end: number;
  recordedAt: string;
  stations: Site[];
  updates: (Update & { at: number })[];
  waves: Record<string, { t0: number; hz: number; v: number[] }>;
}

export interface RecordingEntry { id: string; title: string; note: string; magnitude: number; time: number; file: string }

export interface ReplayEntry { id: string; title: string; place: string; startTime: number; endTime: number; catalog: Catalog; stations: Site[] }
