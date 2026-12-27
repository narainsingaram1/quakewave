"use client";
import { useCallback, useMemo, useRef } from "react";
import { fit, useFrames, useSession } from "@/lib/hooks";
import { noiseLevel, type Session } from "@/lib/session";
import { color, face } from "@/lib/theme";
import { distanceKm, type TravelTimes } from "@/lib/traveltime";
import type { City } from "@/lib/types";
import { offline } from "./SeismicMap";

const BEFORE = 8; // seconds shown ahead of the origin
const AFTER = 82;
const LEFT = 44;
const RIGHT = 8;
const TOP = 22;
const BOTTOM = 24;

/**
 * A record section: every trace placed at its distance from the earthquake.
 * The P-wave and S-wave then line up as two slopes, and the gap between them at
 * a city's distance is the warning that city can get.
 */
export function RecordSection({ session, cities, times }: { session: Session; cities: City[]; times: TravelTimes }) {
  useSession(session);
  const canvas = useRef<HTMLCanvasElement>(null);
  const site = useMemo(() => new Map(session.stations.map((s) => [s.id, s])), [session.stations]);

  const draw = useCallback(() => {
    const f = canvas.current && fit(canvas.current);
    if (!f) return;
    const { ctx, w, h } = f;
    const now = session.now();
    const quake = session.main();
    const plotW = w - LEFT - RIGHT;
    const plotH = h - TOP - BOTTOM;
    ctx.font = `500 12px ${face}`;
    ctx.textBaseline = "middle";

    // Which traces, and at what height.
    let rows: { id: string; km: number }[];
    if (quake) {
      rows = [...session.traces.keys()]
        .flatMap((id) => {
          const s = site.get(id);
          return s ? [{ id, km: distanceKm(quake, s) }] : [];
        })
        .filter((r) => r.km < 270)
        .sort((a, b) => a.km - b.km);
      if (rows.length > 30) rows = spread(rows, 26);
    } else {
      const ids = [...session.traces.keys()].sort();
      const step = Math.max(1, ids.length / 22);
      rows = Array.from({ length: Math.min(22, ids.length) }, (_, i) => ({ id: ids[Math.floor(i * step)]!, km: i }));
    }
    const maxKm = quake ? Math.max(120, Math.min(270, (rows.at(-1)?.km ?? 200) + 8)) : Math.max(1, rows.length - 0.5);
    const y = (km: number) => TOP + 8 + (km / maxKm) * (plotH - 12);
    const start = quake ? quake.origin - BEFORE * 1000 : now - 60_000;
    const span = quake ? (BEFORE + AFTER) * 1000 : 62_000;
    // Follow the clock once it runs off the right edge.
    const t0 = start + Math.max(0, now - (start + span * 0.98));
    const x = (t: number) => LEFT + ((t - t0) / span) * plotW;

    ctx.save();
    ctx.beginPath();
    ctx.rect(LEFT, TOP - 12, plotW + RIGHT, plotH + 12);
    ctx.clip();
    if (quake) {
      ctx.strokeStyle = color.line;
      ctx.lineWidth = 1;
      for (let s = 0; s <= AFTER + 60; s += 20) {
        const px = Math.round(x(quake.origin + s * 1000)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(px, TOP);
        ctx.lineTo(px, TOP + plotH);
        ctx.stroke();
      }
    }

    // Traces, each scaled to its own peak so weak ones stay visible.
    const amp = Math.min(13, Math.max(6, (plotH / Math.max(rows.length, 1)) * 0.75));
    ctx.lineJoin = "round";
    for (const r of rows) {
      const tr = session.traces.get(r.id);
      if (!tr || offline(session, r.id)) continue;
      const i0 = Math.max(0, Math.floor(((t0 - tr.t0) / 1000) * tr.hz));
      const i1 = Math.min(tr.length, Math.floor(((Math.min(now - 900, t0 + span) - tr.t0) / 1000) * tr.hz));
      if (i1 - i0 < 2) continue;
      // Noise stays small until something rises well above it.
      // Someone who joins mid-earthquake has no quiet stretch to go by.
      const joinedLate = quake !== null && tr.t0 > quake.origin;
      let peak = joinedLate ? 0.02 : Math.max(0.02, 14 * noiseLevel(tr));
      for (let i = i0; i < i1; i++) peak = Math.max(peak, Math.abs(tr.v[i]!));
      const base = y(r.km);
      ctx.strokeStyle = color.ink2;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      for (let i = i0; i < i1; i++) {
        const px = x(tr.t0 + (i / tr.hz) * 1000);
        const py = base - (tr.v[i]! / peak) * amp;
        if (i === i0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      const pick = session.picks.get(r.id);
      for (const [p, c, tall] of [[pick?.P, color.p, 8], [pick?.S, color.s, 8]] as const) {
        if (!p) continue;
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(x(p.t), base - tall);
        ctx.lineTo(x(p.t), base + tall);
        ctx.stroke();
        ctx.strokeStyle = c;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
    }

    if (quake) {
      for (const phase of ["P", "S"] as const) {
        const c = phase === "P" ? color.p : color.s;
        const at = (km: number) => quake.origin + (phase === "P" ? times.p(km, quake.depth) : times.s(km, quake.depth)) * 1000;
        ctx.strokeStyle = c;
        ctx.lineWidth = phase === "P" ? 1.5 : 2.5;
        ctx.setLineDash(phase === "P" ? [7, 4] : []);
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        for (let km = 0; km <= maxKm; km += 5) {
          if (km === 0) ctx.moveTo(x(at(km)), y(km));
          else ctx.lineTo(x(at(km)), y(km));
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
      // Cities, marked where the S-wave meets them.
      ctx.textAlign = "left";
      ctx.font = `600 12px ${face}`;
      let lastY = -Infinity;
      for (const c of [...cities].map((c) => ({ c, km: distanceKm(quake, c) })).sort((a, b) => a.km - b.km)) {
        if (c.km > maxKm || y(c.km) - lastY < 15) continue;
        lastY = y(c.km);
        const px = x(quake.origin + times.s(c.km, quake.depth) * 1000);
        ctx.fillStyle = color.ink;
        ctx.fillRect(px - 3, y(c.km) - 3, 6, 6);
        ctx.lineWidth = 4;
        ctx.strokeStyle = color.panel;
        ctx.strokeText(c.c.name, px + 8, y(c.km));
        ctx.fillText(c.c.name, px + 8, y(c.km));
      }
    }
    ctx.strokeStyle = color.ink;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x(now), TOP - 4);
    ctx.lineTo(x(now), TOP + plotH);
    ctx.stroke();
    ctx.restore();

    ctx.font = `500 12px ${face}`;
    ctx.fillStyle = color.ink2;
    if (quake) {
      ctx.textAlign = "right";
      for (let km = 0; km <= maxKm; km += 50) ctx.fillText(String(km), LEFT - 8, y(km));
      ctx.textAlign = "center";
      for (let s = 0; s <= AFTER + 60; s += 20) {
        const px = x(quake.origin + s * 1000);
        if (px >= LEFT && px < w - 14) ctx.fillText(String(s), px, h - 11);
      }
    }
  }, [session, cities, times, site]);
  useFrames(draw, 24);

  const quake = session.main();
  return (
    <section className="section" aria-labelledby="section-title">
      <div className="section__head">
        <h2 id="section-title">Ground motion by distance</h2>
        <p className="key">
          <span className="key__p">P-wave</span>
          <span className="key__s">S-wave</span>
        </p>
      </div>
      <div className="section__plot">
        <canvas ref={canvas} role="img" aria-label={quake
          ? `Recordings from ${session.picks.size} stations, arranged by distance from the earthquake. The P-wave and S-wave appear as two slopes.`
          : "Live recordings from the station network. No earthquake detected."} />
      </div>
      <p className="section__axes">{quake ? "Kilometres from the source, by seconds since it began." : "Listening. Each line is one station."}</p>
    </section>
  );
}

/** Keep n rows evenly spread in distance. */
function spread(rows: { id: string; km: number }[], n: number): { id: string; km: number }[] {
  const out: { id: string; km: number }[] = [];
  const gap = (rows.at(-1)!.km - rows[0]!.km) / n;
  let last = -Infinity;
  for (const r of rows) {
    if (r.km - last >= gap) {
      out.push(r);
      last = r.km;
    }
  }
  return out;
}
