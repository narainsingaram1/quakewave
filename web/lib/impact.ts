import type { Shock } from "./play";
import { estimate, faultLength, LINE_FROM } from "./rupture";
import { MATTERS, shakingReach } from "./shaking";
import { levelAt, type ShakeMap } from "./shakemap";
import { distanceKm } from "./traveltime";
import type { Point, WorldTimes } from "./world";

/*
 * Who and what an earthquake reaches, and what a warning would leave time for.
 * Tiles come from bench/lifelines.py. Nothing here touches the page, so the
 * tests run the same code.
 */

export type Group = "hospitals" | "emergency" | "transit" | "bridges" | "utilities" | "data" | "sites";
export const GROUPS: { id: Group; label: string }[] = [
  { id: "hospitals", label: "Hospitals" }, { id: "transit", label: "Transit" }, { id: "bridges", label: "Bridges" }, { id: "utilities", label: "Utilities" },
  { id: "data", label: "Data centers" }, { id: "emergency", label: "Fire stations" }, { id: "sites", label: "My sites" },
];

/**
 * What an alert would trigger at each kind of place, and how long that takes.
 * These are planning guesses, not measurements: trains from braking at about
 * 1 m/s² (300 km/h takes some 80 s, a metro about 20 s), generators from the
 * 10 s that NFPA 110 allows hospitals. The page lets people change every one.
 */
export const KINDS = {
  hospital: { group: "hospitals", one: "Hospital", many: "Hospitals", action: "Stop elevators and start generators", needs: 10 },
  station: { group: "transit", one: "Rail station", many: "Rail stations", action: "Stop local trains", needs: 20 },
  rail: { group: "transit", one: "High-speed rail", many: "High-speed rail lines", action: "Stop trains from full speed", needs: 80 },
  airport: { group: "transit", one: "Airport", many: "Airports", action: "Hold takeoffs and landings", needs: 15 },
  bridge: { group: "bridges", one: "Bridge", many: "Major bridges", action: "Stop traffic from entering", needs: 15 },
  gas: { group: "utilities", one: "Gas pipeline", many: "Gas pipelines", action: "Close shutoff valves", needs: 5 },
  plant: { group: "utilities", one: "Power plant", many: "Power plants", action: "Trip turbines safely", needs: 10 },
  substation: { group: "utilities", one: "Substation", many: "Power substations", action: "Isolate equipment", needs: 5 },
  refinery: { group: "utilities", one: "Refinery", many: "Refineries and LNG", action: "Close feed valves", needs: 15 },
  dam: { group: "utilities", one: "Dam", many: "Dams", action: "Close gates and warn downstream", needs: 30 },
  water: { group: "utilities", one: "Water works", many: "Water works", action: "Close reservoir valves", needs: 20 },
  data: { group: "data", one: "Data center", many: "Data centers", action: "Park disks and start generators", needs: 10 },
  fire: { group: "emergency", one: "Fire station", many: "Fire stations", action: "Open the engine doors", needs: 10 },
  site: { group: "sites", one: "Your site", many: "Your sites", action: "Your own action", needs: 10 },
} as const satisfies Record<string, { group: Group; one: string; many: string; action: string; needs: number }>;
export type Kind = keyof typeof KINDS;
export const KIND_LIST = Object.keys(KINDS) as Kind[];
export type Needs = Record<Kind, number>;
export const NEEDS = Object.fromEntries(KIND_LIST.map((k) => [k, KINDS[k].needs])) as Needs;

export interface Asset extends Point { kind: Kind; name: string; note: string; osm: string; needs?: number; line?: [number, number][] }
/** "calm" is a place this earthquake does not shake enough to matter. */
export type Verdict = "time" | "short" | "blind" | "unknown" | "calm";
export interface Hit extends Asset { id: number; km: number; mmi: number; s: number; warning: number | null; verdict: Verdict }

/** Shaking at a point: from the ShakeMap if there is one, else from size and depth. */
export type Shaking = (at: Point, km: number) => number;
export const shakingFor = (q: Shock, map: ShakeMap | null): Shaking => (map ? (at) => levelAt(map, at.lat, at.lon) : estimate(q));

/** How far to look, in km. */
export function reachOf(q: Shock, map: ShakeMap | null, least = MATTERS): number {
  if (!map) return shakingReach(least, q.mag, q.depth, 1500) + (q.strike !== undefined && q.mag >= LINE_FROM ? faultLength(q.mag) / 2 : 0);
  let far = 0;
  for (let j = 0; j < map.ny; j++) for (let i = 0; i < map.nx; i++) {
    if (map.level[j * map.nx + i]! < least) continue;
    far = Math.max(far, distanceKm(q, { lat: map.south + ((map.north - map.south) * j) / (map.ny - 1), lon: map.west + ((map.east - map.west) * i) / (map.nx - 1) }));
  }
  return Math.min(far && far + 5, 2500);
}

const TILE = 10;
/** The tiles that a circle touches. */
export function tilesNear(at: Point, km: number): string[] {
  if (km <= 0) return [];
  const up = km / 111.2;
  const wide = Math.min(180, up / Math.max(0.05, Math.cos((Math.min(89, Math.abs(at.lat) + up) * Math.PI) / 180)));
  const out = new Set<string>();
  for (let a = Math.floor(Math.max(-90, at.lat - up) / TILE); a <= Math.floor(Math.min(89.99, at.lat + up) / TILE); a++) {
    for (let b = Math.floor((at.lon - wide) / TILE); b <= Math.floor((at.lon + wide) / TILE); b++) out.add(`${a}_${((((b + 18) % 36) + 36) % 36) - 18}`);
  }
  return [...out];
}

/** H3 cells of about 6 km: position and people. */
export interface Cells { lat: Float32Array; lon: Float32Array; people: Float32Array }
export function readCells(name: string, raw: ArrayBuffer): Cells {
  const [a, b] = name.split("_").map(Number) as [number, number];
  const n = new DataView(raw).getUint32(0, true);
  const v = new Uint16Array(raw, 4, n * 3);
  const [lat, lon, people] = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    lat[i] = (a + v[i]! / 65535) * TILE;
    lon[i] = (b + v[n + i]! / 65535) * TILE;
    people[i] = Math.exp(v[2 * n + i]! / 4000);
  }
  return { lat, lon, people };
}

export interface PlaceTile { kind: number[]; lat: number[]; lon: number[]; name: string[]; note: string[]; osm: string[] }
export const readPlaces = (t: PlaceTile, kinds: string[]): Asset[] =>
  t.kind.flatMap((k, i) => (kinds[k]! in KINDS ? [{ kind: kinds[k] as Kind, lat: t.lat[i]! / 1e4, lon: t.lon[i]! / 1e4, name: t.name[i]!, note: t.note[i]!, osm: t.osm[i]! }] : []));
export type LineRow = [kind: string, name: string, osm: string, flat: number[]];
export const readLines = (rows: LineRow[]): Asset[] => rows.flatMap(([kind, name, osm, flat]) => {
  if (!(kind in KINDS)) return [];
  const line = Array.from({ length: flat.length / 2 }, (_, i): [number, number] => [flat[2 * i]! / 1e4, flat[2 * i + 1]! / 1e4]);
  return [{ kind: kind as Kind, name, note: "", osm, lon: line[0]![0], lat: line[0]![1], line }];
});

export interface People {
  /** People at each shaking level; index 5 is Moderate, 6 Strong and so on. */
  level: number[];
  /** Of those at Moderate or more: no warning, under 10 seconds, and 10 or more. Null without an alert time. */
  warned: { none: number; short: number; good: number } | null;
}

export function countPeople(q: Shock, cells: Cells[], shaking: Shaking, times: WorldTimes, alert: number | null, far: number): People {
  const level = new Array<number>(11).fill(0);
  const warned = { none: 0, short: 0, good: 0 };
  const steps = arrivals(times, q.depth, far);
  for (const c of cells) for (let i = 0; i < c.lat.length; i++) {
    const at = { lat: c.lat[i]!, lon: c.lon[i]! };
    if (Math.abs(at.lat - q.lat) * 111 > far) continue;
    const km = distanceKm(q, at);
    if (km > far) continue;
    const mmi = shaking(at, km);
    if (mmi < MATTERS) continue;
    const n = c.people[i]!;
    level[Math.min(10, Math.round(mmi))]! += n;
    if (alert === null) continue;
    const left = steps[Math.min(steps.length - 1, Math.round(km))]! - alert;
    warned[left < 1 ? "none" : left < 10 ? "short" : "good"] += n;
  }
  return { level, warned: alert === null ? null : warned };
}

/** S-wave arrival at every whole kilometre: looking it up is much faster than working it out for each cell. */
const arrivals = (times: WorldTimes, depth: number, far: number) => Float32Array.from({ length: Math.ceil(far) + 2 }, (_, km) => times.s(km, depth));

export const verdictOf = (warning: number | null, needs: number): Verdict => (warning === null ? "unknown" : warning < 1 ? "blind" : warning < needs ? "short" : "time");

/** Every asset shaken at Moderate or more, the hardest shaken first. */
export function assess(q: Shock, assets: Asset[], shaking: Shaking, times: WorldTimes, alert: number | null, needs: Needs, far: number): Hit[] {
  const out: Hit[] = [];
  for (const a of assets) {
    if (!a.line && Math.abs(a.lat - q.lat) * 111 > far) continue;
    let [at, km, mmi] = [a as Point, Infinity, 0];
    if (a.line) {
      // A line is judged where it shakes hardest.
      for (const [lon, lat] of a.line) {
        const d = distanceKm(q, { lat, lon });
        const m = d > far ? 0 : shaking({ lat, lon }, d);
        if (m > mmi || (m === mmi && d < km)) [at, km, mmi] = [{ lat, lon }, d, m];
      }
    } else {
      km = distanceKm(q, a);
      mmi = km > far ? 0 : shaking(a, km);
    }
    if (mmi < MATTERS) continue;
    const s = times.s(km, q.depth);
    const warning = alert === null ? null : s - alert;
    out.push({ ...a, lat: at.lat, lon: at.lon, id: 0, km, mmi, s, warning, verdict: verdictOf(warning, a.needs ?? needs[a.kind]) });
  }
  out.sort((x, y) => y.mmi - x.mmi || x.km - y.km);
  out.forEach((h, i) => { h.id = i; });
  return out;
}

export interface Tally { kind: Kind; all: number; time: number; short: number; blind: number }
export function tally(hits: Hit[]): Tally[] {
  const by = new Map<Kind, Tally>();
  for (const h of hits) {
    let t = by.get(h.kind);
    if (!t) by.set(h.kind, t = { kind: h.kind, all: 0, time: 0, short: 0, blind: 0 });
    t.all++;
    if (h.verdict === "time" || h.verdict === "short" || h.verdict === "blind") t[h.verdict]++;
  }
  return KIND_LIST.flatMap((k) => by.get(k) ?? []);
}

/** What alerts `sooner` seconds earlier would change. */
export function sooner(q: Shock, impact: { cells: Cells[]; hits: Hit[]; far: number; people: People }, shaking: Shaking, times: WorldTimes, alert: number, needs: Needs, seconds: number): { people: number; places: number } {
  const then = countPeople(q, impact.cells, shaking, times, alert - seconds, impact.far).warned!;
  const places = impact.hits.filter((h) => h.verdict !== "time" && verdictOf(h.warning! + seconds, h.needs ?? needs[h.kind]) === "time").length;
  return { people: Math.max(0, impact.people.warned!.none - then.none), places };
}

// Files ------------------------------------------------------------------

/** One spreadsheet cell. A leading =, +, - or @ would run as a formula in Excel, so it is made plain text. */
const cell = (v: string | number) => {
  const s = typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const VERDICTS: Record<Verdict, string> = { time: "Enough time", short: "Too short", blind: "No warning", unknown: "No alert time", calm: "Not at risk" };

export function csv(hits: Hit[], needs: Needs, word: (mmi: number) => string): string {
  const head = ["Name", "Type", "Detail", "Latitude", "Longitude", "Distance km", "Shaking level", "Shaking", "S-wave arrives after s", "Warning s", "Action", "Action needs s", "Result", "OpenStreetMap"];
  const rows = hits.map((h) => [h.name || KINDS[h.kind].one, KINDS[h.kind].one, h.note, h.lat.toFixed(4), h.lon.toFixed(4), Math.round(h.km), h.mmi.toFixed(1), word(h.mmi), h.s.toFixed(1),
    h.warning === null ? "" : Math.max(0, h.warning).toFixed(1), KINDS[h.kind].action, h.needs ?? needs[h.kind], VERDICTS[h.verdict], osmUrl(h.osm) ?? ""]);
  // The mark at the start makes Excel read accents correctly.
  return `\ufeff${[head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}

export function osmUrl(id: string): string | null {
  const m = /^([nwr])(\d+)$/.exec(id);
  return m ? `https://www.openstreetmap.org/${{ n: "node", w: "way", r: "relation" }[m[1]!]}/${m[2]}` : null;
}

/** Rows of text into cells, for commas, semicolons or tabs, with quotes. */
function split(text: string): string[][] {
  const first = text.split(/\r?\n/, 1)[0]!;
  const by = ["\t", ";", ","].find((c) => first.includes(c)) ?? ",";
  const rows: string[][] = [[]];
  let [value, quoted] = ["", false];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) { if (c !== '"') value += c; else if (text[i + 1] === '"') { value += c; i++; } else quoted = false; }
    else if (c === '"' && !value) quoted = true;
    else if (c === by) { rows.at(-1)!.push(value.trim()); value = ""; }
    else if (c === "\n") { rows.at(-1)!.push(value.trim()); value = ""; rows.push([]); }
    else if (c !== "\r") value += c;
  }
  rows.at(-1)!.push(value.trim());
  return rows.filter((r) => r.some(Boolean));
}

export const MOST_SITES = 5000;
/** Someone's own list: name, latitude, longitude and, if they like, seconds their action needs. A heading row may set another order. */
export function readSites(text: string): { sites: Asset[]; skipped: number } {
  const rows = split(text.replace(/^\ufeff/, ""));
  const find = (r: string[], ...names: RegExp[]) => names.map((n) => r.findIndex((c) => n.test(c)));
  const [name, lat, lon, needs] = find(rows[0] ?? [], /^(name|site|asset|facility)/i, /^lat/i, /^(lon|lng)/i, /^(needs?|seconds|time)/i) as [number, number, number, number];
  const headed = lat >= 0 && lon >= 0;
  const at = headed ? { name: name, lat, lon, needs } : { name: 0, lat: 1, lon: 2, needs: 3 };
  const sites: Asset[] = [];
  let skipped = 0;
  for (const r of headed ? rows.slice(1) : rows) {
    const [y, x] = [r[at.lat], r[at.lon]].map((v) => (v ? Number(v) : NaN)) as [number, number];
    if (!(Math.abs(y) <= 90 && Math.abs(x) <= 180) || sites.length >= MOST_SITES) { skipped++; continue; }
    const n = Number(r[at.needs] || NaN);
    sites.push({ kind: "site", name: (r[at.name] || `Site ${sites.length + 1}`).slice(0, 80), lat: y, lon: x, note: "", osm: "", ...(n >= 0 && n <= 600 ? { needs: n } : {}) });
  }
  return { sites, skipped };
}

// Links --------------------------------------------------------------------

/** An earthquake and alert time as the end of a web address, so that a colleague opens the same view. */
export function toLink(q: Shock, alertAt: number | null): string {
  const p = new URLSearchParams({ lat: q.lat.toFixed(3), lon: q.lon.toFixed(3), mag: q.mag.toFixed(1), depth: String(Math.round(q.depth)), name: q.place });
  if (q.event) p.set("event", q.event);
  if (q.strike !== undefined) p.set("strike", String(q.strike));
  if (q.time) p.set("time", String(q.time));
  else if (q.year) p.set("year", String(q.year));
  if (alertAt !== null) p.set("alert", String(alertAt));
  return `#${p}`;
}

export function fromLink(hash: string): { quake: Shock; alertAt: number | null } | null {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const n = (k: string, lo: number, hi: number) => { const v = p.get(k); const x = v ? Number(v) : NaN; return x >= lo && x <= hi ? x : null; };
  const [lat, lon, mag, depth] = [n("lat", -90, 90), n("lon", -180, 180), n("mag", 3, 10), n("depth", 0, 700)];
  if (lat === null || lon === null || mag === null || depth === null) return null;
  const event = p.get("event");
  const time = n("time", 0, 1e14);
  const strike = n("strike", 0, 360);
  return {
    quake: {
      id: `link-${event ?? `${lat},${lon},${mag},${depth}`}`, lat, lon, mag, depth, place: (p.get("name") ?? "").slice(0, 120), year: n("year", 1900, 2200) ?? (time ? new Date(time).getUTCFullYear() : 0),
      ...(event && /^[\w-]{3,60}$/.test(event) ? { event } : {}), ...(time ? { time } : {}), ...(strike === null ? {} : { strike }),
    },
    alertAt: n("alert", 0, 300),
  };
}
