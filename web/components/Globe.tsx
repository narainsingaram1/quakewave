"use client";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { memo, useEffect, useRef, useState } from "react";
import type * as GeoJSON from "geojson";
import { KINDS, type Asset, type Group, type Hit, type Needs } from "@/lib/impact";
import { addPins, CALM_LAYERS, fill, layShakeMap, markPin, NEAR, PIN_LAYERS, setCalm, setPins, showGroups } from "@/lib/pins";
import type { Place } from "@/lib/place";
import type { Shock } from "@/lib/play";
import type { Playhead } from "@/lib/playhead";
import type { Aftershock } from "@/lib/aftershocks";
import { estimate, faultLength, faultLine, LINE_FROM } from "@/lib/rupture";
import { shakingReach, shakingWord } from "@/lib/shaking";
import { color, night } from "@/lib/theme";
import { destination, distanceKm } from "@/lib/traveltime";
import { frameTime, kmPerPixel, PeopleLayer, StationLayer, WaveLayer } from "@/lib/waves";
import type { Point, Town, WorldTimes } from "@/lib/world";
import { cellsNear, placesNear, worldPlaces, type ImpactState } from "@/lib/useImpact";
import { AssetCard } from "./AssetCard";
import "./SeismicMap"; // sets where the map's worker is

export interface Layers { shaking: boolean; stations: boolean; plates: boolean; people: boolean }
/** Aftershocks to draw: the zone they are expected in, and those up to a day. */
export interface After { zone: number; list: Aftershock[]; day: number }

const features = (list: { at: Point; props?: Record<string, unknown> }[]) => ({
  type: "FeatureCollection" as const,
  features: list.map((f) => ({ type: "Feature" as const, properties: f.props ?? {}, geometry: { type: "Point" as const, coordinates: [f.at.lon, f.at.lat] } })),
});
/** Fainter with age, over the week. */
const freshness = (q: Shock) => (q.time ? Math.max(0.25, 1 - (Date.now() - q.time) / (8 * 864e5)) : 1);
const EMPTY = { type: "FeatureCollection" as const, features: [] };
const size = (k: number): maplibregl.ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 1, ["max", 2, ["*", k, ["-", ["get", "mag"], 2]]], 7, ["max", 4, ["*", k * 2.4, ["-", ["get", "mag"], 2]]]];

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
      past: blank(), recent: blank(), fault: blank(), zone: blank(), after: blank(), towns: blank(), levels: blank(), source: blank(), place: blank(),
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
      { id: "recent", type: "circle", source: "recent", paint: { "circle-radius": size(1.8), "circle-color": night.live, "circle-opacity": ["*", 0.4, ["get", "fresh"]], "circle-stroke-color": night.live, "circle-stroke-width": 1.4, "circle-stroke-opacity": ["get", "fresh"] } },
      { id: "zone", type: "line", source: "zone", paint: { "line-color": night.live, "line-width": 1.5, "line-dasharray": [2, 2], "line-opacity": 0.8 } },
      { id: "fault", type: "line", source: "fault", layout: { "line-cap": "round" }, paint: { "line-color": "#fff", "line-width": 4 } },
      { id: "after", type: "circle", source: "after", paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 3, ["*", 1.6, ["-", ["get", "mag"], 3.6]], 9, ["*", 7, ["-", ["get", "mag"], 3.9]]], "circle-color": night.live, "circle-opacity": 0.45, "circle-stroke-color": night.live, "circle-stroke-width": 1.2 } },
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

/**
 * Draws fewer pixels where the computer cannot keep up. It times the frames
 * while the map is being moved, and steps down once if most of them are late.
 */
function keepUp(m: maplibregl.Map): void {
  let [last, frames, sum] = [0, 0, 0];
  m.on("render", () => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    if (!m.isMoving() || gap > 250) return;
    frames++;
    sum += gap;
  });
  m.on("moveend", () => {
    if (frames < 45) return;
    const late = sum / frames > Math.max(13, frameTime() * 1.6);
    frames = sum = 0;
    const ratio = m.getPixelRatio();
    // After the move, since changing size ends it.
    if (late && ratio > 1.25) setTimeout(() => { if (!m.isMoving()) m.setPixelRatio(ratio > 1.5 ? 1.5 : 1.25); });
  });
}

/** The whole world on a globe: live and past earthquakes, stations, shaking and moving waves. */
export const Globe = memo(function Globe({ stations, towns, past, recent, times, picked, head, layers, place, onPick, impact, groups, needs, selected, onSelect, onPlace, after, newest, onHere }: {
  stations: number[]; towns: Town[]; past: Shock[]; recent: Shock[]; times: WorldTimes;
  picked: Shock | null; head: Playhead; layers: Layers; place: Place | null; onPick: (q: Shock) => void;
  impact: ImpactState; groups: Set<Group>; needs: Needs; selected: Hit | null; onSelect: (h: Hit | null) => void;
  /** Set while choosing where a scenario begins. */
  onPlace: ((p: Point) => void) | null;
  after: After | null;
  /** Start a simulated earthquake at a place. */
  onHere: (p: Point) => void;
  /** The latest live earthquake, marked with a pulse. */
  newest: Shock | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tagP = useRef<HTMLSpanElement>(null);
  const tagS = useRef<HTMLSpanElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const drawn = useRef<{ waves: WaveLayer; stations: StationLayer; people: PeopleLayer } | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number; title: string; text: string } | null>(null);
  const hits = impact.impact?.hits ?? null;
  const calm = useRef<Asset[]>([]);
  const around = useRef<{ list: Asset[]; km: number }>({ list: [], km: 20000 }); // the same, before those the earthquake reaches are taken out
  const any = picked !== null;
  const shaking = impact.shaking;
  const latest = useRef({ past, recent, onPick, hits, onSelect, onPlace, picked, shaking });
  latest.current = { past, recent, onPick, hits, onSelect, onPlace, picked, shaking };
  const card = useRef<HTMLDivElement>(null);
  const flown = useRef<string | null>(null);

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
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Earthquakes: USGS. Terrain: Mapzen, USGS, GEBCO. Coast and cities: Natural Earth. Lifelines: OpenStreetMap contributors (ODbL). People: Kontur (CC BY 4.0). Plates: Bird 2003, Ahlenius (ODC-By)." }), "bottom-right");
    const put = (id: string, data: Parameters<maplibregl.GeoJSONSource["setData"]>[0]) => (m.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data);
    const land = fetch("/data/world/land.json").then((r) => r.json() as Promise<Land>);
    land.catch(() => {}); // the relief still shows where the land is
    m.once("load", () => {
      box.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      const waves = new WaveLayer(times, head);
      const dots = new StationLayer(stations, times, head);
      const people = new PeopleLayer(NEAR);
      m.addLayer(waves, "coast");
      m.addLayer(people, "waves");
      m.addLayer(dots, "past");
      addPins(m);
      drawn.current = { waves, stations: dots, people };
      keepUp(m);
      void land.then((l) => { put("land", l); put("coast", coast(l)); }, () => {});
      setReady(true);
    });
    const LAYERS = ["recent", "past", ...PIN_LAYERS, ...CALM_LAYERS];
    const under = (e: maplibregl.MapMouseEvent): { quake?: Shock; hit?: Hit } => {
      const { x, y } = e.point;
      const now = latest.current;
      for (const f of m.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: LAYERS })) {
        if (PIN_LAYERS.includes(f.layer.id)) {
          const hit = now.hits?.[f.id as number];
          if (hit) return { hit };
        } else if (CALM_LAYERS.includes(f.layer.id)) {
          const a = calm.current[f.id as number];
          const q = now.picked;
          if (!a) continue;
          if (!q) return { hit: { ...a, id: -1, km: 1e5, mmi: 1, s: 0, warning: null, verdict: "calm" } };
          const at = a.line ? { lat: e.lngLat.lat, lon: e.lngLat.lng } : { lat: a.lat, lon: a.lon };
          const km = distanceKm(q, at);
          return { hit: { ...a, ...at, id: -1, km, mmi: now.shaking ? now.shaking(at, km) : 1, s: times.s(km, q.depth), warning: null, verdict: "calm" } };
        } else {
          const id = f.properties["id"] as string;
          const quake = now.recent.find((q) => q.id === id) ?? now.past.find((q) => q.id === id);
          if (quake) return { quake };
        }
      }
      return {};
    };
    const loaded = () => m.getLayer("pins") !== undefined;
    m.on("click", (e) => {
      const now = latest.current;
      if (now.onPlace) { const at = e.lngLat.wrap(); now.onPlace({ lat: at.lat, lon: at.lng }); return; }
      if (!loaded()) return;
      const { quake, hit } = under(e);
      if (quake) now.onPick(quake);
      else now.onSelect(hit ?? null);
    });
    // At most one search per frame, however fast the pointer reports.
    let waiting = 0;
    m.on("mousemove", (e) => {
      if (waiting || m.isMoving() || !loaded()) return;
      waiting = requestAnimationFrame(() => {
        waiting = 0;
        if (latest.current.onPlace) { m.getCanvas().style.cursor = "crosshair"; setTip(null); return; }
        const { quake, hit } = under(e);
        m.getCanvas().style.cursor = quake || hit ? "pointer" : "";
        const at = { x: e.point.x, y: e.point.y };
        setTip(quake ? { ...at, title: `${quake.mag.toFixed(1)}, ${quake.place || "unnamed place"}`, text: "Click to play it" }
          : hit ? { ...at, title: hit.name || KINDS[hit.kind].one, text: `${shakingWord(hit.mmi)} shaking` } : null);
      });
    });
    m.on("mouseout", () => setTip(null));
    m.on("movestart", () => setTip(null));
    map.current = m;
    return () => { cancelAnimationFrame(waiting); map.current = drawn.current = null; setReady(false); m.remove(); };
  }, [stations, times, head]);

  const put = (id: string, data: Parameters<maplibregl.GeoJSONSource["setData"]>[0]) => (map.current?.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data);

  useEffect(() => { if (ready) put("towns", features(towns.slice(0, 3500).map((t) => ({ at: t, props: { name: t.name, population: t.population } })))); }, [ready, towns]);
  /** Shapes for one layer or more, hidden while there are none. */
  const draw = (id: string, data: GeoJSON.GeoJSON | null, on = [id]) => { if (map.current) fill(map.current, id, data ?? EMPTY, on, !data); };
  useEffect(() => { if (ready) draw("past", past.length ? features(past.map((q) => ({ at: q, props: { id: q.id, mag: q.mag } }))) : null); }, [ready, past]);
  useEffect(() => { if (ready) draw("recent", recent.length ? features(recent.map((q) => ({ at: q, props: { id: q.id, mag: q.mag, fresh: freshness(q) } }))) : null); }, [ready, recent]);
  useEffect(() => { if (ready) draw("place", place ? features([{ at: place }]) : null); }, [ready, place]);
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !drawn.current) return;
    m.setLayoutProperty("plates", "visibility", layers.plates ? "visible" : "none");
    // The estimate is drawn as rings; a ShakeMap replaces it with what USGS mapped.
    const mapped = impact.map !== null;
    m.setLayoutProperty("levels", "visibility", layers.shaking && !mapped && any ? "visible" : "none");
    m.setLayoutProperty("shakemap", "visibility", layers.shaking && mapped ? "visible" : "none");
    m.setLayoutProperty("people-world", "visibility", layers.people ? "visible" : "none");
    drawn.current.people.visible = layers.people;
    drawn.current.waves.shaking = layers.shaking && !mapped;
    drawn.current.stations.visible = layers.stations;
    m.triggerRepaint();
  }, [ready, layers, impact.map, any]);
  useEffect(() => {
    const m = map.current;
    if (!ready || !impact.map || !m) return;
    let live = true;
    layShakeMap(m, impact.map, () => live && map.current === m).catch(() => {});
    return () => { live = false; };
  }, [ready, impact.map]);
  // While a new result is being worked out, the last one stays, so that nothing flickers.
  useEffect(() => { if (ready && map.current && (hits || !picked)) setPins(map.current, hits ?? [], impact.impact?.far ?? 0); }, [ready, hits, picked]);
  useEffect(() => { if (ready && map.current) showGroups(map.current, groups); }, [ready, groups]);

  const drawCalm = (m: maplibregl.Map) => {
    const reached = new Set(latest.current.hits?.map((h) => h.osm));
    calm.current = reached.size ? around.current.list.filter((a) => !reached.has(a.osm)) : around.current.list;
    setCalm(m, calm.current, around.current.km);
  };
  // Wherever the map stops, fill in what is there: a thin sample of the world from afar, everything from close up.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    let [turn, shown] = [0, ""];
    const look = async () => {
      const mine = ++turn;
      const near = m.getZoom() >= NEAR;
      const c = m.getCenter().wrap();
      const at = { lat: c.lat, lon: c.lng };
      const box = m.getContainer();
      const km = Math.min(1500, (Math.hypot(box.clientWidth, box.clientHeight) / 2) * kmPerPixel(m) * 1.15);
      // Small moves stay inside what is already drawn.
      const key = near ? `${Math.round((at.lat * 111) / (km * 0.3))},${Math.round((at.lon * 111) / (km * 0.3))},${Math.round(m.getZoom())}` : "world";
      if (key === shown) return;
      const [found, cells] = await Promise.all([near ? placesNear(at, km * 1.3) : worldPlaces(), near && layers.people ? cellsNear(at, km * 1.3) : null]);
      if (mine !== turn || map.current !== m) return;
      shown = key;
      around.current = near ? { list: found.filter((a) => distanceKm(at, a) < km * 1.3), km: km * 1.3 } : { list: found, km: 20000 };
      drawCalm(m);
      if (cells) drawn.current?.people.show(cells);
    };
    const go = () => { look().catch(() => { shown = ""; }); }; // a tile that failed is tried again on the next move
    go();
    m.on("moveend", go);
    return () => { turn = -1; m.off("moveend", go); };
  }, [ready, layers.people]);
  // Places the earthquake reaches leave this layer. The colored pins already cover them, so it can wait until a slider rests.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const id = setTimeout(() => { if (map.current === m) drawCalm(m); }, 300);
    return () => clearTimeout(id);
  }, [ready, hits]);

  // The card follows its place as the map moves, without rendering React.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    markPin(m, selected?.id ?? null);
    if (!selected) return;
    const at = { lat: selected.lat, lon: selected.lon };
    const follow = () => {
      const el = card.current;
      if (!el) return;
      const { x, y } = m.project([at.lon, at.lat]);
      const [w, h] = [m.getContainer().clientWidth, m.getContainer().clientHeight];
      const [cw, ch] = [el.offsetWidth, el.offsetHeight];
      const c = m.getCenter();
      const hidden = distanceKm({ lat: c.lat, lon: c.lng }, at) > 8500 || x < -40 || y < -40 || x > w + 40 || y > h + 40;
      el.style.visibility = hidden ? "hidden" : "visible";
      // Beside the place, or below it on a phone.
      const narrow = w < 700;
      const left = Math.min(w - cw - 8, Math.max(8, narrow ? x - cw / 2 : x + cw + 24 < w ? x + 18 : x - cw - 18));
      const top = Math.min(h - ch - 8, Math.max(8, narrow ? (y + ch + 28 < h ? y + 20 : y - ch - 20) : y - ch / 2));
      el.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
    };
    follow();
    m.on("move", follow);
    m.on("resize", follow);
    return () => { m.off("move", follow); m.off("resize", follow); };
  }, [ready, selected]);
  // Come closer when a place is chosen from the list and is not in view.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !selected) return;
    const { x, y } = m.project([selected.lon, selected.lat]);
    const [w, h] = [m.getContainer().clientWidth, m.getContainer().clientHeight];
    const left = w > 700 ? 330 : 0;
    // On a phone the list is below the map.
    if (box.current && box.current.getBoundingClientRect().bottom < 200) box.current.scrollIntoView({ block: "start" });
    if (m.getZoom() >= 6.5 && x > left && x < w - 20 && y > 60 && y < h - 20) return;
    m.easeTo({ center: [selected.lon, selected.lat], zoom: Math.max(m.getZoom(), 7.5), duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1100 });
  }, [ready, selected?.osm, selected?.lat, selected?.lon]);

  // A new earthquake: one upload to the graphics card, a few labels, and a flight there.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !drawn.current) return;
    const { waves, stations: dots } = drawn.current;
    dots.show(picked);
    draw("source", picked ? features([{ at: picked }]) : null, ["source", "source-ring"]);
    if (!picked) {
      waves.show(null, 0);
      waves.onFrame = null;
      for (const t of [tagP.current, tagS.current]) if (t) t.style.opacity = "0";
      put("levels", EMPTY);
      draw("fault", null);
      flown.current = null;
      return;
    }
    const line = faultLine(picked);
    draw("fault", line.length ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: line } } : null);
    const out = (mmi: number) => shakingReach(mmi, picked.mag, picked.depth, times.reach);
    const long = line.length ? faultLength(picked.mag) / 2 : 0;
    waves.show(picked, Math.min(times.reach, out(1.5) + long));
    const shake = estimate(picked);
    // How far a level reaches in the direction of the labels, whatever the shape.
    const side = (mmi: number) => { let [lo, hi] = [0, Math.min(times.reach, out(mmi) + long + 60)]; const at = (km: number) => { const [lon, lat] = destination(picked, km, 0.9); return shake({ lat, lon }, km); }; if (at(0) < mmi) return 0; while (hi - lo > 1) { const mid = (lo + hi) / 2; if (at(mid) >= mmi) lo = mid; else hi = mid; } return lo; };
    const words = [3, 4, 5, 6, 7, 8, 9].flatMap((level) => {
      const [far, near] = [side(level - 0.5), side(level + 0.5)];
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
    // While someone is setting up an earthquake, the map only moves if it began out of sight.
    if (picked.draft && flown.current) {
      const { x, y } = m.project([picked.lon, picked.lat]);
      const c = m.getCenter();
      if (distanceKm({ lat: c.lat, lon: c.lng }, picked) < 6000 && x > 0 && y > 0 && x < m.getContainer().clientWidth && y < m.getContainer().clientHeight) return;
    }
    flown.current = picked.id;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const felt = Math.max(Math.min(650, out(5.5) * 1.3 + long * 0.6), picked.depth, 60);
    const [w, h] = [m.getContainer().clientWidth, m.getContainer().clientHeight];
    const wide = w > 700 && !picked.draft;
    // Fit the strong shaking, where people and lifelines are at stake.
    const room = Math.min(wide ? w - 320 : w, h) * (wide ? 0.36 : 0.28);
    const zoom = Math.log2((40075 * Math.cos((picked.lat * Math.PI) / 180) * room) / (512 * felt));
    m.flyTo({ center: [picked.lon, picked.lat], zoom: Math.min(7, Math.max(2.4, zoom)), padding: { left: wide ? 320 : 0, top: 0, right: 0, bottom: 0 }, curve: 1.3, duration: still ? 0 : 2200 });
  }, [ready, picked, times]);

  // Aftershocks: the zone and all of them once, then only the day moves.
  const [zone, list] = [after?.zone ?? 0, after?.list ?? null];
  useEffect(() => {
    if (!ready) return;
    draw("zone", picked && zone ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: Array.from({ length: 97 }, (_, i) => destination(picked, zone, (i / 48) * Math.PI)) } } : null);
    draw("after", list?.length ? features(list.map((a) => ({ at: a, props: { mag: a.mag, day: a.day } }))) : null);
  }, [ready, picked, zone, list]);
  // Bring the zone into view when the aftershocks are opened.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m || !picked || !zone) return;
    const size = Math.min(m.getContainer().clientWidth, m.getContainer().clientHeight);
    const zoom = Math.log2((40075 * Math.cos((picked.lat * Math.PI) / 180) * size * 0.4) / (512 * zone));
    m.easeTo({ center: [picked.lon, picked.lat], zoom: Math.min(9, Math.max(2, zoom)), padding: { left: 0, top: 0, right: 0, bottom: 0 }, duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1000 });
  }, [ready, picked, zone]);
  const day = after?.day ?? 0;
  useEffect(() => { if (ready) map.current?.setFilter("after", ["<=", ["get", "day"], day]); }, [ready, day]);
  // One small element moved by the browser's compositor, so the pulse costs no map redraws.
  // It rests after half a minute, so that an open page nobody touches uses no power, and starts again with the map.
  useEffect(() => {
    if (!ready || !map.current || !newest) return;
    const el = document.createElement("div");
    el.className = "pulse";
    const mark = new maplibregl.Marker({ element: el, opacityWhenCovered: "0" }).setLngLat([newest.lon, newest.lat]).addTo(map.current);
    const m = map.current;
    const again = () => { for (const a of el.getAnimations({ subtree: true })) a.play(); };
    m.on("moveend", again);
    return () => { m.off("moveend", again); mark.remove(); };
  }, [ready, newest]);

  // The layers keep themselves moving; this wakes them after a change of time or speed.
  useEffect(() => head.subscribe(() => map.current?.triggerRepaint()), [head]);

  return (
    <div className="map" role="group" aria-label="Globe with earthquakes, shaking, seismic stations and plate boundaries">
      <div ref={box} className="map__base" />
      <div className="tags" aria-hidden="true"><span ref={tagP} className="tag tag--p">P-wave</span><span ref={tagS} className="tag tag--s">S-wave</span></div>
      {failed && <p className="map__failed">The map needs WebGL, which this browser has turned off. The lists and countdowns still work.</p>}
      {tip && <div className="tip" style={{ transform: `translate(${tip.x + 14}px, ${tip.y + 14}px)` }}><strong>{tip.title}</strong><span>{tip.text}</span></div>}
      {selected && <div ref={card} className="card__at"><AssetCard hit={selected} needs={needs} head={head} quake={picked} onHere={onHere} onClose={() => onSelect(null)} /></div>}
    </div>
  );
});
