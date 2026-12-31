import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assess, countPeople, csv, fromLink, NEEDS, reachOf, readCells, readLines, readPlaces, readSites, shakingFor, tally, tilesNear, toLink, type Asset } from "../lib/impact";
import { alertTime, type Shock } from "../lib/play";
import { shakingWord } from "../lib/shaking";
import { levelAt, readCoverage, type Coverage } from "../lib/shakemap";
import { distanceKm } from "../lib/traveltime";
import { Stations, WorldTimes } from "../lib/world";

const load = (f: string) => JSON.parse(readFileSync(`public/data/${f}`, "utf8"));
const times = new WorldTimes(load("world/times.json"));
const stations = new Stations(load("world/stations.json").at);
const index = load("lifelines/index.json") as Record<"people" | "places" | "lines" | "kinds", string[]>;
const cells = (names: string[]) => names.filter((n) => index.people.includes(n)).map((n) => {
  const b = readFileSync(`public/data/lifelines/people/${n}.bin`);
  return readCells(n, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
});
const places = (names: string[]) => names.filter((n) => index.places.includes(n)).flatMap((n) => readPlaces(load(`lifelines/places/${n}.json`), index.kinds));
const shock = (o: Partial<Shock>): Shock => ({ id: "x", lat: 37.87, lon: -122.25, mag: 7, depth: 10, place: "Hayward fault", year: 0, ...o });
/** Three by three degrees, Strong everywhere but Severe in the middle. */
const coverage = (flip = false): Coverage => ({ domain: { axes: { x: { start: 10, stop: 12, num: 3 }, y: flip ? { start: 42, stop: 40, num: 3 } : { start: 40, stop: 42, num: 3 } } }, ranges: { MMI: { shape: [3, 3], values: flip ? [null, 6, 7, 6, 8, 6, 6, 6, 5] : [6, 6, 5, 6, 8, 6, null, 6, 7] } } });

describe("people exposed", () => {
  it("counts the same as the benchmark that was compared with USGS", () => {
    for (const q of load("exposure.json").quakes as { lat: number; lon: number; mag: number; depth: number; formula: { strong: number; severe: number } }[]) {
      const s = shock(q);
      const far = reachOf(s, null);
      const { level } = countPeople(s, cells(tilesNear(s, far)), shakingFor(s, null), times, null, far);
      const over = (least: number) => level.slice(least).reduce((a, b) => a + b, 0);
      expect(Math.abs(over(6) / q.formula.strong - 1)).toBeLessThan(0.01);
      if (q.formula.severe > 10_000) expect(Math.abs(over(8) / q.formula.severe - 1)).toBeLessThan(0.02);
    }
  });
  it("is within a third of USGS for most earthquakes when it has the ShakeMap", () => {
    const ratios = (load("exposure.json").quakes as { usgs: { strong: number }; shakemap: { strong: number } }[]).map((q) => q.shakemap.strong / q.usgs.strong);
    expect(ratios.filter((r) => r > 0.67 && r < 1.5).length).toBeGreaterThanOrEqual(9);
  });
  it("sorts everyone by warning, and by nothing without an alert time", () => {
    const q = shock({});
    const far = reachOf(q, null);
    const all = cells(tilesNear(q, far));
    const p = countPeople(q, all, shakingFor(q, null), times, 6, far);
    expect(p.warned!.none + p.warned!.short + p.warned!.good).toBeCloseTo(p.level.reduce((a, b) => a + b, 0), -2);
    expect(countPeople(q, all, shakingFor(q, null), times, null, far).warned).toBeNull();
  });
});

describe("tiles", () => {
  it("covers every point in the circle, across the date line and near the poles", () => {
    for (const at of [{ lat: 35, lon: 139 }, { lat: -17, lon: 179.5 }, { lat: 71, lon: -10 }, { lat: 0, lon: 0 }]) {
      const have = new Set(tilesNear(at, 700));
      for (let lat = -89; lat < 90; lat += 1.5) for (let lon = -180; lon < 180; lon += 1.5) {
        if (distanceKm(at, { lat, lon }) < 700) expect(have.has(`${Math.floor(lat / 10)}_${Math.floor(lon / 10)}`)).toBe(true);
      }
    }
  });
});

describe("lifelines", () => {
  const q = shock({});
  const alert = alertTime(q, stations, times)!;
  const far = reachOf(q, null);
  const hits = assess(q, places(tilesNear(q, far)), shakingFor(q, null), times, alert, NEEDS, far);
  it("finds the Bay Area's hospitals and bridges", () => {
    const names = hits.map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(["Golden Gate Bridge", "San Francisco International Airport"]));
    expect(tally(hits).find((t) => t.kind === "hospital")!.all).toBeGreaterThan(40);
  });
  it("does not list one place twice", () => {
    expect(hits.filter((h) => h.name === "Golden Gate Bridge")).toHaveLength(1);
  });
  it("gives nearer places less warning, and each its own verdict", () => {
    for (const h of hits) {
      expect(h.warning).toBeCloseTo(h.s - alert, 6);
      expect(h.verdict).toBe(h.warning! < 1 ? "blind" : h.warning! < NEEDS[h.kind] ? "short" : "time");
    }
    for (const t of tally(hits)) expect(t.time + t.short + t.blind).toBe(t.all);
  });
  it("does not guess a verdict without an alert time", () => {
    expect(assess(q, [{ kind: "hospital", name: "", note: "", osm: "", lat: 37.8, lon: -122.2 }], shakingFor(q, null), times, null, NEEDS, far)[0]!.verdict).toBe("unknown");
  });
  it("judges a rail line where it shakes hardest", () => {
    const [line] = readLines([["rail", "Line", "w1", [-1200000, 370000, -1222500, 378700, -1230000, 390000]]]);
    const [h] = assess(q, [line!], shakingFor(q, null), times, alert, NEEDS, far);
    expect(h!.km).toBeLessThan(1);
    expect(h!.line).toHaveLength(3);
  });
});

describe("ShakeMaps", () => {
  it("reads the grid whichever way up it is", () => {
    for (const m of [readCoverage(coverage()), readCoverage(coverage(true))]) {
      expect(levelAt(m, 41, 11)).toBe(8);
      expect(levelAt(m, 40, 12)).toBe(5);
      expect(levelAt(m, 42, 12)).toBe(7);
      expect(levelAt(m, 42, 10)).toBe(1);
      expect(levelAt(m, 50, 11)).toBe(1);
      expect(m.most).toBe(8);
    }
  });
  it("wraps at the date line", () => {
    const c = coverage();
    c.domain.axes.x = { start: 179, stop: 181, num: 3 };
    expect(levelAt(readCoverage(c), 41, 180)).toBe(8);
    expect(levelAt(readCoverage(c), 40, -179)).toBe(5);
  });
});

describe("files and links", () => {
  it("reads a list with or without headings, and counts what it cannot place", () => {
    expect(readSites("Depot,35.1,139.2,12\nPlant,91,10").sites).toMatchObject([{ name: "Depot", lat: 35.1, lon: 139.2, needs: 12 }]);
    expect(readSites("Depot,35.1,139.2\nPlant,91,10\nX,,").skipped).toBe(2);
    expect(readSites('Longitude;Latitude;Name\n139.2;35.1;"North; gate"').sites[0]).toMatchObject({ name: "North; gate", lat: 35.1, lon: 139.2 });
  });
  it("writes a file that Excel opens safely", () => {
    const site: Asset = { kind: "site", name: '=HYPERLINK("x"), "A"', note: "", osm: "", lat: 37.8, lon: -122.2 };
    const q = shock({});
    const text = csv(assess(q, [site], shakingFor(q, null), times, 5, NEEDS, 300), NEEDS, shakingWord);
    expect(text).toContain(`"'=HYPERLINK(""x""), ""A"""`);
    expect(text.trim().split("\r\n")).toHaveLength(2);
  });
  it("opens the same earthquake from a link, and refuses a broken one", () => {
    const q = shock({ event: "ci123", year: 2019 });
    expect(fromLink(toLink(q, 8))).toMatchObject({ quake: { lat: 37.87, lon: -122.25, mag: 7, depth: 10, place: "Hayward fault", event: "ci123", year: 2019 }, alertAt: 8 });
    for (const bad of ["", "#lat=1", "#lat=99&lon=1&mag=7&depth=1", "#lat=x&lon=1&mag=7&depth=1"]) expect(fromLink(bad)).toBeNull();
    expect(fromLink("#lat=1&lon=1&mag=7&depth=1&event=../../x")!.quake.event).toBeUndefined();
  });
});
