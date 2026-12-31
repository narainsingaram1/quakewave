"use client";
import { useEffect, useMemo, useState } from "react";
import type { WorldQuake } from "./world";

export interface Recent extends WorldQuake { id: string; time: number; url: string }

const FEED = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_";

interface Feed { features: { id: string; properties: { mag: number | null; place: string | null; time: number; type: string; url: string }; geometry: { coordinates: [number, number, number | null] } }[] }

export function readFeed(feed: Feed): Recent[] {
  return feed.features
    .filter((f) => f.properties.type === "earthquake" && f.properties.mag !== null)
    .map((f) => ({
      id: f.id, event: f.id, time: f.properties.time, url: f.properties.url, mag: f.properties.mag!, place: f.properties.place ?? "Unnamed place",
      year: new Date(f.properties.time).getUTCFullYear(), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], depth: Math.max(0, f.geometry.coordinates[2] ?? 10),
    }))
    .sort((a, b) => b.time - a.time);
}

/** The last week, once. */
export const fetchWeek = async (): Promise<Recent[]> => {
  const r = await fetch(`${FEED}week.geojson`, { referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`USGS answered ${r.status}.`);
  return readFeed(await r.json() as Feed);
};

export interface Live { quakes: Recent[]; state: "loading" | "ok" | "failed"; /** When USGS last answered. */ at: number }
/** The last seven days, with the last day refreshed each minute. */
export function useLive(): Live {
  const [week, setWeek] = useState<Recent[]>([]);
  const day = useRecent("day");
  const [at, setAt] = useState(0);
  useEffect(() => { if (day.state === "ok") setAt(Date.now()); }, [day]);
  useEffect(() => {
    let live = true;
    const load = () => void fetchWeek().then((w) => { if (live) setWeek(w); }, () => {});
    load();
    const id = setInterval(load, 15 * 60_000);
    return () => { live = false; clearInterval(id); };
  }, []);
  const quakes = useMemo(() => {
    const have = new Set(day.quakes.map((q) => q.id));
    const since = Date.now() - 7 * 864e5;
    return [...day.quakes, ...week.filter((q) => !have.has(q.id) && q.time > since)].sort((a, b) => b.time - a.time);
  }, [day.quakes, week]);
  return { quakes, state: day.state === "failed" && week.length ? "ok" : day.state, at };
}

/** Earthquakes of the last day or week, worldwide, refreshed each minute. */
export function useRecent(span: "day" | "week" = "day"): { quakes: Recent[]; state: "loading" | "ok" | "failed" } {
  const [got, set] = useState<{ quakes: Recent[]; state: "loading" | "ok" | "failed" }>({ quakes: [], state: "loading" });
  useEffect(() => {
    const stop = new AbortController();
    const load = () =>
      fetch(`${FEED}${span}.geojson`, { signal: stop.signal, referrerPolicy: "no-referrer" })
        .then((r) => (r.ok ? (r.json() as Promise<Feed>) : Promise.reject(new Error(String(r.status)))))
        .then((f) => set({ quakes: readFeed(f), state: "ok" }))
        .catch(() => { if (!stop.signal.aborted) set((old) => ({ quakes: old.quakes, state: "failed" })); });
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => { stop.abort(); clearInterval(id); };
  }, [span]);
  return got;
}
