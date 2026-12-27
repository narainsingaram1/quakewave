import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cityStatus, placeStatus } from "../lib/countdown";
import { whereabouts } from "../lib/format";
import { Session } from "../lib/session";
import { distanceKm, TravelTimes } from "../lib/traveltime";
import type { City, Quake, Recording } from "../lib/types";

const cities: City[] = JSON.parse(readFileSync("public/data/targets.json", "utf8")).targets;
const times = new TravelTimes(JSON.parse(readFileSync("public/data/traveltimes.json", "utf8")));

const quake = (revision: number, extra: Partial<Quake> = {}): Quake => ({
  id: "e", revision, state: "issued", origin: 0, lat: 35.77, lon: -117.6, depth: 8, errorKm: 3, mag: 6, magError: 0.3, used: 5, silent: 0,
  coverageReduced: false, decided: 5000, received: 5200, model: "m", arrivals: [], alertedAt: 5200, history: [],
  targets: [{ id: "ridgecrest", s: 4000, km: 17 }, { id: "los-angeles", s: 57_000, km: 199 }], ...extra,
});

describe("countdown", () => {
  const session = new Session();
  session.apply({ kind: "event", data: quake(1) });
  const at = (now: number) => cityStatus(session.main(), cities, now).map((r) => [r.id, r.outlook, r.left]);

  it("says no warning is possible when the S-wave beat the alert", () => {
    expect(at(6000)[0]).toEqual(["ridgecrest", "late", 0]);
  });
  it("counts down, shakes, then passes", () => {
    expect(at(6000)[1]).toEqual(["los-angeles", "counting", 51]);
    expect(at(57_000)[1]![1]).toBe("shaking");
    expect(at(80_000)[1]![1]).toBe("passed");
  });
  it("gives a visitor's own place the same countdown the server gives a city", () => {
    const run = JSON.parse(readFileSync("public/data/recordings/ridgecrest.json", "utf8")) as Recording;
    const events = run.updates.flatMap((u) => (u.kind === "event" && u.data.alertedAt !== null ? [u.data] : []));
    expect(events.length).toBeGreaterThan(3);
    for (const q of events) {
      const rows = cityStatus(q, cities, q.decided);
      for (const c of cities) {
        const mine = placeStatus(q, { name: c.name, lat: c.lat, lon: c.lon }, times, q.decided)!;
        const row = rows.find((r) => r.id === c.id)!;
        expect(Math.abs(mine.s - row.s)).toBeLessThan(500);
        expect(mine.mmi).toBeCloseTo(row.mmi, 1);
      }
    }
  });
  it("shows nothing for a candidate", () => {
    const s = new Session();
    s.apply({ kind: "event", data: quake(1, { state: "candidate", alertedAt: null }) });
    expect(cityStatus(s.main(), cities, 6000)).toEqual([]);
  });
});

describe("session", () => {
  it("ignores repeated and older revisions", () => {
    const s = new Session();
    s.apply({ kind: "event", data: quake(1) });
    s.apply({ kind: "event", data: quake(2, { state: "updated", mag: 6.5, received: 9000 }) });
    s.apply({ kind: "event", data: quake(2, { mag: 1 }) });
    s.apply({ kind: "event", data: quake(1, { mag: 1 }) });
    expect(s.main()).toMatchObject({ revision: 2, mag: 6.5, alertedAt: 5200 });
  });
  it("forgets old picks on the live feed but not in a replay", () => {
    for (const [kind, kept] of [["live", false], ["replay", true]] as const) {
      const s = new Session();
      s.apply({ kind: "run", data: { id: "r", kind, status: "running", wall: 0, sensor: 0, speed: 1, dropped: [], addedDelay: 0, faults: [] } });
      s.apply({ kind: "pick", data: { station: "a", phase: "P", t: 1000, conf: 1 } });
      s.now = () => 30_000;
      expect(s.picksAt("a")).toBeDefined();
      s.now = () => 90_000;
      expect(s.picksAt("a") !== undefined).toBe(kept);
    }
  });
  it("starts clean when a new run begins", () => {
    const s = new Session();
    const run = (id: string) => ({ id, kind: "replay" as const, status: "running" as const, wall: 0, sensor: 0, speed: 1, dropped: [], addedDelay: 0, faults: [] });
    s.apply({ kind: "run", data: run("a") });
    s.apply({ kind: "event", data: quake(1) });
    s.apply({ kind: "run", data: run("b") });
    expect(s.main()).toBeNull();
  });
  it("notes servers going down and coming back", () => {
    const s = new Session();
    const sys = (ready: boolean) => ({ scorers: [{ name: "scorer-1", ready }], database: true, packets: 0, picks: 0, latencyMs: 0 });
    for (const up of [true, false, true]) s.apply({ kind: "system", data: sys(up) });
    expect(s.notes.map((n) => n.text)).toEqual(["scorer-1 went down", "scorer-1 is back"]);
  });
  it("keeps a sliding window of waveform for hours of live data", () => {
    const s = new Session();
    for (let t = 0; t < 2000; t++) s.wave({ station: "a", t: t * 1000, v: Array(25).fill(t) });
    const tr = s.traces.get("a")!;
    const last = (1999.5 * 1000 - tr.t0) / 1000;
    expect(tr.v[Math.floor(last * 25)]).toBe(1999);
  });
});

describe("travel times", () => {
  it("wavefront radius is the inverse of travel time", () => {
    for (const km of [20, 80, 200, 400]) {
      expect(times.radius(times.p(km, 8), 8, "P")).toBeCloseTo(km, 1);
      expect(times.radius(times.s(km, 8), 8, "S")).toBeCloseTo(km, 1);
    }
    expect(times.radius(0.5, 8, "P")).toBe(0);
  });
  it("describes places", () => {
    expect(whereabouts({ lat: 35.77, lon: -117.6 }, cities)).toBe("18 km north of Ridgecrest");
    expect(distanceKm({ lat: 34, lon: -118 }, { lat: 35, lon: -118 })).toBeCloseTo(111.2, 0);
  });
});
