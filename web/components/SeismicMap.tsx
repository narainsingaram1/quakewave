"use client";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { fit, useFrames } from "@/lib/hooks";
import type { Place } from "@/lib/place";
import type { QuakeRecord, Session } from "@/lib/session";
import { color, face } from "@/lib/theme";
import { destination, type TravelTimes } from "@/lib/traveltime";
import type { City, Site } from "@/lib/types";

if (typeof window !== "undefined") maplibregl.setWorkerUrl(`${window.location.origin}/map/worker/maplibre-gl-worker.mjs`);

const HOME: [[number, number], [number, number]] = [[-119.95, 32.5], [-115.2, 36.35]];
// Which side of its dot each label sits on, so neighbours do not collide.
const LABEL_LEFT = new Set(["los-angeles", "ridgecrest"]);

/** The base map every page shares. */
export function mapStyle(): maplibregl.StyleSpecification {
  const line = (id: string, paint: maplibregl.LineLayerSpecification["paint"]): maplibregl.LineLayerSpecification => ({
    id, type: "line", source: id, layout: { "line-join": "round", "line-cap": "round" }, paint,
  });
  const file = (name: string) => ({ type: "geojson" as const, data: `/map/${name}.json` });
  return {
    version: 8,
    sources: {
      terrain: { type: "raster-dem", tiles: [`${window.location.origin}/map/terrain/{z}/{x}/{y}.png`], encoding: "terrarium", tileSize: 256, minzoom: 5, maxzoom: 8, bounds: [-122.6, 31.2, -112.9, 38.2] },
      sea: file("sea"), roads: file("roads"), faults: file("faults"), borders: file("borders"),
    },
    layers: [
      { id: "ground", type: "background", paint: { "background-color": color.land } },
      { id: "relief", type: "hillshade", source: "terrain", paint: { "hillshade-exaggeration": 0.55, "hillshade-shadow-color": "#5e6d6a", "hillshade-highlight-color": "#fffef6", "hillshade-accent-color": "#a3a38f", "hillshade-illumination-direction": 315 } },
      { id: "sea", type: "fill", source: "sea", paint: { "fill-color": color.sea, "fill-opacity": 0.86 } },
      line("faults", { "line-color": color.fault, "line-width": 0.9, "line-opacity": 0.5 }),
      line("roads", { "line-color": color.road, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.7, 9, 2], "line-opacity": 0.75 }),
      line("borders", { "line-color": color.ink3, "line-width": 1, "line-dasharray": [4, 3], "line-opacity": 0.7 }),
    ],
  };
}

interface Hover { x: number; y: number; site: Site }

export function SeismicMap({ session, cities, times, place }: { session: Session; cities: City[]; times: TravelTimes; place: Place | null }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!box.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({
        container: box.current, style: mapStyle(), bounds: HOME, fitBoundsOptions: { padding: padding(box.current) },
        minZoom: 4.6, maxZoom: 10, maxBounds: [[-126, 28.8], [-109.5, 40.2]], attributionControl: false,
        dragRotate: false, pitchWithRotate: false, touchPitch: false,
      });
    } catch {
      setFailed(true); // no WebGL: the sign and the lists still work
      return;
    }
    m.touchZoomRotate.disableRotation();
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Terrain: Mapzen, USGS. Roads: Natural Earth. Faults: GEM (CC BY-SA)." }), "bottom-right");
    // Start with the credits folded away; the button opens them.
    m.once("load", () => box.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show"));
    m.on("mousemove", (e) => {
      let best: Hover | null = null;
      let near = 14;
      for (const site of session.stations) {
        const p = m.project([site.lon, site.lat]);
        const d = Math.hypot(p.x - e.point.x, p.y - e.point.y);
        if (d < near) [best, near] = [{ x: p.x, y: p.y, site }, d];
      }
      setHover(best);
    });
    m.on("mouseout", () => setHover(null));
    m.on("movestart", () => setHover(null));
    map.current = m;
    return () => {
      map.current = null;
      m.remove();
    };
  }, [session]);

  const draw = useCallback(() => {
    const m = map.current;
    const f = canvas.current && fit(canvas.current);
    if (!m || !f) return;
    // The map can miss its cue to repaint when tiles arrive, so nudge it
    // until everything is on screen.
    if (!m.loaded()) m.triggerRepaint();
    const { ctx } = f;
    const now = session.now();
    const quake = session.main();
    if (quake) waves(ctx, m, quake, now, times);
    stations(ctx, m, session, now);
    if (quake) epicenter(ctx, m, quake);
    labels(ctx, m, cities);
    if (place) {
      const { x, y } = m.project([place.lon, place.lat]);
      placeMark(ctx, x, y);
    }
  }, [session, cities, times, place]);
  useFrames(draw);

  return (
    <div className="map" role="group" aria-label="Map of Southern California with stations and earthquake waves">
      <div ref={box} className="map__base" />
      <canvas ref={canvas} className="map__overlay" aria-hidden="true" />
      {failed && <p className="map__failed">The map needs WebGL, which this browser has turned off. The countdowns and station list still work.</p>}
      {hover && <StationTip hover={hover} session={session} />}
    </div>
  );
}

/** Keep the coast clear of the sign on wide screens. */
function padding(el: HTMLElement) {
  return el.clientWidth > 900 ? { top: 24, bottom: 24, left: 330, right: 96 } : 16;
}

function StationTip({ hover, session }: { hover: Hover; session: Session }) {
  const { site } = hover;
  const pick = session.picksAt(site.id);
  const health = session.health.get(site.id);
  return (
    <div className="tip" style={{ transform: `translate(${hover.x + 12}px, ${hover.y - 12}px)` }}>
      <strong>{site.id.replace("CI.", "")}</strong>
      <span>{offline(session, site.id) ? `Offline${health?.reason ? `: ${health.reason}` : ""}` : pick?.S ? "S-wave detected" : pick?.P ? "P-wave detected" : "Listening"}</span>
    </div>
  );
}

export function offline(session: Session, id: string): boolean {
  return session.run?.dropped.includes(id) || session.health.get(id)?.ok === false;
}

function ring(ctx: CanvasRenderingContext2D, m: maplibregl.Map, q: QuakeRecord, km: number): { x: number; y: number } {
  ctx.beginPath();
  let top = { x: 0, y: Infinity };
  for (let i = 0; i <= 90; i++) {
    const p = m.project(destination(q, km, (i / 90) * 2 * Math.PI));
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
    if (p.y < top.y) top = p;
  }
  ctx.closePath();
  return top;
}

function waves(ctx: CanvasRenderingContext2D, m: maplibregl.Map, q: QuakeRecord, now: number, times: TravelTimes): void {
  if (q.state === "cancelled") return;
  const age = (now - q.origin) / 1000;
  const fade = Math.max(0, Math.min(1, (110 - age) / 20));
  if (age <= 0 || fade === 0) return;
  ctx.save();
  ctx.globalAlpha = fade;
  const s = times.radius(age, q.depth, "S");
  const p = times.radius(age, q.depth, "P");
  if (s > 0) {
    const at = ring(ctx, m, q, s);
    ctx.fillStyle = "rgba(200, 55, 27, 0.13)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = color.s;
    ctx.lineWidth = 4;
    ctx.stroke();
    if (s > 25) tag(ctx, at, "S-wave", color.s);
  }
  if (p > 0 && p < 595) {
    const at = ring(ctx, m, q, p);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.6)";
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = color.p;
    ctx.lineWidth = 2;
    ctx.setLineDash([9, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (p > 25) tag(ctx, at, "P-wave", color.p);
  }
  ctx.restore();
}

function tag(ctx: CanvasRenderingContext2D, at: { x: number; y: number }, text: string, fill: string): void {
  if (at.y < 12) return;
  ctx.font = `600 12px ${face}`;
  const w = ctx.measureText(text).width + 12;
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(at.x - w / 2, at.y - 10, w, 20, 3);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, at.x, at.y + 0.5);
}

// Triangles are the seismologist's symbol for a station. State changes the
// shape as well as the color: open, filled, filled with a bar, or crossed out.
function stations(ctx: CanvasRenderingContext2D, m: maplibregl.Map, session: Session, now: number): void {
  const zoom = Math.max(0.85, Math.min(1.7, 0.85 + (m.getZoom() - 5.5) * 0.25));
  for (const site of session.stations) {
    const { x, y } = m.project([site.lon, site.lat]);
    const r = 5 * zoom;
    if (offline(session, site.id)) {
      ctx.strokeStyle = color.ink3;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x - r * 0.65, y - r * 0.65);
      ctx.lineTo(x + r * 0.65, y + r * 0.65);
      ctx.moveTo(x + r * 0.65, y - r * 0.65);
      ctx.lineTo(x - r * 0.65, y + r * 0.65);
      ctx.stroke();
      continue;
    }
    const pick = session.picksAt(site.id);
    const newest = pick?.S ?? pick?.P;
    const age = newest ? (now - newest.t) / 1000 : Infinity;
    const pop = age < 1.2 ? 1 + 0.9 * (1 - Math.max(0, age) / 1.2) : 1;
    const k = r * pop;
    ctx.beginPath();
    ctx.moveTo(x, y - k);
    ctx.lineTo(x + k * 0.95, y + k * 0.7);
    ctx.lineTo(x - k * 0.95, y + k * 0.7);
    ctx.closePath();
    ctx.fillStyle = pick?.S ? color.s : pick?.P ? color.p : color.panel;
    ctx.strokeStyle = newest ? "#fff" : color.ink;
    ctx.lineWidth = newest ? 1 : 1.2;
    ctx.fill();
    ctx.stroke();
    if (pick?.S) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x - k * 0.42, y + k * 0.22);
      ctx.lineTo(x + k * 0.42, y + k * 0.22);
      ctx.stroke();
    }
  }
}

function epicenter(ctx: CanvasRenderingContext2D, m: maplibregl.Map, q: QuakeRecord): void {
  if (q.errorKm > 3) {
    ring(ctx, m, q, q.errorKm);
    ctx.strokeStyle = color.ink;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  const { x, y } = m.project([q.lon, q.lat]);
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const r = i % 2 ? 5 : 12;
    ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
  }
  ctx.closePath();
  ctx.fillStyle = q.state === "candidate" ? "#fff" : color.ink;
  ctx.strokeStyle = q.state === "candidate" ? color.ink : "#fff";
  ctx.lineWidth = 1.6;
  ctx.fill();
  ctx.stroke();
}

function labels(ctx: CanvasRenderingContext2D, m: maplibregl.Map, cities: City[]): void {
  ctx.textBaseline = "middle";
  for (const c of cities) {
    const { x, y } = m.project([c.lon, c.lat]);
    const big = c.population > 1_000_000;
    ctx.fillStyle = color.ink;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.rect(x - 3.5, y - 3.5, 7, 7);
    ctx.stroke();
    ctx.fill();
    const left = LABEL_LEFT.has(c.id);
    ctx.textAlign = left ? "right" : "left";
    ctx.font = `${big ? 700 : 600} ${big ? 16 : 14}px ${face}`;
    ctx.lineWidth = 3.5;
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(247, 246, 238, 0.92)";
    ctx.strokeText(c.name, x + (left ? -9 : 9), y);
    ctx.fillText(c.name, x + (left ? -9 : 9), y);
  }
}

/** The marker for the visitor's place, the same on every map. */
export function placeMark(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, 2 * Math.PI);
  ctx.fillStyle = color.caution;
  ctx.strokeStyle = color.ink;
  ctx.lineWidth = 3;
  ctx.fill();
  ctx.stroke();
}
