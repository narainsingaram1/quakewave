"use client";
import { useEffect, useRef } from "react";
import { KINDS, osmUrl, type Hit, type Needs } from "@/lib/impact";
import { GLYPH, VERDICT } from "@/lib/pins";
import { useTime, type Playhead } from "@/lib/playhead";
import type { Shock } from "@/lib/play";
import type { Point } from "@/lib/world";
import { shakingEffect, shakingWord } from "@/lib/shaking";

export function Badge({ kind, color }: { kind: Hit["kind"]; color: string }) {
  return <svg className="badge" viewBox="-3 -3 22 22" aria-hidden="true"><rect x="-3" y="-3" width="22" height="22" rx="5" fill={color} /><path d={GLYPH[kind]} fill="#050b10" fillRule="evenodd" /></svg>;
}

function verdictText(h: Hit, needs: number): string {
  const own = h.kind === "site";
  const action = own ? "" : KINDS[h.kind].action.toLowerCase();
  const has = Math.floor(h.warning ?? 0);
  switch (h.verdict) {
    case "time": return own ? `${has} s of warning. Your action takes ${needs} s, so there is time.` : `${has} s of warning. Enough to ${action}, which takes ${needs} s.`;
    case "short": return own ? `${has} s of warning. Your action takes ${needs} s, so it would not finish.` : `${has} s of warning. Not enough to ${action}, which takes ${needs} s.`;
    case "blind": return "Shaking arrives before any alert could.";
    case "calm": return "This earthquake does not shake it hard enough to act on.";
    case "unknown": return "Too few open stations to time an alert here. Set your own alert time under Impact.";
  }
}

/** Everything known about one hospital, bridge or line. */
export function AssetCard({ hit: h, needs, head, quake, onHere, onClose }: { hit: Hit; needs: Needs; head: Playhead; quake: Shock | null; onHere: (p: Point) => void; onClose: () => void }) {
  const t = useTime(head);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [h.id, onClose]);
  const kind = KINDS[h.kind];
  const left = h.s - t;
  const url = osmUrl(h.osm);
  return (
    <div className="card" role="dialog" aria-label={h.name || kind.one}>
      <header>
        <Badge kind={h.kind} color={VERDICT[h.verdict].color} />
        <div><h3>{h.name || kind.one}</h3><p>{h.name ? kind.one : "No name on the map"}{h.note && `, ${h.note}`}</p></div>
        <button ref={close} type="button" className="card__close" aria-label="Close" onClick={onClose}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.500 3.500l9 9m0-9l-9 9" /></svg></button>
      </header>
      {quake && <><div className="card__facts">
        <div><strong>{shakingWord(h.mmi)}</strong><span>shaking{h.line ? " at worst" : ""}</span></div>
        <div>{h.km > 2900 ? <><strong>Too far</strong><span>to feel it</span></> : <><strong>{left > 0 ? `${Math.ceil(left)} s` : left > -20 ? "Now" : "Arrived"}</strong><span>{left > 0 ? "until it arrives" : "S-wave"}</span></>}</div>
        <div><strong>{Math.round(h.km).toLocaleString("en-US")} km</strong><span>away</span></div>
      </div>
      <p className="card__verdict" style={{ borderColor: VERDICT[h.verdict].color }}>{verdictText(h, h.needs ?? needs[h.kind])}</p></>}
      <p className="card__effect">{quake && shakingEffect(h.mmi)}{url && <> <a href={url} target="_blank" rel="noreferrer">Open in OpenStreetMap</a></>}</p>
      <button type="button" className="button card__try" onClick={() => onHere(h)}>Simulate an earthquake here</button>
    </div>
  );
}
