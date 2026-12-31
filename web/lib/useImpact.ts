import { useCallback, useEffect, useMemo, useState } from "react";
import { json } from "./api";
import { assess, countPeople, reachOf, readCells, readLines, readPlaces, shakingFor, tilesNear, type Asset, type Cells, type Hit, type LineRow, type Needs, type People, type PlaceTile, type Shaking } from "./impact";
import type { Shock } from "./play";
import { fetchShakeMap, type ShakeMap } from "./shakemap";
import type { Point, WorldTimes } from "./world";

const ROOT = "/data/lifelines";
interface Index { people: string[]; places: string[]; lines: string[]; kinds: string[] }

/** Each file is fetched and read once a visit; a failed one can be tried again. */
const kept = new Map<string, Promise<unknown>>();
function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  let p = kept.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load();
    kept.set(key, p);
    p.catch(() => kept.delete(key));
  }
  return p;
}
const index = () => once("index", () => json<Index>(`${ROOT}/index.json`));
const cells = (n: string) => once(`people/${n}`, async () => {
  const r = await fetch(`${ROOT}/people/${n}.bin`);
  if (!r.ok) throw new Error(`Population tile ${n} did not load.`);
  return readCells(n, await r.arrayBuffer());
});
const places = (n: string, kinds: string[]) => once(`places/${n}`, async () => readPlaces(await json<PlaceTile>(`${ROOT}/places/${n}.json`), kinds));
const lines = (n: string) => once(`lines/${n}`, async () => readLines(await json<LineRow[]>(`${ROOT}/lines/${n}.json`)));

/** Everything mapped around a point, shaken or not, for looking around. */
export async function placesNear(at: Point, km: number): Promise<Asset[]> {
  const have = await index();
  const some = (list: string[]) => tilesNear(at, km).filter((n) => list.includes(n));
  const [p, l] = await Promise.all([Promise.all(some(have.places).map((n) => places(n, have.kinds))), Promise.all(some(have.lines).map(lines))]);
  return [...p, ...l].flat();
}
export async function cellsNear(at: Point, km: number): Promise<Cells[]> {
  const have = await index();
  return Promise.all(tilesNear(at, km).filter((n) => have.people.includes(n)).map(cells));
}
/** A thin sample of the whole world, for when the globe is far away. */
export const worldPlaces = () => once("overview", async () => readPlaces(await json<PlaceTile>(`${ROOT}/overview.json`), (await index()).kinds));

export type Source = "shakemap" | "estimate";
export interface Impact { people: People; hits: Hit[]; cells: Cells[]; far: number }
export interface ImpactState {
  state: "loading" | "ok" | "failed";
  impact: Impact | null;
  /** The USGS map in use, or null while the estimate is. */
  map: ShakeMap | null;
  hasMap: boolean;
  source: Source;
  setSource: (s: Source) => void;
  shaking: Shaking | null;
}

const NONE: Asset[] = [];

export function useImpact(q: Shock | null, times: WorldTimes, alert: number | null, needs: Needs, sites: Asset[]): ImpactState {
  const [found, setFound] = useState<{ q: Shock; map: ShakeMap | null } | null>(null);
  const [near, setNear] = useState<{ key: unknown; cells: Cells[]; assets: Asset[]; failed: boolean } | null>(null);
  const [source, setSource] = useState<Source>("shakemap");

  useEffect(() => {
    if (!q) return;
    const stop = new AbortController();
    const slow = setTimeout(() => stop.abort(), 12_000);
    let live = true;
    const done = (map: ShakeMap | null) => { clearTimeout(slow); if (live) setFound({ q, map }); };
    // Without a ShakeMap, or if USGS does not answer, the estimate takes over.
    if (q.event) fetchShakeMap(q.event, stop.signal).then(done, () => done(null));
    else done(null);
    return () => { live = false; clearTimeout(slow); stop.abort(); };
  }, [q]);

  const ready = q !== null && found?.q === q;
  const map = ready && source === "shakemap" ? found.map : null;
  const area = useMemo(() => (q && ready ? { q, far: reachOf(q, map) } : null), [q, ready, map]);

  useEffect(() => {
    if (!area) return;
    let live = true;
    void index().then(async (have) => {
      const names = tilesNear(area.q, area.far);
      const some = (list: string[]) => names.filter((n) => list.includes(n));
      const [c, p, l] = await Promise.all([Promise.all(some(have.people).map(cells)), Promise.all(some(have.places).map((n) => places(n, have.kinds))), Promise.all(some(have.lines).map(lines))]);
      if (live) setNear({ key: area, cells: c, assets: [...p, ...l].flat(), failed: false });
    }).catch(() => { if (live) setNear({ key: area, cells: [], assets: NONE, failed: true }); });
    return () => { live = false; };
  }, [area]);

  const shaking = useMemo(() => (q && ready ? shakingFor(q, map) : null), [q, ready, map]);
  const loaded = area !== null && near?.key === area && !near.failed ? near : null;
  const people = useMemo(() => (area && loaded && shaking ? countPeople(area.q, loaded.cells, shaking, times, alert, area.far) : null), [area, loaded, shaking, times, alert]);
  const hits = useMemo(() => (area && loaded && shaking ? assess(area.q, sites.length ? [...sites, ...loaded.assets] : loaded.assets, shaking, times, alert, needs, area.far) : null), [area, loaded, shaking, times, alert, needs, sites]);
  const impact = useMemo(() => (people && hits && loaded && area ? { people, hits, cells: loaded.cells, far: area.far } : null), [people, hits, loaded, area]);
  const state = near?.key === area && near?.failed ? "failed" : impact ? "ok" : "loading";
  const hasMap = ready && found.map !== null;
  return useMemo(() => ({ state, impact, map, hasMap, source, setSource, shaking }), [state, impact, map, hasMap, source, shaking]);
}

/** Something kept in this browser and never sent anywhere. */
export function useSaved<T>(key: string, start: T, read: (raw: unknown) => T | null): [T, (v: T) => void] {
  const [value, set] = useState(start);
  useEffect(() => {
    try {
      const got = read(JSON.parse(localStorage.getItem(key) ?? "null"));
      if (got !== null) set(got);
    } catch {
      // Storage is blocked or damaged: use the starting values.
    }
  }, [key, read]);
  const save = useCallback((v: T) => {
    set(v);
    try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* it still works for this visit */ }
  }, [key]);
  return [value, save];
}
