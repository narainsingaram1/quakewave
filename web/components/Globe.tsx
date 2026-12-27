"use client";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import type { Place } from "@/lib/place";
import { circle, reach, type Shock } from "@/lib/play";
import { color } from "@/lib/theme";
import { distanceKm } from "@/lib/traveltime";
import type { Point, Town, WorldTimes } from "@/lib/world";
import "./SeismicMap"; // sets where the map's worker is

export interface Layers { stations: boolean; plates: boolean; past: boolean }

const features = (list: { at: Point; props?: Record<string, unknown> }[]) => ({
  type: "FeatureCollection" as const,
  features: list.map((f) => ({ type: "Feature" as const, properties: f.props ?? {}, geometry: { type: "Point" as const, coordinates: [f.at.lon, f.at.lat] } })),
});
const EMPTY = { type: "FeatureCollection" as const, features: [] };
const size = (k: number): maplibregl.ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 1, ["max", 2, ["*", k, ["-", ["get", "mag"], 2]]], 7, ["max", 4, ["*", k * 2.4, ["-", ["get", "mag"], 2]]]];

function style(): maplibregl.StyleSpecification {
  const file = (n: string) => ({ type: "geojson" as const, data: `/data/world/${n}.json` });
  const blank = () => ({ type: "geojson" as const, data: EMPTY });
  return {
    version: 8,
    projection: { type: "globe" },
    sky: { "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 0.8, 5, 0] },
    sources: {
      land: file("land"), borders: file("borders"), plates: file("plates"),
      terrain: { type: "raster-dem", tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"], encoding: "terrarium", tileSize: 256, maxzoom: 10 },
      stations: blank(), past: blank(), recent: blank(), towns: blank(), waves: blank(), source: blank(), place: blank(),
    },
    layers: [
      { id: "sea", type: "background", paint: { "background-color": color.sea } },
      { id: "land", type: "fill", source: "land", paint: { "fill-color": color.land } },
      { id: "relief", type: "color-relief", source: "terrain", paint: { "color-relief-color": ["interpolate", ["linear"], ["elevation"],
        -9000, "#4f7480", -5500, "#7299a4", -3000, "#8db0b9", -200, "#b0cad0", -1, "#bfd5d9", 0, "#dfe3d2", 300, "#e8e6db", 1500, "#ddd3bd", 3500, "#cbbb9f", 6000, "#f4f2ee"] } },
      { id: "shade", type: "hillshade", source: "terrain", paint: { "hillshade-exaggeration": 0.4, "hillshade-shadow-color": "#5e6d6a", "hillshade-highlight-color": "#fffef6", "hillshade-accent-color": "#a3a38f" } },
      { id: "borders", type: "line", source: "borders", paint: { "line-color": color.ink3, "line-width": 0.8, "line-opacity": 0.6 } },
      { id: "plates", type: "line", source: "plates", paint: { "line-color": color.fault, "line-width": ["interpolate", ["linear"], ["zoom"], 1, 1.1, 7, 2.4], "line-opacity": 0.75 } },
      { id: "stations", type: "circle", source: "stations", paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 1, 4, 2.2, 8, 5], "circle-color": "#fff", "circle-stroke-color": color.ink, "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 1, 0.3, 5, 1] } },
      { id: "past", type: "circle", source: "past", paint: { "circle-radius": size(0.95), "circle-color": color.ink, "circle-opacity": 0.28, "circle-stroke-color": color.ink, "circle-stroke-width": 0.8, "circle-stroke-opacity": 0.7 } },
      { id: "wave-fill", type: "fill", source: "waves", filter: ["==", ["get", "phase"], "s"], paint: { "fill-color": color.s, "fill-opacity": 0.14 } },
      { id: "wave-halo", type: "line", source: "waves", paint: { "line-color": "#fff", "line-width": 7, "line-opacity": 0.7 } },
      { id: "wave-s", type: "line", source: "waves", filter: ["==", ["get", "phase"], "s"], paint: { "line-color": color.s, "line-width": 4 } },
      { id: "wave-p", type: "line", source: "waves", filter: ["==", ["get", "phase"], "p"], paint: { "line-color": color.p, "line-width": 2.5, "line-dasharray": [3, 1.6] } },
      { id: "recent", type: "circle", source: "recent", paint: { "circle-radius": size(1.9), "circle-color": color.s, "circle-opacity": 0.7, "circle-stroke-color": "#fff", "circle-stroke-width": 1.3 } },
      { id: "source", type: "circle", source: "source", paint: { "circle-radius": 8, "circle-color": color.ink, "circle-stroke-color": "#fff", "circle-stroke-width": 3 } },
      { id: "place", type: "circle", source: "place", paint: { "circle-radius": 8, "circle-color": color.caution, "circle-stroke-color": color.ink, "circle-stroke-width": 3 } },
      { id: "towns", type: "symbol", source: "towns", layout: {
        "text-field": ["get", "name"], "text-font": ["Barlow"], "text-size": ["interpolate", ["linear"], ["get", "population"], 100000, 13, 10000000, 16],
        "text-anchor": "left", "text-offset": [0.4, 0], "text-padding": 8, "symbol-sort-key": ["-", 0, ["get", "population"]] },
        paint: { "text-color": color.ink, "text-halo-color": "rgba(247, 246, 238, 0.92)", "text-halo-width": 1.7 } },
    ],
  };
}

/** The whole world on a globe: live and past earthquakes, stations, and moving waves. */
export function Globe({ stations, towns, past, recent, times, picked, clock, layers, place, onPick }: {
  stations: number[]; towns: Town[]; past: Shock[]; recent: Shock[]; times: WorldTimes;
  picked: Shock | null; clock: () => number; layers: Layers; place: Place | null; onPick: (q: Shock) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number; title: string; text: string } | null>(null);
  const latest = useRef({ past, recent, onPick });
  latest.current = { past, recent, onPick };

  useEffect(() => {
    if (!box.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({ container: box.current, style: style(), center: [150, 10], zoom: box.current.clientWidth < 700 ? 1 : 2, minZoom: 0.6, maxZoom: 11, attributionControl: false });
    } catch {
      setFailed(true); // no WebGL: the lists and countdowns still work
      return;
    }
    m.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Earthquakes: USGS. Terrain: Mapzen, USGS, GEBCO. Coast and cities: Natural Earth. Plates: Bird 2003, Ahlenius (ODC-By)." }), "bottom-right");
    m.once("load", () => {
      box.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      setReady(true);
    });
    const under = (e: maplibregl.MapMouseEvent): Shock | undefined => {
      const { x, y } = e.point;
      const hit = m.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: ["recent", "past"] })[0];
      const id = hit?.properties["id"] as string | undefined;
      return id === undefined ? undefined : latest.current.recent.find((q) => q.id === id) ?? latest.current.past.find((q) => q.id === id);
    };
    m.on("click", (e) => { if (!m.getLayer("recent")) return; const q = under(e); if (q) latest.current.onPick(q); });
    m.on("mousemove", (e) => {
      if (!m.getLayer("recent")) return;
      const q = under(e);
      m.getCanvas().style.cursor = q ? "pointer" : "";
      setTip(q ? { x: e.point.x, y: e.point.y, title: `${q.mag.toFixed(1)}, ${q.place || "unnamed place"}`, text: "Click to play it" } : null);
    });
    m.on("movestart", () => setTip(null));
    map.current = m;
    return () => { map.current = null; m.remove(); };
  }, []);

  const put = (id: string, data: Parameters<maplibregl.GeoJSONSource["setData"]>[0]) => (map.current?.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data);

  useEffect(() => { if (ready) put("towns", features(towns.slice(0, 3500).map((t) => ({ at: t, props: { name: t.name, population: t.population } })))); }, [ready, towns]);
  useEffect(() => { if (ready) put("past", features(past.map((q) => ({ at: q, props: { id: q.id, mag: q.mag } })))); }, [ready, past]);
  useEffect(() => { if (ready) put("recent", features(recent.map((q) => ({ at: q, props: { id: q.id, mag: q.mag } })))); }, [ready, recent]);
  useEffect(() => { if (ready) put("place", place ? features([{ at: place }]) : EMPTY); }, [ready, place]);
  useEffect(() => {
    if (!ready) return;
    for (const id of ["stations", "plates", "past"] as const) map.current?.setLayoutProperty(id, "visibility", layers[id] ? "visible" : "none");
  }, [ready, layers]);

  // Each station carries the moment both waves reach it.
  useEffect(() => {
    if (!ready) return;
    const list = [];
    for (let i = 0; i < stations.length; i += 2) {
      const at = { lat: stations[i]!, lon: stations[i + 1]! };
      const km = picked ? distanceKm(picked, at) : Infinity;
      list.push({ at, props: km < 2500 && picked ? { p: Math.round(times.p(km, picked.depth)), s: Math.round(times.s(km, picked.depth)) } : { p: 1e6, s: 1e6 } });
    }
    put("stations", features(list));
    put("source", picked ? features([{ at: picked }]) : EMPTY);
  }, [ready, stations, picked, times]);

  useEffect(() => {
    if (!ready || !picked) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    map.current?.flyTo({ center: [picked.lon, picked.lat], zoom: picked.mag >= 7.5 ? 4 : 4.6, padding: { left: (box.current?.clientWidth ?? 0) > 700 ? 300 : 0, top: 0, right: 0, bottom: 0 }, duration: still ? 0 : 1800 });
  }, [ready, picked]);

  // Waves move on every frame; stations change color a few times a second.
  useEffect(() => {
    if (!ready) return;
    let id = 0;
    let shown = NaN;
    let colored = NaN;
    const frame = () => {
      id = requestAnimationFrame(frame);
      const m = map.current;
      const t = picked ? clock() : -1;
      if (!m || t === shown) return;
      shown = t;
      const waves = picked ? (["p", "s"] as const).flatMap((phase) => {
        const km = reach(times, phase, t, picked.depth);
        return km > 1 && km < times.reach ? [{ type: "Feature" as const, properties: { phase }, geometry: { type: "Polygon" as const, coordinates: [circle(picked, km)] } }] : [];
      }) : [];
      put("waves", { type: "FeatureCollection", features: waves });
      const whole = Math.floor(t);
      if (whole !== colored) {
        colored = whole;
        m.setPaintProperty("stations", "circle-color", ["case", ["<=", ["get", "s"], whole], color.s, ["<=", ["get", "p"], whole], color.p, "#fff"]);
      }
    };
    id = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(id);
  }, [ready, picked, clock, times]);

  return (
    <div className="map" role="group" aria-label="Globe with earthquakes, seismic stations and plate boundaries">
      <div ref={box} className="map__base" />
      {failed && <p className="map__failed">The map needs WebGL, which this browser has turned off. The lists and countdowns still work.</p>}
      {tip && <div className="tip" style={{ transform: `translate(${tip.x + 14}px, ${tip.y + 14}px)` }}><strong>{tip.title}</strong><span>{tip.text}</span></div>}
    </div>
  );
}
