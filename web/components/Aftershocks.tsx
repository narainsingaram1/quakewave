"use client";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { json } from "@/lib/api";
import { fetchSince, forecast, FORECAST_FROM, HOUR, possible, shakenAgain, TESTED_FROM, zoneKm, type Aftershock, type AftershockFile, type Seen } from "@/lib/aftershocks";
import type { CityRow, Shock } from "@/lib/play";
import type { Point } from "@/lib/world";
import type { After } from "./Globe";

const SPANS = [["Day", 1], ["Week", 7], ["Month", 30]] as const;
const percent = (p: number) => (p > 0.99 ? "Over 99%" : p < 0.01 ? "Under 1%" : `${Math.round(p * 100)}%`);
const range = (low: number, high: number) => (high === 0 ? "None likely" : low === high ? String(low) : `${low.toLocaleString("en-US")} to ${high.toLocaleString("en-US")}`);
const FILM = 9; // seconds to play a month

export function AftershockPanel({ quake: q, towns, onAfter }: { quake: Shock; towns: (CityRow & Point)[]; onAfter: (a: After | null) => void }) {
  const [file, setFile] = useState<AftershockFile | null>(null);
  const [failed, setFailed] = useState(false);
  const [span, setSpan] = useState<number>(7);
  const [real, setReal] = useState<{ q: Shock; list: Aftershock[] | null } | null>(null);
  const [run, setRun] = useState<{ q: Shock; seed: number; list: Aftershock[] } | null>(null);
  const [day, setDay] = useState(30);
  const frame = useRef(0);
  useEffect(() => { json<AftershockFile>("/data/aftershocks.json").then(setFile, () => setFailed(true)); }, []);

  const simulated = !q.time && !q.event;
  // A recent earthquake is forecast from now; a past or simulated one from an hour after it began.
  const [opened] = useState(() => Date.now());
  const age = q.time ? (opened - q.time) / 864e5 : Infinity;
  const recent = age < 30;
  useEffect(() => {
    if (simulated) return;
    const stop = new AbortController();
    fetchSince(q, 30, stop.signal).then((list) => setReal({ q, list }), () => { if (!stop.signal.aborted) setReal({ q, list: null }); });
    return () => stop.abort();
  }, [q, simulated]);
  const list = real?.q === q ? real.list : undefined;
  const from = recent ? Math.max(HOUR, age) : HOUR;
  const seen = useMemo<Seen | null>(() => (recent && list && from > HOUR * 2 ? [list.filter((a) => a.day >= HOUR && a.mag >= 4.95).length, HOUR, from] : null), [recent, list, from]);
  const m = file?.model;
  const rows = useMemo(() => (m ? [5, 6, ...(q.mag > 6.4 ? [Math.round(q.mag * 10) / 10] : [])].map((least) => ({ least, ...forecast(m, q, from, from + span, least, seen) })) : []), [m, q, from, span, seen]);
  const again = useMemo(() => (m && towns.length ? shakenAgain(m, q, towns, from, from + span, 5.5, seen) : []), [m, q, towns, from, span, seen]);

  const playing = run?.q === q ? run : null;
  const shown = playing?.list ?? (list && list.length ? list : null);
  useEffect(() => { onAfter({ zone: zoneKm(q.mag), list: shown ?? NONE, day: playing ? day : 31 }); }, [q, shown, playing, day, onAfter]);
  useEffect(() => () => { onAfter(null); cancelAnimationFrame(frame.current); }, [onAfter]);
  const play = () => {
    if (!m) return;
    const seed = Math.floor(Math.random() * 2 ** 31);
    setRun({ q, seed, list: possible(m, q, from, from + 30, seed, seen).map((a) => ({ ...a, day: a.day - (recent ? from : 0) })) });
    cancelAnimationFrame(frame.current);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setDay(30); return; }
    const start = performance.now();
    let drawn = -1;
    const step = (now: number) => {
      // Early days hold most of the aftershocks, so they get more of the time.
      const f = Math.min(1, (now - start) / (FILM * 1000));
      const d = 30 * f ** 2.2;
      if (f === 1 || now - drawn > 90) { drawn = now; setDay(f === 1 ? 30 : d); }
      if (f < 1) frame.current = requestAnimationFrame(step);
    };
    setDay(0);
    frame.current = requestAnimationFrame(step);
  };

  if (failed) return <p className="error" role="alert">The forecast did not load. Reload the page to try again.</p>;
  if (q.mag < FORECAST_FROM) return <p className="hint">Earthquakes below magnitude {FORECAST_FROM} rarely have aftershocks large enough to matter, so there is no forecast. Choose a larger one, or simulate one.</p>;
  if (!file) return <p className="hint" role="status">Loading the forecast</p>;
  const past = !recent && !simulated;
  const soFar = playing ? playing.list.filter((a) => a.day <= day) : [];
  const top = soFar.reduce<Aftershock | null>((b, a) => (!b || a.mag > b.mag ? a : b), null);
  const happened = list?.filter((a) => a.day >= HOUR && a.day <= from + span && a.mag >= 4.95) ?? [];
  const said = rows[0]!;
  return (
    <div className="after">
      <section>
        <div className="listhead">
          <h2>{recent ? "From now, the next" : "In the first"}</h2>
          <fieldset className="modes"><legend className="sr-only">How long</legend>{SPANS.map(([label, d]) => <label key={d}><input type="radio" name="span" checked={span === d} onChange={() => setSpan(d)} /><span>{label}</span></label>)}</fieldset>
        </div>
        <ul className="odds">
          {rows.map((r) => (
            <li key={r.least}>
              <span>{r.least === 5 ? "Magnitude 5 or more" : r.least === 6 ? "Magnitude 6 or more" : `As large as this one, ${r.least.toFixed(1)}`}</span><strong>{percent(r.chance)}</strong>
              <i><b style={{ width: `${Math.max(0.5, r.chance * 100)}%` }} /></i><small>{r.least === 5 ? `Likely number: ${range(r.low, r.high)}` : r.least === 6 ? "Strong enough to damage weakened buildings" : "That would make this one the foreshock"}</small>
            </li>
          ))}
        </ul>
        {seen && <p className="hint">{seen[0] === 0 ? "None of magnitude 5 or more so far" : `${seen[0]} of magnitude 5 or more so far`}, and the forecast takes that into account.</p>}
        {past && list !== undefined && (
          <p className="checked">{list === null ? "USGS did not answer, so this cannot be compared with what happened." : <>What really happened: <strong>{happened.length}</strong> of magnitude 5 or more{happened.length ? `, the largest ${Math.max(...happened.map((a) => a.mag)).toFixed(1)}` : ""}. {happened.length >= said.low && happened.length <= said.high ? "Inside the forecast range." : "Outside the forecast range."}</>}</p>
        )}
      </section>
      <section>
        <h2>See how it could play out</h2>
        <p className="hint">Draws one possible month from the forecast. Every run is different and equally likely.</p>
        <div className="film">
          <button type="button" className="button button--primary" onClick={play}>{playing ? "Run another" : "Run a possible month"}</button>
          {playing && <p aria-live="off"><strong>Day {Math.floor(day)}</strong>{soFar.length ? `${soFar.length} so far, largest ${top!.mag.toFixed(1)}` : "None yet"}</p>}
        </div>
        {playing && !simulated && list && list.length > 0 && <button type="button" className="link" onClick={() => setRun(null)}>Show the real ones again</button>}
      </section>
      {again.some((p) => p >= 0.01) && (
        <section>
          <h2>Strong shaking again?</h2>
          <p className="hint">The chance that an aftershock shakes each town strongly in the same {SPANS.find(([, d]) => d === span)![0].toLowerCase()}. Combines the forecast with the shaking formula, and has not been tested on its own.</p>
          <ul className="again">{towns.map((t, i) => ({ t, p: again[i]! })).sort((a, b) => b.p - a.p).slice(0, 6).map(({ t, p }) => <li key={t.name + t.km}><span>{t.name}</span><i><b style={{ width: `${Math.max(0.5, p * 100)}%` }} /></i><strong>{percent(p)}</strong></li>)}</ul>
        </section>
      )}
      <p className="hint">{q.mag < TESTED_FROM ? `Tested on magnitude ${TESTED_FROM} and larger; for this one it is a rough guide. ` : ""}Tested on {file.test.tested.toLocaleString("en-US")} earthquakes from years it was not fitted on: it expected {Math.round(file.test.scores["hour-month-5"]!.expected)} to have an aftershock of magnitude 5 or more within a month, and {file.test.scores["hour-month-5"]!.happened} did. No one can predict a single aftershock. <Link href="/results#aftershocks">See the test.</Link></p>
    </div>
  );
}
const NONE: Aftershock[] = [];
