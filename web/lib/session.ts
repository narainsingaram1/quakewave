import type { Catalog, Health, Pick, Quake, Run, Site, System, Update, Wave } from "./types";

/** Samples of one station, 25 per second, on a fixed grid from t0. */
export interface Trace {
  t0: number;
  hz: number;
  v: Float32Array;
  length: number;
  /** Typical size of the quiet signal, measured once near the start. */
  noise?: number;
}

export type QuakeRecord = Quake;

export interface ServerNote { at: number; text: string; bad: boolean }

const TRACE_SECONDS = 420;
const EMPTY_SYSTEM: System = { scorers: [], database: true, packets: 0, picks: 0, latencyMs: 0 };

/**
 * Everything the dashboard knows about one run. Live and recorded data go
 * through the same `apply`, so both views behave the same.
 */
export class Session {
  run: Run | null = null;
  quakes = new Map<string, QuakeRecord>();
  picks = new Map<string, { P?: Pick; S?: Pick }>();
  health = new Map<string, Health>();
  system: System = EMPTY_SYSTEM;
  traces = new Map<string, Trace>();
  stations: Site[] = [];
  catalog: Catalog | null = null;
  /** What happened to the servers during this run, oldest first. */
  notes: ServerNote[] = [];
  version = 0;
  private listeners = new Set<() => void>();
  private pending = false;

  /** Current sensor time. The source replaces this with its own clock. */
  now: () => number = () => 0;

  subscribe = (f: () => void): (() => void) => {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  };
  getVersion = (): number => this.version;

  /** Tell React, at most once per frame. */
  touch(): void {
    if (this.pending) return;
    this.pending = true;
    const run = () => {
      this.pending = false;
      this.version++;
      this.listeners.forEach((f) => f());
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  }

  /** Forget the run but keep the station list. */
  clear(keepTraces = false): void {
    this.run = null;
    this.quakes.clear();
    this.picks.clear();
    this.health.clear();
    this.system = EMPTY_SYSTEM;
    this.notes = [];
    if (!keepTraces) this.traces.clear();
    this.touch();
  }

  apply(u: Update): void {
    switch (u.kind) {
      case "run":
        if (this.run && this.run.id !== u.data.id) this.clear();
        this.run = u.data;
        break;
      case "event": {
        const old = this.quakes.get(u.data.id);
        if (old && old.revision >= u.data.revision) return; // a repeat
        this.quakes.set(u.data.id, u.data);
        break;
      }
      case "pick": {
        const p = this.picks.get(u.data.station) ?? {};
        this.picks.set(u.data.station, { ...p, [u.data.phase]: u.data });
        break;
      }
      case "health":
        this.health.set(u.data.station, u.data);
        break;
      case "system":
        this.compare(this.system, u.data);
        this.system = u.data;
        break;
    }
    this.touch();
  }

  /** Turn changes in the server list into plain notes. */
  private compare(a: System, b: System): void {
    if (a === EMPTY_SYSTEM) return;
    const at = this.now();
    const note = (text: string, bad: boolean) => this.notes.push({ at, text, bad });
    for (const s of b.scorers) {
      const old = a.scorers.find((x) => x.name === s.name);
      if (!old && s.ready) note(`${s.name} joined`, false);
      else if (old && old.ready !== s.ready) note(s.ready ? `${s.name} is back` : `${s.name} went down`, !s.ready);
    }
    for (const s of a.scorers) if (s.ready && !b.scorers.some((x) => x.name === s.name)) note(`${s.name} went down`, true);
    if (a.database !== b.database) note(b.database ? "Database is back" : "Database went down", !b.database);
  }

  wave(w: Wave): void {
    let t = this.traces.get(w.station);
    if (!t || w.t < t.t0) {
      t = { t0: w.t, hz: 25, v: new Float32Array(TRACE_SECONDS * 25), length: 0 };
      this.traces.set(w.station, t);
    }
    let at = Math.round(((w.t - t.t0) / 1000) * t.hz);
    if (at + w.v.length > t.v.length) {
      // Slide the buffer: the live view runs for ever.
      const shift = Math.min(t.v.length, Math.max(t.v.length >> 1, at + w.v.length - t.v.length));
      t.v.copyWithin(0, shift);
      t.v.fill(0, t.v.length - shift);
      t.t0 += (shift / t.hz) * 1000;
      at -= shift;
      if (at < 0 || at + w.v.length > t.v.length) return;
    }
    t.v.set(w.v, at);
    t.length = Math.max(t.length, at + w.v.length);
  }

  /** What a station has detected. On the endless live feed, old news expires. */
  picksAt(station: string): { P?: Pick; S?: Pick } | undefined {
    const p = this.picks.get(station);
    if (!p || this.run?.kind !== "live") return p;
    const newest = Math.max(p.P?.t ?? 0, p.S?.t ?? 0);
    return this.now() - newest < 60_000 ? p : undefined;
  }

  /** The earthquake to show: the largest one still under way, else the newest. */
  main(): QuakeRecord | null {
    let best: QuakeRecord | null = null;
    for (const q of this.quakes.values()) {
      // Cancelled, or over without ever becoming an alert: nothing to show.
      if (q.state === "cancelled" || (q.state === "ended" && q.alertedAt === null)) continue;
      if (!best || rank(q) > rank(best) || (rank(q) === rank(best) && q.mag > best.mag)) best = q;
    }
    return best;
  }
}

/** Usual background level of a trace, so noise can be drawn small. */
export function noiseLevel(t: Trace): number {
  if (t.noise === undefined) {
    const n = Math.min(t.length, t.hz * 8);
    if (n < t.hz * 3) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += t.v[i]! ** 2;
    t.noise = Math.sqrt(sum / n);
  }
  return t.noise;
}

function rank(q: QuakeRecord): number {
  if (q.alertedAt === null) return 0;
  return q.state === "ended" ? 1 : 2;
}
