import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alertTime, mostFelt, reach, reachBelow, townsFor, type Shock } from "../lib/play";
import { Playhead } from "../lib/playhead";
import { readFeed } from "../lib/recent";
import { intensity, shakingReach } from "../lib/shaking";
import { distanceKm } from "../lib/traveltime";
import type { Site } from "../lib/types";
import { disc, hexagons } from "../lib/waves";
import { badgeFrom } from "../lib/pins";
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
  it("opens on an earthquake that reached people, not a larger one at sea", () => {
    const sea = { ...tohoku, id: "sea", lat: -3.8, lon: 148.9, mag: 5.8, depth: 10 };
    const city = { ...tohoku, id: "city", lat: 40.8, lon: 29.2, mag: 5.2, depth: 10 };
    expect(mostFelt([sea, city], towns)!.id).toBe("city");
    expect(mostFelt([sea], towns)).toBeNull();
  });
  it("gives no alert where nobody shares data", () => {
    expect(alertTime({ ...tohoku, lat: 14.6, lon: 121 }, stations, times)).toBeNull();
    expect(alertTime({ ...tohoku, lat: -41.3, lon: 174.8 }, stations, times)).toBeLessThan(15);
  });
  it("sends the wave underground first, then out along the surface", () => {
    const up = times.p(0, 232);
    expect(reachBelow(times, "p", up / 2, 232)).toBeCloseTo(116, 0);
    expect(reachBelow(times, "p", up + 0.01, 232)).toBeGreaterThanOrEqual(232);
    expect(reachBelow(times, "s", 90, 232)).toBeCloseTo(Math.hypot(232, reach(times, "s", 90, 232)), 6);
  });
  it("finds where each shaking level ends, and shrinks it with depth", () => {
    const far = shakingReach(4.5, 7, 10);
    expect(intensity(7, far, 10)).toBeCloseTo(4.5, 1);
    expect(shakingReach(4.5, 7, 232)).toBeLessThan(far);
    expect(shakingReach(9.5, 4, 10)).toBe(0);
  });
  it("gives the graphics card the same distances and shaking as the panels", () => {
    const d = disc(tohoku, 3000);
    for (let i = 0; i < d.length; i += 5 * 501) {
      const [x, y, km, mmi] = [d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!];
      const at = { lon: (x - 0.5) * 360, lat: (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI };
      expect(Math.abs(distanceKm(tohoku, at) - km)).toBeLessThan(1);
      expect(mmi).toBeCloseTo(intensity(9.1, km, 29), 4);
    }
  });
});

describe("the playhead", () => {
  it("keeps its place through pauses, speed changes and the end", () => {
    let ms = 0;
    const h = new Playhead(420, () => ms);
    h.set({ playing: true });
    ms = 2000;
    expect(h.now()).toBe(20);
    h.set({ speed: 1 });
    ms = 5000;
    expect(h.now()).toBe(23);
    h.toggle();
    ms = 9000;
    expect(h.now()).toBe(23);
    h.set({ t: 419, playing: true, speed: 30 });
    ms = 20000;
    expect(h.now()).toBe(420);
    h.toggle();
    expect(h.playing).toBe(true);
    expect(h.now()).toBe(0);
    h.set({ playing: false });
  });
  it("skips frames in which nothing would move", () => {
    const h = new Playhead(420);
    h.speed = 1;
    expect(h.pause(1.5)).toBeGreaterThan(50);
    expect(h.pause(5)).toBe(100);
    h.speed = 30;
    expect(h.pause(5)).toBeLessThan(17);
  });
});

describe("the population layer", () => {
  it("draws a hexagon for each cell with enough people, brighter where more live", () => {
    const f = (list: number[]) => Float32Array.from(list);
    const out = hexagons({ lat: f([0, 60, 0]), lon: f([0, 90, 10]), people: f([49, 60, 2e6]) });
    expect(out.length).toBe(8); // the first has too few people
    expect(out[0]).toBeCloseTo(0.75, 5);
    expect(out[3]).toBe(0);
    expect(out[7]).toBe(4);
    expect(out[2]! / out[6]!).toBeCloseTo(2, 3); // the map stretches twofold at 60 degrees north
  });
});

describe("badges on the map", () => {
  it("lets few places of a common kind compete from afar, all of a rare one, and everything from close up", () => {
    const at = (n: number, zoom: number) => Array.from({ length: n }, (_, id) => badgeFrom(id, n, 700)).filter((z) => z <= zoom).length;
    const whole = Math.floor(Math.log2((40075 * 800) / (512 * 1400)));
    expect(at(100, whole)).toBe(100);
    expect(at(8000, whole)).toBeGreaterThan(200);
    expect(at(8000, whole)).toBeLessThan(300);
    expect(at(8000, 11)).toBe(8000);
  });
});
