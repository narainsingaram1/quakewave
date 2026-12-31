import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dice, forecast, HOUR, possible, shakenAgain, zoneKm, type AftershockFile } from "../lib/aftershocks";
import type { Shock } from "../lib/play";
import { estimate, faultLength, faultLine, nearestEdge } from "../lib/rupture";
import { intensity } from "../lib/shaking";
import { destination, distanceKm } from "../lib/traveltime";

const file = JSON.parse(readFileSync("public/data/aftershocks.json", "utf8")) as AftershockFile;
const { model } = file;
const shock = (o: Partial<Shock> = {}): Shock => ({ id: "x", lat: 37.8, lon: -122.2, mag: 7, depth: 10, place: "", year: 0, ...o });

describe("aftershock forecast", () => {
  it("gives the same answers as the benchmark that was tested", () => {
    for (const c of file.checks) expect(forecast(model, shock(c), c.start, c.end, c.least, c.seen).chance).toBeCloseTo(c.chance, 6);
  });
  it("was right about how often aftershocks came, on years it never saw", () => {
    for (const [name, s] of Object.entries(file.test.scores)) {
      expect(s.inside, name).toBeGreaterThan(0.93);
      if (s.happened > 100) expect(Math.abs(s.expected / s.happened - 1), name).toBeLessThan(0.25);
      if (name.endsWith("-5")) expect(s.skill, name).toBeGreaterThan(0.15);
    }
  });
  it("expects fewer as time passes, and learns from a quiet or busy start", () => {
    const at = (d: number, seen: [number, number, number] | null = null) => forecast(model, shock(), d, d + 7, 5, seen).chance;
    expect(at(HOUR)).toBeGreaterThan(at(1));
    expect(at(1)).toBeGreaterThan(at(10));
    expect(at(1, [0, HOUR, 1])).toBeLessThan(at(1));
    expect(at(1, [15, HOUR, 1])).toBeGreaterThan(at(1));
  });
  it("draws sequences that match its own forecast", () => {
    const f = forecast(model, shock(), HOUR, 30, 5);
    const runs = Array.from({ length: 3000 }, (_, i) => possible(model, shock(), HOUR, 30, i + 1));
    expect(Math.abs(runs.filter((r) => r.length).length / 3000 - f.chance)).toBeLessThan(0.03);
    const inside = runs.filter((r) => r.length >= f.low && r.length <= f.high).length / 3000;
    expect(inside).toBeGreaterThan(0.93);
    const six = forecast(model, shock(), HOUR, 30, 6).chance;
    expect(Math.abs(runs.filter((r) => r.some((x) => x.mag >= 6)).length / 3000 - six)).toBeLessThan(0.03);
    const day = forecast(model, shock(), HOUR, 1, 5).chance;
    expect(Math.abs(runs.filter((r) => r.some((x) => x.day < 1)).length / 3000 - day)).toBeLessThan(0.03);
    for (const x of runs.flat().slice(0, 500)) expect(distanceKm(shock(), x)).toBeLessThan(zoneKm(7) * 2.5);
    expect(possible(model, shock(), HOUR, 30, 7)).toEqual(possible(model, shock(), HOUR, 30, 7));
  });
  it("puts more risk near the fault than far away", () => {
    const [near, mid, far] = shakenAgain(model, shock({ strike: 145 }), [{ lat: 37.8, lon: -122.2 }, { lat: 38.6, lon: -121.5 }, { lat: 34, lon: -118.2 }], HOUR, 7, 5.5) as [number, number, number];
    expect(near).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThanOrEqual(far);
    expect(far).toBeLessThan(0.01);
    expect(near).toBeLessThanOrEqual(forecast(model, shock(), HOUR, 7, 5).chance);
  });
  it("rolls even dice", () => {
    const roll = dice(3);
    const all = Array.from({ length: 20000 }, roll);
    expect(all.reduce((a, b) => a + b, 0) / all.length).toBeCloseTo(0.5, 1);
  });
});

describe("fault rupture", () => {
  const q = shock({ mag: 7.8, strike: 320 });
  const at = (km: number, bearing: number) => { const [lon, lat] = destination(q, km, (bearing * Math.PI) / 180); return estimate(q)({ lat, lon }, km); };
  it("shakes harder along the fault than the same distance across it", () => {
    expect(at(70, 320)).toBeGreaterThan(at(70, 50) + 1);
    expect(at(70, 140)).toBeCloseTo(at(70, 320), 1);
    expect(at(0, 0)).toBeGreaterThan(8);
  });
  it("falls back to a point without a direction, or when small", () => {
    expect(estimate(shock())({ lat: 38.5, lon: -122.2 }, 78)).toBe(intensity(7, 78, 10));
    expect(estimate(shock({ mag: 6, strike: 10 }))({ lat: 38.5, lon: -122.2 }, 78)).toBe(intensity(6, 78, 10));
  });
  it("draws the fault as long as it says", () => {
    const line = faultLine(q);
    const [a, b] = [line[0]!, line.at(-1)!];
    expect(distanceKm({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] })).toBeCloseTo(faultLength(7.8), -0.5);
  });
  it("reads a direction from the nearest plate edge", () => {
    const plates = (JSON.parse(readFileSync("public/data/world/plates.json", "utf8")) as { features: { geometry: { type: string; coordinates: [number, number][] | [number, number][][] } }[] }).features
      .flatMap((f) => (f.geometry.type === "LineString" ? [f.geometry.coordinates as [number, number][]] : f.geometry.coordinates as [number, number][][]));
    const s = nearestEdge({ lat: 37.8, lon: -122.2 }, plates)!; // the San Andreas runs northwest
    expect(s).toBeGreaterThan(130);
    expect(s).toBeLessThan(165);
    expect(nearestEdge({ lat: 55, lon: 60 }, plates)).toBeNull();
  });
});
