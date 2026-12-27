"use client";
import { useNow, useSession } from "@/lib/hooks";
import { whereabouts } from "@/lib/format";
import type { QuakeRecord, Session } from "@/lib/session";
import { distanceKm } from "@/lib/traveltime";
import type { City } from "@/lib/types";

const STATE: Record<string, string> = {
  candidate: "Watching a possible earthquake",
  issued: "Alert issued",
  updated: "Alert updated",
  ended: "Earthquake over",
  cancelled: "Cancelled",
};

export function EventPanel({ session, cities }: { session: Session; cities: City[] }) {
  useSession(session);
  const now = useNow(session, 250);
  const q = session.main();
  if (!q) {
    const up = [...session.health.values()].filter((h) => h.ok).length;
    return (
      <section className="event" aria-label="Current earthquake">
        <p className="event__state">No earthquake detected</p>
        <p className="event__lead">
          {up > 0 ? `Listening to ${up} stations. An alert needs at least four of them to agree.` : "Waiting for stations to report."}
        </p>
      </section>
    );
  }
  const age = (now - q.origin) / 1000;
  const cat = session.catalog;
  const over = q.state === "ended" || age > 75;
  return (
    <section className="event" aria-label="Current earthquake">
      <p className={`event__state event__state--${q.state}`}>{STATE[q.state]}</p>
      <div className="event__top">
        <p className="event__mag">
          <span className="sr-only">Magnitude </span>
          {q.mag > 0 ? q.mag.toFixed(1) : "?"}
          {q.mag > 0 && <small>&plusmn;{q.magError.toFixed(1)}</small>}
        </p>
        <div>
          <p className="event__where">{whereabouts(q, cities)}</p>
          <p className="event__sub">
            {q.used} stations agree{q.errorKm > 3 ? `, location within ${Math.round(q.errorKm)} km` : ""}
          </p>
        </div>
      </div>
      <History q={q} truth={over ? (cat?.magnitude ?? null) : null} />
      <dl className="facts">
        <div>
          <dt>First alert</dt>
          <dd>{q.alertedAt ? `${((q.alertedAt - q.origin) / 1000).toFixed(1)} s after it began` : "Not issued"}</dd>
        </div>
        <div>
          <dt>Estimates so far</dt>
          <dd>{q.revision}</dd>
        </div>
        {over && cat && (
          <div>
            <dt>Official catalog</dt>
            <dd>
              Magnitude {cat.magnitude.toFixed(1)}, {distanceKm(q, cat).toFixed(0)} km from this estimate
            </dd>
          </div>
        )}
      </dl>
    </section>
  );
}

/** How the magnitude estimate moved, revision by revision. */
function History({ q, truth }: { q: QuakeRecord; truth: number | null }) {
  const points = q.history.filter((h) => h.mag > 0);
  if (points.length < 2) return null;
  const W = 340;
  const H = 74;
  const t0 = q.origin;
  const t1 = Math.max(points.at(-1)!.at, t0 + 25_000);
  const values = [...points.map((p) => p.mag), ...(truth ? [truth] : [])];
  const lo = Math.floor((Math.min(...values) - 0.2) * 2) / 2;
  const hi = Math.ceil((Math.max(...values) + 0.2) * 2) / 2;
  const x = (t: number) => 28 + ((t - t0) / (t1 - t0)) * (W - 72);
  const y = (m: number) => 8 + ((hi - m) / (hi - lo)) * (H - 24);
  let d = `M${x(points[0]!.at)},${y(points[0]!.mag)}`;
  for (const p of points.slice(1)) d += `H${x(p.at).toFixed(1)}V${y(p.mag).toFixed(1)}`;
  const end = points.at(-1)!;
  const label = `Magnitude estimate went from ${points[0]!.mag.toFixed(1)} to ${end.mag.toFixed(1)} over ${points.length} revisions.${truth ? ` The catalog says ${truth.toFixed(1)}.` : ""}`;
  return (
    <svg className="history" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {[lo, hi].map((m) => (
        <g key={m}>
          <line x1={28} x2={W - 40} y1={y(m)} y2={y(m)} className="history__grid" />
          <text x={22} y={y(m)} className="history__tick" textAnchor="end">{m.toFixed(1)}</text>
        </g>
      ))}
      {truth !== null && (
        <g>
          <line x1={28} x2={W - 40} y1={y(truth)} y2={y(truth)} className="history__truth" />
          <text x={W - 36} y={y(truth)} className="history__tick">Catalog</text>
        </g>
      )}
      <path d={d} className="history__line" />
      <circle cx={x(end.at)} cy={y(end.mag)} r={4.5} className="history__dot" />
      <text x={28} y={H - 4} className="history__tick">Estimate over time</text>
    </svg>
  );
}
