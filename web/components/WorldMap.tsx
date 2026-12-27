"use client";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { ago } from "@/lib/format";
import { fit } from "@/lib/hooks";
import type { Place } from "@/lib/place";
import type { Recent } from "@/lib/recent";
import { shakingWord } from "@/lib/shaking";
import { color, face } from "@/lib/theme";
import { destination, distanceKm } from "@/lib/traveltime";
import { ALERT_OVERHEAD, SPARSE_KM, type Forecast, type Point, type Stations, type Town, type WorldTimes } from "@/lib/world";
import { placeMark } from "./SeismicMap";

/** Seconds of warning, from none to plenty. The first color is not a green on purpose. */
export const BANDS = [
  { from: -Infinity, fill: [200, 55, 27, 0.5], label: "None" },
  { from: 1, fill: [222, 236, 205, 0.8], label: "Under 10 s" },
  { from: 10, fill: [150, 200, 165, 0.8], label: "10 to 20 s" },
  { from: 20, fill: [74, 153, 122, 0.8], label: "20 to 40 s" },
  { from: 40, fill: [0, 96, 74, 0.8], label: "Over 40 s" },
] as const;
export const NO_NETWORK = [120, 124, 122, 0.45] as const;

const CELL = 4; // CSS pixels per computed point
const SHADE_KM = 800; // farther sources rarely shake a place hard
const SHADE_DEPTH = 10;

interface Hover { x: number; y: number; title: string; text: string }
interface Props {
  place: Place | null; stations: Stations; times: WorldTimes; past: Forecast[]; recent: Recent[]; towns: Town[];
  focus: string | null; onPick: (p: Point) => void;
}

export const key = (f: Forecast): string => `${f.quake.year}${f.quake.lat}${f.quake.lon}${f.quake.mag}`;
export const seconds = (s: number | null): string => (s === null ? "too few open stations there" : s < 1 ? "no warning" : `${Math.floor(s)} s of warning`);

function style(): maplibregl.StyleSpecification {
  const file = (n: string) => ({ type: "geojson" as const, data: `/data/world/${n}.json` });
  return {
    version: 8,
    sources: { land: file("land"), borders: file("borders") },
    layers: [
      { id: "sea", type: "background", paint: { "background-color": color.sea } },
      { id: "land", type: "fill", source: "land", paint: { "fill-color": color.land } },
      { id: "borders", type: "line", source: "borders", paint: { "line-color": color.ink3, "line-width": 0.8, "line-opacity": 0.6 } },
    ],
  };
}

/** The world, with live earthquakes and, once a place is chosen, the warning it would get. */
export function WorldMap(props: Props) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const [hover, setHover] = useState<Hover | null>(null);
  const [failed, setFailed] = useState(false);

  const draw = useCallback(() => {
    const m = map.current;
    const f = canvas.current && fit(canvas.current);
    if (!m || !f) return;
    const { ctx, w, h } = f;
    const { place, stations, times, past, recent, towns, focus } = latest.current;
    if (place) shade(ctx, m, w, h, place, stations, times);
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    cities(ctx, m, w, h, towns, place);
    for (const o of past) star(ctx, m, o, key(o) === focus);
    const now = Date.now();
    for (const q of [...recent].reverse()) live(ctx, m, q, now, times);
    if (place) {
      const { x, y } = m.project([place.lon, place.lat]);
      placeMark(ctx, x, y);
      text(ctx, place.name, x + 15, y, 700, 15);
    }
  }, []);

  useEffect(() => {
    if (!box.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({
        container: box.current, style: style(), bounds: [[-179, -55], [179.9, 71]], fitBoundsOptions: { padding: 4 },
        minZoom: 0.4, maxZoom: 9, attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false,
        renderWorldCopies: false, 
      });
    } catch {
      setFailed(true); // no WebGL: the search and lists still work
      return;
    }
    m.touchZoomRotate.disableRotation();
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.on("render", draw);
    m.on("mousemove", (e) => setHover(describe(m, e, latest.current)));
    m.on("mouseout", () => setHover(null));
    m.on("click", (e) => latest.current.onPick({ lat: e.lngLat.lat, lon: ((e.lngLat.lng + 540) % 360) - 180 }));
    m.getCanvas().style.cursor = "crosshair";
    map.current = m;
    return () => { map.current = null; m.remove(); };
  }, [draw]);

  const { place, past, recent, focus } = props;
  useEffect(() => draw(), [draw, past, recent, focus]);
  // Go to a new place, unless it is already in view up close.
  useEffect(() => {
    const m = map.current;
    if (!m || !place) return;
    if (m.getZoom() < 3.5 || !m.getBounds().contains([place.lon, place.lat])) {
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      m.easeTo({ center: [place.lon, place.lat], zoom: 5, duration: still ? 0 : 900 });
    }
    draw();
  }, [draw, place]);
  // Waves from a fresh earthquake move, so redraw while there are any.
  useEffect(() => {
    const id = setInterval(() => { if (latest.current.recent.some((q) => Date.now() - q.time < WAVES_MS)) draw(); }, 200);
    return () => clearInterval(id);
  }, [draw]);

  return (
    <div className="map" role="group" aria-label="World map of recent earthquakes and warning times">
      <div ref={box} className="map__base" />
      <canvas ref={canvas} className="map__overlay" aria-hidden="true" />
      {failed && <p className="map__failed">The map needs WebGL, which this browser has turned off. Everything else on this page still works.</p>}
      {hover && (
        <div className="tip" style={{ transform: `translate(${hover.x + 14}px, ${hover.y + 14}px)` }}>
          <strong>{hover.title}</strong>
          <span>{hover.text}</span>
        </div>
      )}
    </div>
  );
}

function describe(m: maplibregl.Map, e: maplibregl.MapMouseEvent, { place, past, recent, stations, times }: Props): Hover | null {
  const { x, y } = e.point;
  const near = (p: Point) => { const at = m.project([p.lon, p.lat]); return Math.hypot(at.x - x, at.y - y) < 11; };
  const r = recent.find(near);
  if (r) return { x, y, title: `${r.mag.toFixed(1)}, ${r.place}`, text: ago(Date.now() - r.time) };
  const o = past.find((f) => near(f.quake));
  if (o) return { x, y, title: `${o.quake.year}, magnitude ${o.quake.mag.toFixed(1)}`, text: `${shakingWord(o.mmi)} shaking, ${seconds(o.warning)}` };
  if (!place) return null;
  const s = field({ lat: e.lngLat.lat, lon: e.lngLat.lng }, place, stations, times, 0.05);
  return s === undefined ? null : { x, y, title: "An earthquake starting here", text: s === null ? "has too few open stations nearby" : `gives you ${seconds(s)}` };
}

const memo = new WeakMap<Stations, Map<string, number>>();
/** Seconds of warning, null without a network, undefined when too far to matter. */
function field(at: Point, place: Point, stations: Stations, times: WorldTimes, step: number): number | null | undefined {
  const km = distanceKm(at, place);
  if (km > SHADE_KM) return undefined;
  let seen = memo.get(stations);
  if (!seen) memo.set(stations, (seen = new Map()));
  const [a, b] = [Math.round(at.lat / step), Math.round(at.lon / step)];
  const k = `${step}/${a}/${b}`;
  let fourth = seen.get(k);
  if (fourth === undefined) {
    if (seen.size > 200_000) seen.clear();
    seen.set(k, (fourth = stations.fourth({ lat: a * step, lon: b * step }, SPARSE_KM)));
  }
  return fourth === Infinity ? null : times.s(km, SHADE_DEPTH) - times.p(fourth, SHADE_DEPTH) - ALERT_OVERHEAD;
}

let layer: HTMLCanvasElement | null = null;
function shade(ctx: CanvasRenderingContext2D, m: maplibregl.Map, w: number, h: number, place: Point, stations: Stations, times: WorldTimes): void {
  layer ??= document.createElement("canvas");
  layer.width = Math.ceil(w / CELL);
  layer.height = Math.ceil(h / CELL);
  const c = layer.getContext("2d");
  if (!c || !layer.width || !layer.height) return;
  const img = c.createImageData(layer.width, layer.height);
  // Without rotation, longitude depends only on x and latitude only on y.
  const lons = Array.from({ length: layer.width }, (_, i) => m.unproject([(i + 0.5) * CELL, 0]).lng);
  const lats = Array.from({ length: layer.height }, (_, j) => m.unproject([0, (j + 0.5) * CELL]).lat);
  // Steps double as the map zooms out, so panning reuses what is worked out.
  const step = 0.05 * 2 ** Math.max(0, Math.ceil(Math.log2(Math.abs(lons[1]! - lons[0]!) / 0.05)));
  for (let j = 0, k = 0; j < lats.length; j++) {
    for (let i = 0; i < lons.length; i++, k += 4) {
      const s = field({ lat: lats[j]!, lon: lons[i]! }, place, stations, times, step);
      if (s === undefined) continue;
      const [r, g, b, a] = s === null ? NO_NETWORK : BANDS.findLast((x) => s >= x.from)!.fill;
      img.data.set([r, g, b, a * 200], k);
    }
  }
  c.putImageData(img, 0, 0);
  ctx.drawImage(layer, 0, 0, layer.width * CELL, layer.height * CELL);
}

/** The largest towns that fit without their names touching. */
function cities(ctx: CanvasRenderingContext2D, m: maplibregl.Map, w: number, h: number, towns: Town[], place: Place | null): void {
  const taken: [number, number][] = place ? [Object.values(m.project([place.lon, place.lat])) as [number, number]] : [];
  const most = m.getZoom() < 3 ? 14 : 26;
  const limit = most + taken.length;
  for (const t of towns) {
    if (taken.length >= limit) break;
    const { x, y } = m.project([t.lon, t.lat]);
    if (x < 5 || y < 10 || x > w - 80 || y > h - 10 || taken.some(([a, b]) => Math.abs(a - x) < 115 && Math.abs(b - y) < 24)) continue;
    taken.push([x, y]);
    ctx.fillStyle = color.ink;
    ctx.fillRect(x - 2, y - 2, 4, 4);
    text(ctx, t.name, x + 6, y, 500, 13);
  }
}

function star(ctx: CanvasRenderingContext2D, m: maplibregl.Map, o: Forecast, focused: boolean): void {
  const { x, y } = m.project([o.quake.lon, o.quake.lat]);
  const size = (o.quake.mag - 4.4) * 3.2 * (focused ? 1.5 : 1);
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const r = i % 2 ? size * 0.45 : size;
    ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
  }
  ctx.closePath();
  ctx.fillStyle = color.ink;
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = focused ? 3 : 1.4;
  ctx.stroke();
  ctx.fill();
}

const WAVES_MS = 12 * 60_000;
/** A recent earthquake, and its waves while they are still crossing the region. */
function live(ctx: CanvasRenderingContext2D, m: maplibregl.Map, q: Recent, now: number, times: WorldTimes): void {
  const { x, y } = m.project([q.lon, q.lat]);
  const age = now - q.time;
  if (age < WAVES_MS) {
    for (const [phase, c] of [["p", color.p], ["s", color.s]] as const) {
      let [lo, hi] = [0, times.reach];
      if (times[phase](hi, q.depth) * 1000 < age || times[phase](0, q.depth) * 1000 > age) continue;
      while (hi - lo > 2) { const mid = (lo + hi) / 2; if (times[phase](mid, q.depth) * 1000 < age) lo = mid; else hi = mid; }
      ctx.beginPath();
      let last = NaN;
      for (let i = 0; i <= 90; i++) {
        const p = m.project(destination(q, lo, (i / 90) * 2 * Math.PI));
        if (i && Math.abs(p.x - last) < 200) ctx.lineTo(p.x, p.y);
        else ctx.moveTo(p.x, p.y);
        last = p.x;
      }
      ctx.strokeStyle = c;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
  ctx.beginPath();
  ctx.arc(x, y, Math.max(3, (q.mag - 1) * 1.9), 0, 2 * Math.PI);
  ctx.fillStyle = "rgba(200, 55, 27, 0.62)";
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.2;
  ctx.fill();
  ctx.stroke();
}

function text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, weight: number, size: number): void {
  ctx.font = `${weight} ${size}px ${face}`;
  ctx.textAlign = "left";
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = "rgba(247, 246, 238, 0.92)";
  ctx.fillStyle = color.ink;
  ctx.strokeText(s, x, y);
  ctx.fillText(s, x, y);
}
