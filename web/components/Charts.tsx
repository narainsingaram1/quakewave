"use client";
import { useId, useState, type ReactNode } from "react";

const PAD = { l: 48, r: 16, t: 12, b: 44 };

export interface Point { x: number; y: number; key: string; tip: ReactNode; label: string; shape?: "dot" | "ring" }
interface Axis { min: number; max: number; ticks: number[]; label: string; format?: (v: number) => string }

export function Legend({ items }: { items: { name: string; color: string; shape?: "dot" | "ring" }[] }) {
  return (
    <ul className="legend">
      {items.map((i) => (
        <li key={i.name}>
          <span className={`swatch ${i.shape === "ring" ? "swatch--ring" : ""}`} style={{ color: i.color }} aria-hidden="true" />
          {i.name}
        </li>
      ))}
    </ul>
  );
}

/** Points on two axes, with an optional reference line and links between pairs. */
export function Scatter({ x, y, series, height = 340, width: W = 720, reference, links, summary }: {
  x: Axis; y: Axis; height?: number;
  /** Drawing width. Match the rendered width so text keeps its size. */
  width?: number;
  series: { name: string; color: string; points: Point[] }[];
  reference?: { from: [number, number]; to: [number, number]; label: string };
  links?: { key: string; x1: number; x2: number; y: number }[];
  summary: string;
}) {
  const [active, setActive] = useState<{ p: Point; px: number; py: number } | null>(null);
  const px = (v: number) => PAD.l + ((v - x.min) / (x.max - x.min)) * (W - PAD.l - PAD.r);
  const py = (v: number) => PAD.t + ((y.max - v) / (y.max - y.min)) * (height - PAD.t - PAD.b);
  return (
    <div className="chart" onMouseLeave={() => setActive(null)}>
      <svg viewBox={`0 0 ${W} ${height}`} role="group" aria-label={summary}>
        {y.ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={py(t)} y2={py(t)} className="chart__grid" />
            {(y.format?.(t) ?? String(t)) !== "" && <text x={PAD.l - 8} y={py(t)} textAnchor="end" className="chart__tick">{y.format?.(t) ?? t}</text>}
          </g>
        ))}
        {x.ticks.map((t) => <text key={t} x={px(t)} y={height - PAD.b + 18} textAnchor="middle" className="chart__tick">{x.format?.(t) ?? t}</text>)}
        <text x={(W + PAD.l - PAD.r) / 2} y={height - 6} textAnchor="middle" className="chart__axis">{x.label}</text>
        {reference && (
          <>
            <line x1={px(reference.from[0])} y1={py(reference.from[1])} x2={px(reference.to[0])} y2={py(reference.to[1])} className="chart__ref" />
            <text x={px(reference.to[0]) - 6} y={py(reference.to[1]) - 9} textAnchor="end" className="chart__reflabel">{reference.label}</text>
          </>
        )}
        {links?.map((l) => <line key={l.key} x1={px(l.x1)} x2={px(l.x2)} y1={py(l.y)} y2={py(l.y)} className="chart__link" />)}
        {series.map((s) => s.points.map((p) => (
          <g key={s.name + p.key} tabIndex={0} role="img" aria-label={p.label} className="chart__point"
            onMouseEnter={() => setActive({ p, px: px(p.x), py: py(p.y) })} onFocus={() => setActive({ p, px: px(p.x), py: py(p.y) })} onBlur={() => setActive(null)}>
            <circle cx={px(p.x)} cy={py(p.y)} r={12} fill="transparent" />
            {p.shape === "ring"
              ? <circle cx={px(p.x)} cy={py(p.y)} r={4} fill="var(--panel)" stroke={s.color} strokeWidth={2} />
              : <circle cx={px(p.x)} cy={py(p.y)} r={5} fill={s.color} stroke="var(--panel)" strokeWidth={1.5} />}
          </g>
        )))}
      </svg>
      {active && (
        <div className="chart__tip" style={{ left: `${(active.px / W) * 100}%`, top: `${(active.py / height) * 100}%`, transform: `translate(${active.px > W * 0.65 ? "calc(-100% - 12px)" : "12px"}, -50%)` }}>
          {active.p.tip}
        </div>
      )}
      <p className="chart__ylabel">{y.label}</p>
    </div>
  );
}

/** Grouped horizontal bars that start at zero, for shares. */
export function ShareBars({ groups, summary }: { groups: { name: string; bars: { name: string; value: number; color: string; note?: string }[] }[]; summary: string }) {
  const id = useId();
  return (
    <div className="bars" role="group" aria-label={summary}>
      {groups.map((g) => (
        <div key={g.name} className="bars__group" role="group" aria-labelledby={`${id}-${g.name}`}>
          <p id={`${id}-${g.name}`}>{g.name}</p>
          <ul>
            {g.bars.map((b) => (
              <li key={b.name} title={b.note}>
                <span className="sr-only">{b.name}: </span>
                <span className="bars__track"><span style={{ width: `${b.value * 100}%`, background: b.color }} /></span>
                <span className="bars__value">{(b.value * 100).toFixed(0)}%</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
