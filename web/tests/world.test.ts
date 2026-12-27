import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alertTime, circle, reach, townsFor, type Shock } from "../lib/play";
import { readFeed } from "../lib/recent";
import { intensity } from "../lib/shaking";
import { distanceKm } from "../lib/traveltime";
import type { Site } from "../lib/types";
import { ALERT_OVERHEAD, felt, readQuakes, readTowns, search, Stations, warningAt, WorldTimes } from "../lib/world";

const load = (f: string) => JSON.parse(readFileSync(`public/data/${f}`, "utf8"));
const times = new WorldTimes(load("world/times.json"));
const stations = new Stations(load("world/stations.json").at);
const quakes = readQuakes(load("world/quakes.json"));
const towns = readTowns(load("world/cities.json"));
const town = (n: string, c: string) => towns.find((t) => t.name === n && t.country === c)!;

describe("worldwide estimates", () => {
  it("still match the alert times measured in California", () => {
    const errors = load("benchmark.json").detectors.model.earthquakes
      .filter((e: { alertAfter?: number }) => e.alertAfter != null)
      .map((e: { alertAfter: number; lat: number; lon: number; depth: number }) => Math.abs(times.p(stations.fourth(e), e.depth) + ALERT_OVERHEAD - e.alertAfter))
      .sort((a: number, b: number) => a - b);
    expect(errors[errors.length >> 1]).toBeLessThan(1);
    expect(errors.at(-1)).toBeLessThan(2.5);
  });
  it("predicts shaking within one level at four California stations in five", () => {
    const errors: number[] = load("shaking.json").quakes.flatMap((q: { lat: number; lon: number; depthKm: number; magnitude: number; stations: (Site & { mmi: number })[] }) =>
      q.stations.map((s) => intensity(q.magnitude, distanceKm(q, s), q.depthKm) - s.mmi));
    expect(errors.length).toBeGreaterThan(300);
    expect(errors.filter((e) => Math.abs(e) <= 1).length / errors.length).toBeGreaterThan(0.8);
  });
  it("reads the live feed and skips what is not an earthquake", () => {
    const f = (id: string, type: string, mag: number | null, time: number) => ({ id, properties: { mag, place: null, time, type, url: "" }, geometry: { coordinates: [1, 2, -1] as [number, number, number] } });
    const got = readFeed({ features: [f("a", "earthquake", 5, 1), f("b", "quarry blast", 3, 2), f("c", "earthquake", null, 3), f("d", "earthquake", 4, 4)] });
    expect(got.map((q) => q.id)).toEqual(["d", "a"]);
    expect(got[0]).toMatchObject({ lat: 2, lon: 1, depth: 0 });
  });
  it("finds the same fourth station as a full search", () => {
    for (const p of [{ lat: 34, lon: -118 }, { lat: -41, lon: 174 }, { lat: 14.6, lon: 121 }, { lat: -17, lon: 179.9 }, { lat: 64, lon: -21 }, { lat: 80, lon: 20 }]) {
      const all: number[] = [];
      for (let i = 0; i < stations.at.length; i += 2) all.push(distanceKm(p, { lat: stations.at[i]!, lon: stations.at[i + 1]! }));
      const want = all.sort((a, b) => a - b)[3]!;
      expect(stations.fourth(p, 1000)).toBeCloseTo(want <= 1000 ? want : Infinity, 6);
    }
  });
  it("covers the world's shaky cities", () => {
    for (const [n, c] of [["Tokyo", "Japan"], ["Santiago", "Chile"], ["Istanbul", "Turkey"], ["Wellington", "New Zealand"], ["Kathmandu", "Nepal"], ["Manila", "Philippines"]] as const) {
      const f = felt(town(n, c), quakes, stations, times);
      expect(f.length).toBeGreaterThan(3);
    }
  });
  it("admits where there are too few open stations", () => {
    expect(warningAt({ lat: 14.6, lon: 121, depth: 10 }, { lat: 15.5, lon: 121 }, stations, times)).toBeNull();
  });
  it("finds towns without accents", () => {
    expect(search(towns, "bogota")[0]!.country).toBe("Colombia");
    expect(search(towns, "san jose, costa")[0]!.country).toBe("Costa Rica");
    expect(search(towns, "istan").every((t) => t.name.toLowerCase().includes("istan"))).toBe(true);
  });
});

describe("playing an earthquake", () => {
  const tohoku: Shock = { id: "t", lat: 38.3, lon: 142.37, depth: 29, mag: 9.1, place: "", year: 2011 };
  it("moves the P-wave ahead of the S-wave, matching the travel times", () => {
    for (const t of [30, 90, 300]) {
      const [p, s] = [reach(times, "p", t, 29), reach(times, "s", t, 29)];
      expect(p).toBeGreaterThan(s);
      expect(Math.abs(times.p(p, 29) - t)).toBeLessThan(0.5);
    }
    expect(reach(times, "s", 1, 29)).toBe(0);
  });
  it("lists towns in the order they shake", () => {
    const rows = townsFor(tohoku, towns, times);
    expect(rows.map((r) => r.name)).toEqual(expect.arrayContaining(["Tokyo", "Sendai"]));
    expect(rows.map((r) => r.s)).toEqual(rows.map((r) => r.s).sort((a, b) => a - b));
  });
  it("gives no alert where nobody shares data", () => {
    expect(alertTime({ ...tohoku, lat: 14.6, lon: 121 }, stations, times)).toBeNull();
    expect(alertTime({ ...tohoku, lat: -41.3, lon: 174.8 }, stations, times)).toBeLessThan(15);
  });
  it("draws circles across the date line without a jump", () => {
    const c = circle({ lat: -17, lon: 179 }, 800);
    for (let i = 1; i < c.length; i++) expect(Math.abs(c[i]![0] - c[i - 1]![0])).toBeLessThan(5);
  });
});
