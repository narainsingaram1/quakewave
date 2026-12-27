"use client";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import type * as GeoJSON from "geojson";
import type { Place } from "@/lib/place";
import type { Shock } from "@/lib/play";
import type { Playhead } from "@/lib/playhead";
import { shakingReach, shakingWord } from "@/lib/shaking";
import { color, night } from "@/lib/theme";
import { destination, distanceKm } from "@/lib/traveltime";
import { kmPerPixel, StationLayer, WaveLayer } from "@/lib/waves";
import type { Point, Town, WorldTimes } from "@/lib/world";
import "./SeismicMap"; // sets where the map's worker is

export interface Layers { shaking: boolean; stations: boolean; plates: boolean; past: boolean }

const features = (list: { at: Point; props?: Record<string, unknown> }[]) => ({
  type: "FeatureCollection" as const,
  features: list.map((f) => ({ type: "Feature" as const, properties: f.props ?? {}, geometry: { type: "Point" as const, coordinates: [f.at.lon, f.at.lat] } })),
});
const EMPTY = { type: "FeatureCollection" as const, features: [] };
const size = (k: number): maplibregl.ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 1, ["max", 2, ["*", k, ["-", ["get", "mag"], 2]]], 7, ["max", 4, ["*", k * 2.4, ["-", ["get", "mag"], 2]]]];
/** Lowest level the map outlines: below this few people notice anything. */
const FELT = 2.5;

type Land = GeoJSON.FeatureCollection<GeoJSON.Polygon | GeoJSON.MultiPolygon>;
/** Coastlines from the land shapes, without the cuts along the date line and the south pole. */
function coast(land: Land): GeoJSON.MultiLineString {
  const lines: GeoJSON.Position[][] = [];
  for (const { geometry: g } of land.features) for (const ring of g.type === "Polygon" ? g.coordinates : g.coordinates.flat()) {
    let line: GeoJSON.Position[] = [];
    for (const [i, at] of ring.entries()) {
      const last = ring[i - 1];
      const cut = last && ((Math.abs(last[0]!) > 179.9 && Math.abs(at[0]!) > 179.9) || (last[1]! < -89 && at[1]! < -89));
      if (cut) { if (line.length > 1) lines.push(line); line = []; }
      line.push(at);
    }
    if (line.length > 1) lines.push(line);
  }
  return { type: "MultiLineString", coordinates: lines };
}

function style(): maplibregl.StyleSpecification {
  const file = (n: string) => ({ type: "geojson" as const, data: `/data/world/${n}.json` });
  const blank = () => ({ type: "geojson" as const, data: EMPTY });
  const label = { "text-halo-color": "rgba(5, 11, 16, 0.85)", "text-halo-width": 1.5 };
  return {
    version: 8,
    projection: { type: "globe" },
    sky: { "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 0.9, 4, 0.5, 6, 0] },
    sources: {
      land: blank(), coast: blank(), borders: file("borders"), plates: file("plates"),
      terrain: { type: "raster-dem", tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"], encoding: "terrarium", tileSize: 256, maxzoom: 10 },
      past: blank(), recent: blank(), towns: blank(), levels: blank(), source: blank(), place: blank(),
    },
    layers: [
      { id: "sea", type: "background", paint: { "background-color": night.sea } },
      { id: "land", type: "fill", source: "land", paint: { "fill-color": night.land } },
      { id: "relief", type: "color-relief", source: "terrain", paint: { "color-relief-color": ["interpolate", ["linear"], ["elevation"],
        -9000, "#02060a", -5500, "#050d13", -3000, "#08141b", -200, "#0d1f28", -1, "#0f2530", 0, "#33464f", 300, "#394c55", 1500, "#475a63", 3500, "#61737b", 6000, "#95a4ab"] } },
      { id: "shade", type: "hillshade", source: "terrain", paint: { "hillshade-exaggeration": 0.35, "hillshade-shadow-color": "#02060a", "hillshade-highlight-color": "#5c7480", "hillshade-accent-color": "#0a141a" } },
      { id: "coast", type: "line", source: "coast", paint: { "line-color": night.coast, "line-width": ["interpolate", ["linear"], ["zoom"], 1, 0.6, 6, 1.2], "line-opacity": 0.8 } },
      { id: "borders", type: "line", source: "borders", paint: { "line-color": night.border, "line-width": 0.7, "line-opacity": 0.7 } },
      { id: "plates", type: "line", source: "plates", layout: { "line-join": "round" }, paint: { "line-color": night.plate, "line-width": ["interpolate", ["linear"], ["zoom"], 1, 0.9, 7, 2], "line-opacity": 0.75 } },
      { id: "past", type: "circle", source: "past", paint: { "circle-radius": size(0.6), "circle-color": night.ink, "circle-opacity": 0.12, "circle-stroke-color": night.ink, "circle-stroke-width": 0.7, "circle-stroke-opacity": 0.42 } },
      { id: "recent", type: "circle", source: "recent", paint: { "circle-radius": size(1.8), "circle-color": night.live, "circle-opacity": 0.35, "circle-stroke-color": night.live, "circle-stroke-width": 1.4 } },
      { id: "source-ring", type: "circle", source: "source", paint: { "circle-radius": 11, "circle-opacity": 0, "circle-stroke-color": "#fff", "circle-stroke-width": 1.5 } },
      { id: "source", type: "circle", source: "source", paint: { "circle-radius": 4.5, "circle-color": "#fff" } },
      { id: "place", type: "circle", source: "place", paint: { "circle-radius": 7, "circle-color": color.caution, "circle-stroke-color": night.space, "circle-stroke-width": 2.5 } },
      { id: "levels", type: "symbol", source: "levels", layout: { "text-field": ["get", "word"], "text-font": ["Barlow"], "text-size": 14, "text-padding": 4 }, paint: { ...label, "text-color": "#fff" } },
      { id: "towns", type: "symbol", source: "towns", layout: {
        "text-field": ["get", "name"], "text-font": ["Barlow"], "text-size": ["interpolate", ["linear"], ["get", "population"], 100000, 13, 10000000, 16],
        "text-anchor": "left", "text-offset": [0.4, 0], "text-padding": 10, "symbol-sort-key": ["-", 0, ["get", "population"]] },
        paint: { ...label, "text-color": "#c5d3d9" } },
    ],
  };
}

/** Goes back out to the whole planet. */
class WholeGlobe implements maplibregl.IControl {
  private box: HTMLElement | null = null;
  onAdd(map: maplibregl.Map): HTMLElement {
    const box = this.box = document.createElement("div");
    box.className = "maplibregl-ctrl maplibregl-ctrl-group";
    const button = document.createElement("button");
    button.type = "button";
    button.title = "Show the whole globe";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M3 10h14M10 3c4.4 4.2 4.4 9.8 0 14M10 3c-4.4 4.2-4.4 9.8 0 14"/></svg>';
    button.onclick = () => map.easeTo({ zoom: map.getContainer().clientWidth < 700 ? 0.9 : 1.9, pitch: 0, bearing: 0, duration: 1400 });
    box.append(button);
    return box;
  }
  onRemove(): void { this.box?.remove(); }
}

/** The whole world on a globe: live and past earthquakes, stations, shaking and moving waves. */
export function Globe({ stations, towns, past, recent, times, picked, head, layers, place, onPick }: {
  stations: number[]; towns: Town[]; past: Shock[]; recent: Shock[]; times: WorldTimes;
  picked: Shock | null; head: Playhead; layers: Layers; place: Place | null; onPick: (q: Shock) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tagP = useRef<HTMLSpanElement>(null);
  const tagS = useRef<HTMLSpanElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const drawn = useRef<{ waves: WaveLayer; stations: StationLayer } | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number; title: string } | null>(null);
  const latest = useRef({ past, recent, onPick });
  latest.current = { past, recent, onPick };

  useEffect(() => {
    if (!box.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({
        container: box.current, style: style(), center: [150, 10], zoom: box.current.clientWidth < 700 ? 1 : 2, minZoom: 0.6, maxZoom: 11, attributionControl: false,
        pixelRatio: Math.min(2, window.devicePixelRatio), // a sharper canvas costs far more than it shows
      });
    } catch {
      setFailed(true); // no WebGL: the lists and countdowns still work
      return;
    }
    m.addControl(new WholeGlobe(), "bottom-right");
    m.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Earthquakes: USGS. Terrain: Mapzen, USGS, GEBCO. Coast and cities: Natural Earth. Plates: Bird 2003, Ahlenius (ODC-By)." }), "bottom-right");
    const put = (id: string, data: Parameters<maplibregl.GeoJSONSource["setData"]>[0]) => (m.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data);
    const land = fetch("/data/world/land.json").then((r) => r.json() as Promise<Land>);
    land.catch(() => {}); // the relief still shows where the land is
    m.once("load", () => {
      box.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      const waves = new WaveLayer(times, head);
      const dots = new StationLayer(stations, times, head);
      m.addLayer(waves, "coast");
      m.addLayer(dots, "past");
      drawn.current = { waves, stations: dots };
      void land.then((l) => { put("land", l); put("coast", coast(l)); }, () => {});
      setReady(true);
    });
    const under = (e: maplibregl.MapMouseEvent): Shock | undefined => {
      const { x, y } = e.point;
      const hit = m.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: ["recent", "past"] })[0];
      const id = hit?.properties["id"] as string | undefined;
      return id === undefined ? undefined : latest.current.recent.find((q) => q.id === id) ?? latest.current.past.find((q) => q.id === id);
    };
    m.on("click", (e) => { if (!m.getLayer("recent")) return; const q = under(e); if (q) latest.current.onPick(q); });
    // At most one search per frame, however fast the pointer reports.
    let waiting = 0;
    m.on("mousemove", (e) => {
      if (waiting || m.isMoving() || !m.getLayer("recent")) return;
      waiting = requestAnimationFrame(() => {
        waiting = 0;
        const q = under(e);
        m.getCanvas().style.cursor = q ? "pointer" : "";
        setTip(q ? { x: e.point.x, y: e.point.y, title: `${q.mag.toFixed(1)}, ${q.place || "unnamed place"}` } : null);
      });
    });
    m.on("mouseout", () => setTip(null));
    m.on("movestart", () => setTip(null));
    map.current = m;
    return () => { cancelAnimationFrame(waiting); map.current = drawn.current = null; setReady(false); m.remove(); };
  }, [stations, times, head]);

  const put = (id: string, data: Parameters<maplibregl.GeoJSONSource["setData"]>[0]) => (map.current?.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data);

  useEffect(() => { if (ready) put("towns", features(towns.slice(0, 3500).map((t) => ({ at: t, props: { name: t.name, population: t.population } })))); }, [ready, towns]);
  useEffect(() => { if (ready && layers.past) put("past", features(past.map((q) => ({ at: q, props: { id: q.id, mag: q.mag } })))); }, [ready, past, layers.past]);
  useEffect(() => { if (ready) put("recent", features(recent.map((q) => ({ at: q, props: { id: q.id, mag: q.mag } })))); }, [ready, recent]);
  useEffect(() => { if (ready) put("place", place ? features([{ at: place }]) : EMPTY); }, [ready, place]);
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !drawn.current) return;
    for (const id of ["plates", "past"] as const) m.setLayoutProperty(id, "visibility", layers[id] ? "visible" : "none");
    m.setLayoutProperty("levels", "visibility", layers.shaking ? "visible" : "none");
    drawn.current.waves.shaking = layers.shaking;
    drawn.current.stations.visible = layers.stations;
    m.triggerRepaint();
  }, [ready, layers]);

  // A new earthquake: one upload to the graphics card, a few labels, and a flight there.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !drawn.current) return;
    const { waves, stations: dots } = drawn.current;
    dots.show(picked);
    put("source", picked ? features([{ at: picked }]) : EMPTY);
    if (!picked) { waves.show(null, 0); put("levels", EMPTY); return; }
    const out = (mmi: number) => shakingReach(mmi, picked.mag, picked.depth, times.reach);
    waves.show(picked, out(1.5));
    const words = [3, 4, 5, 6, 7, 8, 9].flatMap((level) => {
      const [far, near] = [out(level - 0.5), out(level + 0.5)];
      if (far < 4) return [];
      const [lon, lat] = destination(picked, near ? (far + near) / 2 : far * 0.62, 0.9);
      return [{ at: { lat, lon }, props: { word: shakingWord(level) } }];
    });
    put("levels", features(words));

    // Name each wave where it is, so the race between them needs no legend.
    waves.onFrame = (p, s) => {
      const near = kmPerPixel(m);
      const show = (tag: HTMLSpanElement | null, km: number, bearing: number) => {
        if (!tag) return;
        const [lon, lat] = destination(picked, km, bearing);
        const seen = km > 34 * near && distanceKm({ lat: m.getCenter().lat, lon: m.getCenter().lng }, { lon, lat }) < 7500;
        tag.style.opacity = seen ? "1" : "0";
        if (!seen) return;
        const { x, y } = m.project([lon, lat]);
        tag.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
      };
      // Below the middle on a phone, where the sides are out of view first.
      const narrow = m.getContainer().clientWidth < 700;
      show(tagP.current, p, narrow ? 3.4 : 2.5);
      show(tagS.current, s, narrow ? 2.9 : 2.15);
    };
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const felt = Math.max(Math.min(650, out(FELT) * 0.4), picked.depth, 60);
    const [w, h] = [m.getContainer().clientWidth, m.getContainer().clientHeight];
    const wide = w > 700;
    // Close enough to see the first waves race each other; the largest are felt too far away to fit.
    const room = Math.min(wide ? w - 320 : w, h) * (wide ? 0.36 : 0.28);
    const zoom = Math.log2((40075 * Math.cos((picked.lat * Math.PI) / 180) * room) / (512 * felt));
    m.flyTo({ center: [picked.lon, picked.lat], zoom: Math.min(6, Math.max(2.4, zoom)), padding: { left: wide ? 320 : 0, top: 0, right: 0, bottom: 0 }, curve: 1.3, duration: still ? 0 : 2200 });
  }, [ready, picked, times]);

  // The layers keep themselves moving; this wakes them after a change of time or speed.
  useEffect(() => head.subscribe(() => map.current?.triggerRepaint()), [head]);

  return (
    <div className="map" role="group" aria-label="Globe with earthquakes, shaking, seismic stations and plate boundaries">
      <div ref={box} className="map__base" />
      <div className="tags" aria-hidden="true"><span ref={tagP} className="tag tag--p">P-wave</span><span ref={tagS} className="tag tag--s">S-wave</span></div>
      {failed && <p className="map__failed">The map needs WebGL, which this browser has turned off. The lists and countdowns still work.</p>}
      {tip && <div className="tip" style={{ transform: `translate(${tip.x + 14}px, ${tip.y + 14}px)` }}><strong>{tip.title}</strong><span>Click to play it</span></div>}
    </div>
  );
}
