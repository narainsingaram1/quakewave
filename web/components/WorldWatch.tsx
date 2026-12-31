"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { json } from "@/lib/api";
import { ago, whereabouts } from "@/lib/format";
import { fromLink, GROUPS, KIND_LIST, KINDS, NEEDS, type Asset, type Group, type Hit, type Needs } from "@/lib/impact";
import { ALL_GROUPS } from "@/lib/pins";
import { usePlace } from "@/lib/place";
import { alertTime, townsFor, type CityRow, type Shock } from "@/lib/play";
import { Playhead, usePlaying, useSpeed, useTime } from "@/lib/playhead";
import { useLive } from "@/lib/recent";
import { shakingEffect, shakingWord } from "@/lib/shaking";
import { LINE_FROM, nearestEdge } from "@/lib/rupture";
import { HEAT } from "@/lib/theme";
import { distanceKm } from "@/lib/traveltime";
import { useImpact, useSaved } from "@/lib/useImpact";
import { readQuakes, readTowns, Stations, WorldTimes, type Point, type Town, type WorldTable } from "@/lib/world";
import { DepthSlice } from "./DepthSlice";
import { AftershockPanel } from "./Aftershocks";
import { Globe, type After, type Layers } from "./Globe";
import { ImpactPanel } from "./Impact";
import { LivePanel, NewQuake } from "./Live";
import { PastPanel } from "./Past";
import { READY, SimulatePanel, type Setup } from "./Simulate";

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

type Mode = "live" | "past" | "simulate";
type Pane = "setup" | "impact" | "after" | "depth";

const readNeeds = (raw: unknown): Needs | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const got = raw as Record<string, unknown>;
  return Object.fromEntries(KIND_LIST.map((k) => [k, typeof got[k] === "number" && got[k] >= 0 && got[k] <= 600 ? got[k] : NEEDS[k]])) as Needs;
};
const readSaved = (raw: unknown): Asset[] | null => (Array.isArray(raw)
  ? (raw as Partial<Asset>[]).flatMap((a) => (a && typeof a.name === "string" && Math.abs(a.lat!) <= 90 && Math.abs(a.lon!) <= 180 ? [{ kind: "site" as const, name: a.name, lat: a.lat!, lon: a.lon!, note: "", osm: "", ...(typeof a.needs === "number" ? { needs: a.needs } : {}) }] : []))
  : null);
const NO_SITES: Asset[] = [];
const same = (h: Hit) => `${h.kind}${h.osm}${h.name}${h.lat}`;

const modeOf = (q: Shock): Mode => (!q.year && !q.time ? "simulate" : q.time && Date.now() - q.time < 8 * 864e5 ? "live" : "past");
const NOTHING: Shock[] = [];
const NO_GROUPS = new Set<Group>();
const drawnFrom = (s: Setup): Shock => ({ id: `sim-${s.lat},${s.lon},${s.mag},${s.depth},${s.line ? s.strike : ""}`, lat: s.lat, lon: s.lon, mag: s.mag, depth: s.depth, place: s.name, year: 0, ...(s.line && s.mag >= LINE_FROM ? { strike: s.strike } : {}) });

function Desk({ towns, times, stations, past }: Base) {
  const feed = useLive();
  const [place] = usePlace();
  const [mode, setMode] = useState<Mode>("live");
  const [picked, setPicked] = useState<Shock | null>(null);
  const [pane, setPane] = useState<Pane>("impact");
  const [setup, setSetup] = useState<Setup>(READY[0]!);
  const [layers, setLayers] = useState<Layers>({ shaking: true, stations: false, plates: true, people: true });
  const [groups, setGroups] = useState<Set<Group>>(() => new Set(ALL_GROUPS.filter((g) => g !== "emergency")));
  const [needs, setNeeds] = useSaved("quakewave.needs", NEEDS, readNeeds);
  const [sites, setSites] = useSaved("quakewave.sites", NO_SITES, readSaved);
  const [own, setOwn] = useState<number | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [aside, setAside] = useState<Hit | null>(null); // a chosen place the earthquake does not reach
  const [after, setAfter] = useState<After | null>(null);
  const [head] = useState(() => new Playhead(END));
  useEffect(() => () => head.set({ playing: false }), [head]);
  const top = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);

  const show = useCallback((q: Shock | null) => { setPicked(q); setChosen(null); setAside(null); }, []);
  const play = useCallback((q: Shock) => {
    show(q);
    // Without motion, show the waves part way out instead.
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    head.set({ t: still ? 60 : 0, playing: !still });
    setPane("impact");
    top.current?.scrollTo({ top: 0 });
    // On a phone the lists are below the map.
    if (stage.current && stage.current.getBoundingClientRect().top < -40) stage.current.scrollIntoView({ block: "start" });
  }, [head, show]);
  const pick = useCallback((q: Shock) => { setMode(modeOf(q)); play(q); }, [play]);

  // Simulate: the shaking follows the sliders, at most five times a second.
  const redrawn = useRef(0);
  const [plates, setPlates] = useState<[number, number][][]>([]);
  useEffect(() => {
    if (mode !== "simulate" || plates.length) return;
    json<{ features: { geometry: { type: string; coordinates: unknown } }[] }>("/data/world/plates.json").then((d) => setPlates(d.features.flatMap((f) =>
      (f.geometry.type === "LineString" ? [f.geometry.coordinates as [number, number][]] : f.geometry.coordinates as [number, number][][])))).catch(() => {});
  }, [mode, plates.length]);
  const setting = mode === "simulate" && pane === "setup";
  useEffect(() => {
    if (!setting) return;
    head.set({ t: 0, playing: false });
    const id = setTimeout(() => { redrawn.current = performance.now(); show({ ...drawnFrom(setup), draft: true }); }, Math.max(0, 200 - (performance.now() - redrawn.current)));
    return () => clearTimeout(id);
  }, [setting, setup, show, head]);
  const start = useCallback(() => play(drawnFrom(setup)), [play, setup]);
  const moveTo = useCallback((p: Point) => {
    const at = { lat: Math.round(p.lat * 100) / 100, lon: Math.round(p.lon * 100) / 100 };
    setSetup((s) => ({ ...s, ...at, name: whereabouts(at, towns), strike: nearestEdge(at, plates) ?? s.strike }));
    setMode("simulate");
    setPane("setup");
  }, [towns, plates]);

  const go = useCallback((m: Mode) => { setMode(m); head.set({ t: 0, playing: false }); show(null); setPane(m === "simulate" ? "setup" : "impact"); top.current?.scrollTo({ top: 0 }); }, [head, show]);
  const back = useCallback(() => { head.set({ t: 0, playing: false }); show(null); }, [head, show]);
  // A link opens its own earthquake.
  useEffect(() => {
    const open = () => {
      const link = fromLink(window.location.hash);
      if (!link) return;
      setOwn(link.alertAt);
      const q = link.quake;
      if (modeOf(q) === "simulate") setSetup({ lat: q.lat, lon: q.lon, mag: Math.max(5, Math.min(9, q.mag)), depth: Math.max(2, Math.min(200, Math.round(q.depth))), strike: q.strike ?? 0, line: q.strike !== undefined, name: q.place || whereabouts(q, towns) });
      pick(q);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [pick, towns]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== " " || (e.target as HTMLElement).closest("input, select, button, textarea, summary, a")) return;
      e.preventDefault();
      if (picked && !picked.draft) head.toggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [picked, head]);

  const open = useMemo(() => (picked ? alertTime(picked, stations, times) : null), [picked, stations, times]);
  const alert = own ?? open;
  const impact = useImpact(picked, times, alert, needs, sites);
  const { shaking } = impact;
  const rows = useMemo(() => (picked && shaking ? townsFor(picked, towns, times, 7, shaking) : []), [picked, towns, times, shaking]);
  const selected = useMemo(() => (chosen ? impact.impact?.hits.find((h) => same(h) === chosen) ?? aside : null), [chosen, aside, impact.impact]);
  const select = useCallback((h: Hit | null) => { setChosen(h && same(h)); setAside(h?.verdict === "calm" ? h : null); }, []);
  const counts = useMemo(() => {
    const n = new Map<Group, number>();
    for (const h of impact.impact?.hits ?? []) { const g = KINDS[h.kind].group; n.set(g, (n.get(g) ?? 0) + 1); }
    return n;
  }, [impact.impact]);
  const only = useCallback((g: Group) => setGroups((now) => (now.size === 1 && now.has(g) ? new Set(ALL_GROUPS) : new Set([g]))), []);
  const mine = useMemo<CityRow | null>(() => {
    if (!picked || !place || !shaking) return null;
    const km = distanceKm(picked, place);
    return km > 1500 ? null : { name: place.name, country: "", km, lat: place.lat, lon: place.lon, mmi: shaking(place, km), s: times.s(km, picked.depth) };
  }, [picked, place, times, shaking]);

  // Aftershocks come over days, not seconds: the waves and the lifelines step aside for them.
  const later = picked !== null && !picked.draft && pane === "after";
  useEffect(() => { if (later) head.set({ t: END, playing: false }); }, [later, head]);
  const playing = picked !== null && !picked.draft && !later;
  const tabs: [Pane, string][] = [...(mode === "simulate" ? [["setup", "Set up"] as [Pane, string]] : []), ["impact", "Impact"], ["after", "Aftershocks"], ["depth", "Underground"]];
  return (
    <main id="main" className={`watch world ${playing ? "" : "watch--quiet"}`}>
      <h1 className="sr-only">Earthquakes around the world</h1>
      <div className="stage" ref={stage}>
        <Globe stations={stations.at} towns={towns} past={mode === "past" ? past : NOTHING} recent={mode === "live" ? feed.quakes : NOTHING} newest={mode === "live" && !picked ? feed.quakes[0] ?? null : null}
          times={times} picked={picked} head={head} layers={layers} place={place} onPick={pick} impact={impact} groups={later ? NO_GROUPS : groups} needs={needs} selected={selected} onSelect={select}
          onPlace={setting ? moveTo : null} onHere={moveTo} after={later ? after : null} />
        {!later && <Chips groups={groups} counts={counts} onChange={setGroups} />}
        {playing && <Board head={head} alert={alert} rows={rows} mine={mine} />}
        <NewQuake feed={feed} onPick={pick} />
        <Legend layers={layers} onChange={setLayers} />
      </div>
      <aside className="side" aria-label="Earthquakes" ref={top}>
        <nav className="switch" aria-label="What to look at">
          {([["live", "Live", "Now, worldwide"], ["past", "Past", "Since 1950"], ["simulate", "Simulate", "Start your own"]] as const).map(([id, label, note]) => (
            <button key={id} type="button" aria-pressed={mode === id} onClick={() => go(id)}><strong>{label}</strong><small>{note}</small></button>
          ))}
        </nav>
        {picked && !setting && (
          <section className="event" aria-label="Selected earthquake">
            {mode !== "simulate" && <button type="button" className="link back" onClick={back}>{mode === "live" ? "Back to all live earthquakes" : "Back to past earthquakes"}</button>}
            <div className="event__top">
              <p className="event__mag"><span className="sr-only">Magnitude </span>{picked.mag.toFixed(1)}</p>
              <div><p className="event__where">{picked.place || "Unnamed place"}</p><p className="event__sub">{picked.time ? ago(Date.now() - picked.time) : picked.year || "Simulated"}, {Math.round(picked.depth)} km deep</p></div>
            </div>
          </section>
        )}
        {(picked || mode === "simulate") && <Tabs tabs={tabs} at={pane} onChange={setPane} />}
        <div className="pane" id="pane" {...(picked || mode === "simulate" ? { role: "tabpanel", "aria-labelledby": `tab-${pane}` } : {})}>
          {setting ? <SimulatePanel setup={setup} onChange={setSetup} onStart={start} ready={picked !== null} />
            : !picked ? (mode === "live" ? <LivePanel feed={feed} towns={towns} place={place} onPick={pick} /> : mode === "past" ? <PastPanel past={past} onPick={pick} /> : null)
            : pane === "impact" ? <ImpactPanel quake={picked} state={impact} times={times} alert={{ at: alert, own, open, set: setOwn }} needs={needs} onNeeds={setNeeds} sites={sites} onSites={setSites} onGroup={only} onSelect={select} onMode={go} />
            : pane === "after" ? <AftershockPanel key={picked.id} quake={picked} towns={rows} onAfter={setAfter} />
            : <DepthSlice quake={picked} times={times} head={head} />}
        </div>
      </aside>
      {playing && <Deck head={head} alert={alert} />}
    </main>
  );
}

function Tabs({ tabs, at, onChange }: { tabs: [Pane, string][]; at: Pane; onChange: (p: Pane) => void }) {
  return (
    <div className="panes" role="tablist" aria-label="Details">
      {tabs.map(([id, label], i) => (
        <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={at === id} aria-controls="pane" tabIndex={at === id ? 0 : -1} onClick={() => onChange(id)}
          onKeyDown={(e) => {
            const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? tabs.length - 1 : 0;
            if (!step) return;
            const next = tabs[(i + step) % tabs.length]![0];
            onChange(next);
            document.getElementById(`tab-${next}`)?.focus();
          }}>{label}</button>
      ))}
    </div>
  );
}

/** What the colors mean, and the switches for the ground underneath. */
function Legend({ layers, onChange }: { layers: Layers; onChange: (l: Layers) => void }) {
  return (
    <div className="legend-dock">
      <div className="scale" role="img" aria-label="Shaking colors, from weak to violent">
        <span className="scale__bar" style={{ background: `linear-gradient(to right, ${HEAT.join(", ")})` }} />
        <span className="scale__words">{["Weak", "Light", "Strong", "Severe"].map((word, i) => <span key={word} style={{ left: `${(i / 3.5) * 100}%` }}>{word}</span>)}</span>
      </div>
      <details className="more">
        <summary>Map layers</summary>
        <fieldset className="layers">
          <legend className="sr-only">Show on the map</legend>
          {([["shaking", "Shaking", "mark--shaking"], ["people", "Where people live", "mark--people"], ["stations", "Seismic stations", "mark--station"], ["plates", "Plate edges", "mark--plate"]] as const).map(([id, label, mark]) => (
            <label key={id}><input type="checkbox" checked={layers[id]} onChange={(e) => onChange({ ...layers, [id]: e.target.checked })} /><i className={`mark ${mark}`} />{label}</label>
          ))}
        </fieldset>
      </details>
    </div>
  );
}

/** Which lifelines are on the map. */
function Chips({ groups, counts, onChange }: { groups: Set<Group>; counts: Map<Group, number>; onChange: (g: Set<Group>) => void }) {
  const flip = (g: Group) => { const next = new Set(groups); if (!next.delete(g)) next.add(g); onChange(next); };
  const shown = GROUPS.filter((g) => g.id !== "sites" || counts.has("sites"));
  return (
    <div className="chips" role="group" aria-label="Lifelines on the map">
      {shown.map(({ id, label }) => (
        <button key={id} type="button" className="chip" aria-pressed={groups.has(id)} title="Show or hide. Double-click to see only these." onClick={() => flip(id)} onDoubleClick={() => onChange(new Set([id]))}>
          {label}{counts.has(id) && <small>{counts.get(id)!.toLocaleString("en-US")}</small>}
        </button>
      ))}
      <button type="button" className="chip chip--all" onClick={() => onChange(new Set(groups.size ? [] : ALL_GROUPS))}>{groups.size ? "Hide all" : "Show all"}</button>
    </div>
  );
}

/** Play, scrub and speed. */
function Deck({ head, alert }: { head: Playhead; alert: number | null }) {
  const [t, playing, speed] = [useTime(head), usePlaying(head), useSpeed(head)];
  return (
    <div className="deck">
      <div className="player">
        <button type="button" className="play" onClick={head.toggle} aria-label={playing ? "Pause" : t >= END ? "Play again" : "Play"}>
          <svg viewBox="0 0 20 20" aria-hidden="true">{playing ? <path d="M5 3h3.6v14H5zM11.4 3H15v14h-3.6z" /> : <path d="M5 2.5v15l12-7.5z" />}</svg>
        </button>
        <div className="scrub">
          <div className="scrub__marks" aria-hidden="true">{alert !== null && <span className="scrub__alert" style={{ left: `${(alert / END) * 100}%` }}>First alert</span>}</div>
          <input type="range" aria-label="Seconds since the earthquake began" min={0} max={END} step={0.1} value={t}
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
      <h2 id="board" className={rows.length || mine ? "sign__title" : "sign__title sign__title--only"}>{rows.length || mine ? "Seconds until shaking" : "No large town would feel this"}</h2>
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
