"use client";
import { useMemo, useState } from "react";
import type { Shock } from "@/lib/play";
import { distanceKm } from "@/lib/traveltime";
import { QuakeList } from "./QuakeList";

/** Ones worth a first look: found in the list by year and place. */
const NOTABLE: { name: string; why: string; year: number; lat: number; lon: number }[] = [
  { name: "Tohoku, Japan", why: "Alerts stopped the bullet trains", year: 2011, lat: 38.3, lon: 142.4 },
  { name: "Kahramanmaras, Turkey", why: "Two large earthquakes in nine hours", year: 2023, lat: 37.2, lon: 37 },
  { name: "Sumatra, Indonesia", why: "Broke over 1,000 km of fault", year: 2004, lat: 3.3, lon: 95.9 },
  { name: "Valdivia, Chile", why: "The largest ever recorded", year: 1960, lat: -38.1, lon: -73.4 },
  { name: "Alaska, USA", why: "The largest in North America", year: 1964, lat: 60.9, lon: -147.3 },
  { name: "Gorkha, Nepal", why: "A major city close to the fault", year: 2015, lat: 28.2, lon: 84.7 },
  { name: "Haiti", why: "Shallow, and beside the capital", year: 2010, lat: 18.4, lon: -72.6 },
  { name: "Sichuan, China", why: "A long fault through mountains", year: 2008, lat: 31, lon: 103.3 },
  { name: "Michoacan, Mexico", why: "Shook Mexico City from 350 km away", year: 1985, lat: 18.2, lon: -102.5 },
  { name: "Izmit, Turkey", why: "On the fault that leads to Istanbul", year: 1999, lat: 40.7, lon: 29.9 },
];

export function PastPanel({ past, onPick }: { past: Shock[]; onPick: (q: Shock) => void }) {
  const [text, setText] = useState("");
  const [order, setOrder] = useState<"big" | "new">("big");
  const notable = useMemo(() => NOTABLE.flatMap((n) => {
    const q = past.filter((x) => x.year === n.year && distanceKm(x, n) < 150).sort((a, b) => b.mag - a.mag)[0];
    return q ? [{ ...n, q }] : [];
  }), [past]);
  const found = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const some = words.length ? past.filter((q) => words.every((w) => `${q.place} ${q.year} ${q.mag.toFixed(1)}`.toLowerCase().includes(w))) : past;
    return [...some].sort((a, b) => (order === "big" ? b.mag - a.mag || b.year - a.year : b.year - a.year || b.mag - a.mag));
  }, [past, text, order]);
  return (
    <div>
      <label className="field search"><span>Search {past.length.toLocaleString("en-US")} earthquakes of magnitude 7 or more since 1950</span>
        <input type="search" value={text} placeholder="Japan, 2010, Alaska 1964" onChange={(e) => setText(e.target.value)} /></label>
      {!text && <>
        <h3>Start with one of these</h3>
        <ul className="cards">{notable.map((n) => <li key={n.name}><button type="button" onClick={() => onPick({ ...n.q, place: n.name })}><strong>{n.q.mag.toFixed(1)}</strong><span>{n.name}<small>{n.why}</small></span><time>{n.year}</time></button></li>)}</ul>
      </>}
      <div className="listhead">
        <h3>{text ? `${found.length.toLocaleString("en-US")} found` : "All of them"}</h3>
        <fieldset className="modes"><legend className="sr-only">Order</legend>
          {([["big", "Largest"], ["new", "Newest"]] as const).map(([id, label]) => <label key={id}><input type="radio" name="order-past" checked={order === id} onChange={() => setOrder(id)} /><span>{label}</span></label>)}
        </fieldset>
      </div>
      {found.length ? <QuakeList quakes={found.slice(0, 100)} onPick={onPick} /> : <p className="hint">No magnitude 7 or larger matches that. Try a country or a year.</p>}
    </div>
  );
}
