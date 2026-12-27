"use client";
import Link from "next/link";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { json } from "@/lib/api";
import { ago } from "@/lib/format";
import { usePlace } from "@/lib/place";
import { alertTime, townsFor, type CityRow, type Shock } from "@/lib/play";
import { Playhead, usePlaying, useSpeed, useTime } from "@/lib/playhead";
import { useRecent } from "@/lib/recent";
import { intensity, shakingEffect, shakingWord } from "@/lib/shaking";
import { HEAT } from "@/lib/theme";
import { distanceKm } from "@/lib/traveltime";
import { readQuakes, readTowns, Stations, WorldTimes, type Town, type WorldTable } from "@/lib/world";
import { DepthSlice } from "./DepthSlice";
import { Globe, type Layers } from "./Globe";

interface Base { towns: Town[]; times: WorldTimes; stations: Stations; past: Shock[] }

const BIG = 7;
const END = 420; // seconds of wave travel to play

export function WorldWatch() {
  const [base, setBase] = useState<Base | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    Promise.all([
      json<Parameters<typeof readTowns>[0]>("/data/world/cities.json"), json<WorldTable>("/data/world/times.json"),
      json<{ at: number[] }>("/data/world/stations.json"), json<Parameters<typeof readQuakes>[0]>("/data/world/quakes.json"),
    ])
      .then(([towns, table, stations, quakes]) => setBase({
        towns: readTowns(towns), times: new WorldTimes(table), stations: new Stations(stations.at),
        past: readQuakes(quakes).filter((q) => q.mag >= BIG).map((q, i) => ({ ...q, id: `past-${i}` })),
      }))
      .catch(() => setFailed(true));
  }, []);
  if (failed) return <main id="main" className="loading world" role="alert">The world data did not load. Reload the page to try again.</main>;
  if (!base) return <main id="main" className="loading world">Loading the world</main>;
  return <Desk {...base} />;
}

type Tab = "day" | "week" | "past";

function Desk({ towns, times, stations, past }: Base) {
  const [tab, setTab] = useState<Tab>("day");
  const feed = useRecent(tab === "week" ? "week" : "day");
  const [place] = usePlace();
  const [layers, setLayers] = useState<Layers>({ shaking: true, stations: true, plates: true, past: false });
  const [picked, setPicked] = useState<Shock | null>(null);
  const [head] = useState(() => new Playhead(END));
  const pick = useCallback((q: Shock) => { setPicked(q); head.set({ t: 0, playing: true }); }, [head]);
  useEffect(() => () => head.set({ playing: false }), [head]);
  // Open on the largest earthquake of the day, already moving.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !feed.quakes.length) return;
    opened.current = true;
    pick([...feed.quakes].sort((a, b) => b.mag - a.mag)[0]!);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) head.set({ t: 60, playing: false });
  }, [feed.quakes, pick, head]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== " " || (e.target as HTMLElement).closest("input, select, button, textarea, summary, a")) return;
      e.preventDefault();
      if (picked) head.toggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [picked, head]);

  const alert = useMemo(() => (picked ? alertTime(picked, stations, times) : null), [picked, stations, times]);
  const rows = useMemo(() => (picked ? townsFor(picked, towns, times, 7) : []), [picked, towns, times]);
  const mine = useMemo<CityRow | null>(() => {
    if (!picked || !place) return null;
    const km = distanceKm(picked, place);
    return km > 1500 ? null : { name: place.name, country: "", km, mmi: intensity(picked.mag, km, picked.depth), s: times.s(km, picked.depth) };
  }, [picked, place, times]);
  const list = useMemo(() => [...(tab === "past" ? past : feed.quakes)].sort((a, b) => b.mag - a.mag).slice(0, 60), [tab, past, feed.quakes]);

  return (
    <main id="main" className="watch world">
      <h1 className="sr-only">Earthquakes around the world</h1>
      <div className="stage">
        <Globe stations={stations.at} towns={towns} past={past} recent={feed.quakes} times={times} picked={picked} head={head} layers={layers} place={place} onPick={pick} />
        {picked && <Board head={head} alert={alert} rows={rows} mine={mine} />}
        <div className="legend-dock">
          {layers.shaking && (
            <div className="scale" role="img" aria-label="Shaking colors, from weak to violent">
              <span className="scale__bar" style={{ background: `linear-gradient(to right, ${HEAT.join(", ")})` }} />
              <span className="scale__words">{["Weak", "Light", "Strong", "Severe"].map((word, i) => <span key={word} style={{ left: `${(i / 3.5) * 100}%` }}>{word}</span>)}</span>
            </div>
          )}
          <fieldset className="layers">
            <legend className="sr-only">Show on the map</legend>
            {([["shaking", "Shaking", "mark--shaking"], ["stations", "Stations", "mark--station"], ["plates", "Plate edges", "mark--plate"], ["past", "Magnitude 7+ since 1950", "mark--past"]] as const).map(([id, label, mark]) => (
              <label key={id}><input type="checkbox" checked={layers[id]} onChange={(e) => setLayers({ ...layers, [id]: e.target.checked })} /><i className={`mark ${mark}`} />{label}</label>
            ))}
          </fieldset>
        </div>
      </div>
      <aside className="side" aria-label="Earthquakes">
        {picked && (
          <section className="event" aria-label="Selected earthquake">
            <p className="event__state">{picked.time ? ago(Date.now() - picked.time) : picked.year}</p>
            <div className="event__top">
              <p className="event__mag"><span className="sr-only">Magnitude </span>{picked.mag.toFixed(1)}</p>
              <div><p className="event__where">{picked.place || "Unnamed place"}</p><p className="event__sub">{Math.round(picked.depth)} km deep</p></div>
            </div>
            <dl className="facts">
              <div><dt>First possible alert</dt><dd>{alert === null ? "Unknown, too few open stations" : `${alert.toFixed(1)} s after it began`}</dd></div>
              <div><dt>Waves and shaking</dt><dd>Calculated, not recorded</dd></div>
            </dl>
            <DepthSlice quake={picked} times={times} head={head} />
          </section>
        )}
        <section>
          <fieldset className="modes world__tabs">
            <legend className="sr-only">Which earthquakes</legend>
            {([["day", "24 hours"], ["week", "7 days"], ["past", "Since 1950"]] as const).map(([id, label]) => (
              <label key={id}><input type="radio" name="tab" checked={tab === id} onChange={() => { setTab(id); if (id === "past") setLayers((l) => ({ ...l, past: true })); }} /><span>{label}</span></label>
            ))}
          </fieldset>
          <p className="world__count">{tab === "past" ? `${past.length.toLocaleString("en-US")} of magnitude 7 or more` : feed.state === "failed" ? "The USGS feed did not answer. Trying again each minute." : feed.state === "loading" ? "Loading" : `${feed.quakes.length} worldwide, magnitude 2.5 or more`}. Largest first.</p>
          <List quakes={list} picked={picked?.id ?? null} onPick={pick} />
        </section>
      </aside>
      <Deck head={head} ready={picked !== null} alert={alert} />
    </main>
  );
}

const List = memo(function List({ quakes, picked, onPick }: { quakes: Shock[]; picked: string | null; onPick: (q: Shock) => void }) {
  return (
    <ul className="quakes">
      {quakes.map((q) => (
        <li key={q.id}>
          <button type="button" aria-pressed={picked === q.id} onClick={() => onPick(q)}>
            <strong>{q.mag.toFixed(1)}</strong><span>{q.place || "Unnamed place"}</span><small>{q.time ? ago(Date.now() - q.time) : q.year}</small>
          </button>
        </li>
      ))}
    </ul>
  );
});

/** Play, scrub and speed. */
function Deck({ head, ready, alert }: { head: Playhead; ready: boolean; alert: number | null }) {
  const [t, playing, speed] = [useTime(head), usePlaying(head), useSpeed(head)];
  return (
    <div className="deck">
      <div className="player">
        <button type="button" className="play" disabled={!ready} onClick={head.toggle} aria-label={playing ? "Pause" : t >= END ? "Play again" : "Play"}>
          <svg viewBox="0 0 20 20" aria-hidden="true">{playing ? <path d="M5 3h3.6v14H5zM11.4 3H15v14h-3.6z" /> : <path d="M5 2.5v15l12-7.5z" />}</svg>
        </button>
        <div className="scrub">
          <div className="scrub__marks" aria-hidden="true">{ready && alert !== null && <span className="scrub__alert" style={{ left: `${(alert / END) * 100}%` }}>First alert</span>}</div>
          <input type="range" aria-label="Seconds since the earthquake began" min={0} max={END} step={0.1} value={t} disabled={!ready}
            onChange={(e) => head.set({ t: Number(e.target.value) })} style={{ "--fill": `${(t / END) * 100}%` } as React.CSSProperties} />
        </div>
        <output className="player__time">+{Math.floor(t)} s</output>
        <fieldset className="speeds">
          <legend className="sr-only">Playback speed</legend>
          {[1, 10, 30].map((s) => <label key={s}><input type="radio" name="speed" checked={speed === s} onChange={() => head.set({ speed: s })} /><span>{s}&times;</span></label>)}
        </fieldset>
      </div>
    </div>
  );
}

/** Seconds until each town shakes, on a freeway sign. */
function Board({ head, alert, rows, mine }: { head: Playhead; alert: number | null; rows: CityRow[]; mine: CityRow | null }) {
  const t = useTime(head);
  const left = (r: CityRow) => Math.max(0, Math.ceil(r.s - t));
  const tooLate = (r: CityRow) => alert !== null && r.s - alert < 1;
  return (
    <section className="sign" aria-labelledby="board">
      <h2 id="board" className="sign__title">{rows.length || mine ? "Seconds until shaking" : "No large town would feel this"}</h2>
      {mine ? (
        <div className="mine">
          <p className="mine__name"><Link href="/place">{mine.name}</Link></p>
          <p className="mine__what">{shakingWord(mine.mmi)} shaking{left(mine) ? "" : " arrived"}</p>
          {left(mine) > 0 && <p className="mine__number">{left(mine)}</p>}
          <p className="mine__effect">{shakingEffect(mine.mmi)}</p>
        </div>
      ) : null}
      <ul className="sign__rows">
        {rows.map((r) => {
          const n = left(r);
          const now = !n && t < r.s + 20;
          return (
            <li key={r.name + r.km} className={`sign__row ${n ? "" : now ? "sign__row--shaking" : "sign__row--passed"}`}>
              <span>{r.name}{" "}<small className="sign__force">{shakingWord(r.mmi)}</small></span>
              {n ? <span className="sign__number">{n}</span> : <span className="sign__word">{now ? "Shaking now" : alert === null ? "Arrived" : tooLate(r) ? "No warning" : `Had ${Math.floor(r.s - alert)} s`}</span>}
            </li>
          );
        })}
      </ul>
      {alert === null && rows.length > 0 && <p className="sign__note">Too few open stations here to time an alert. The country may have its own warning network.</p>}
    </section>
  );
}
