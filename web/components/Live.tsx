"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ago } from "@/lib/format";
import type { Place } from "@/lib/place";
import { mostFelt, type Shock } from "@/lib/play";
import type { Live } from "@/lib/recent";
import { intensity, shakingWord } from "@/lib/shaking";
import { distanceKm } from "@/lib/traveltime";
import type { Town } from "@/lib/world";
import { QuakeList } from "./QuakeList";

const SEEN = "quakewave.seen";
const DAY = 864e5;
const at = (q: Shock, p: Place) => { const km = distanceKm(q, p); return km > 1500 ? 1 : intensity(q.mag, km, q.depth); };

/** What is happening now, with nothing chosen. */
export function LivePanel({ feed, towns, place, onPick }: { feed: Live; towns: Town[]; place: Place | null; onPick: (q: Shock) => void }) {
  const [order, setOrder] = useState<"new" | "big">("new");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 10_000); return () => clearInterval(id); }, []);
  // When this browser was last here, read once and then moved on.
  const [last] = useState(() => { try { const v = Number(localStorage.getItem(SEEN)); return v > 0 ? v : null; } catch { return null; } });
  useEffect(() => { try { localStorage.setItem(SEEN, String(Date.now())); } catch { /* nothing depends on it */ } }, []);

  const today = useMemo(() => feed.quakes.filter((q) => q.time > now - DAY), [feed.quakes, now]);
  const big = useMemo(() => [...feed.quakes].sort((a, b) => b.mag - a.mag)[0] ?? null, [feed.quakes]);
  const felt = useMemo(() => mostFelt(feed.quakes, towns), [feed.quakes, towns]);
  const near = useMemo(() => (place ? feed.quakes.map((q) => ({ q, mmi: at(q, place) })).filter((x) => x.mmi >= 2.5).sort((a, b) => b.mmi - a.mmi)[0] ?? null : null), [feed.quakes, place]);
  const missed = last && now - last > 20 * 60_000 ? feed.quakes.filter((q) => q.time > last) : [];
  const list = useMemo(() => (order === "new" ? feed.quakes : [...feed.quakes].sort((a, b) => b.mag - a.mag)).slice(0, 80), [feed.quakes, order]);
  if (feed.state === "loading" && !feed.quakes.length) return <p className="hint" role="status">Asking USGS for the latest earthquakes</p>;
  if (!feed.quakes.length) return <p className="error" role="alert">USGS did not answer. Trying again each minute. Past and Simulate still work.</p>;
  return (
    <div className="live-now">
      <p className="live-now__state"><i className={feed.state === "failed" ? "lamp lamp--off" : "lamp lamp--on"} />{feed.state === "failed" ? "USGS is not answering. Showing the last list." : `Live from USGS, checked ${feed.at ? ago(now - feed.at).replace("0 min ago", "just now") : "just now"}`}</p>
      <h2><b>{today.length}</b> earthquakes in the last 24 hours</h2>
      {missed.length > 0 && <p className="hint">{missed.length} since you were last here, {ago(now - last!)}.</p>}
      <ul className="cards">
        <Note title="Latest" q={feed.quakes[0]!} now={now} onPick={onPick} />
        {big && <Note title="Largest this week" q={big} now={now} onPick={onPick} />}
        {felt && felt.id !== big?.id && <Note title="Shook the most people this week" q={felt} now={now} onPick={onPick} />}
        {near && <Note title={`Strongest at ${near.q ? place!.name : ""}: ${shakingWord(near.mmi).toLowerCase()}`} q={near.q} now={now} onPick={onPick} />}
      </ul>
      {!place && <p className="hint"><Link href="/place">Save your place</Link> to see which ones reached you.</p>}
      <div className="listhead">
        <h3>Last 7 days</h3>
        <fieldset className="modes"><legend className="sr-only">Order</legend>
          {([["new", "Newest"], ["big", "Largest"]] as const).map(([id, label]) => <label key={id}><input type="radio" name="order" checked={order === id} onChange={() => setOrder(id)} /><span>{label}</span></label>)}
        </fieldset>
      </div>
      <QuakeList quakes={list} onPick={onPick} />
    </div>
  );
}

function Note({ title, q, now, onPick }: { title: string; q: Shock; now: number; onPick: (q: Shock) => void }) {
  return <li><button type="button" onClick={() => onPick(q)}><strong>{q.mag.toFixed(1)}</strong><span><small>{title}</small>{q.place}</span><time>{ago(now - q.time!)}</time></button></li>;
}

/** Says so when a notable earthquake arrives while the page is open. */
export function NewQuake({ feed, onPick }: { feed: Live; onPick: (q: Shock) => void }) {
  const [known, setKnown] = useState<{ since: number; dismissed: Set<string> } | null>(null);
  useEffect(() => { if (!known && feed.quakes.length) setKnown({ since: feed.quakes[0]!.time, dismissed: new Set() }); }, [feed.quakes, known]);
  const q = known && feed.quakes.find((x) => x.time > known.since && x.mag >= 4.5 && !known.dismissed.has(x.id));
  if (!q || !known) return null;
  const close = () => setKnown({ ...known, dismissed: new Set([...known.dismissed, q.id]) });
  return (
    <div className="toast" role="status">
      <p><strong>New: magnitude {q.mag.toFixed(1)}</strong> {q.place}</p>
      <button type="button" className="button" onClick={() => { close(); onPick(q); }}>Show it</button>
      <button type="button" className="card__close" aria-label="Dismiss" onClick={close}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9" /></svg></button>
    </div>
  );
}
