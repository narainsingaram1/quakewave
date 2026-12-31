"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { csv, KINDS, MOST_SITES, NEEDS, readSites, sooner, tally, toLink, type Asset, type Group, type Hit, type Needs, type People, type Shaking } from "@/lib/impact";
import { VERDICT } from "@/lib/pins";
import type { Shock } from "@/lib/play";
import { shakingWord } from "@/lib/shaking";
import { heat } from "@/lib/theme";
import type { Impact, ImpactState } from "@/lib/useImpact";
import type { WorldTimes } from "@/lib/world";
import { Badge } from "./AssetCard";

/** Rounded to two figures, because the estimate is no better than that. */
export function about(n: number): string {
  if (n < 100) return n < 1 ? "0" : "under 100";
  const p = 10 ** (Math.floor(Math.log10(n)) - 1);
  const r = Math.round(n / p) * p;
  return r >= 1e6 ? `${(r / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} million` : r.toLocaleString("en-US");
}

export interface AlertSetting { at: number | null; own: number | null; open: number | null; set: (v: number | null) => void }

export function ImpactPanel({ quake, state, alert, needs, onNeeds, sites, onSites, onGroup, onSelect, onMode, times }: {
  quake: Shock; state: ImpactState; times: WorldTimes; alert: AlertSetting; needs: Needs; onNeeds: (n: Needs) => void;
  sites: Asset[]; onSites: (s: Asset[]) => void; onGroup: (g: Group) => void; onSelect: (h: Hit) => void;
  onMode: (m: "past" | "simulate") => void;
}) {
  const [asking, setAsking] = useState(false);
  const { impact } = state;
  return (
    <div className="impact">
      {state.state === "loading" && <p className="impact__wait" role="status">Counting people and places</p>}
      {state.state === "failed" && <p className="error" role="alert">The population and infrastructure files did not load. Reload the page to try again.</p>}
      {impact && <Exposed people={impact.people} onMode={onMode} />}
      {impact && <Assumptions alert={alert} state={state} quake={quake} />}
      {impact && state.shaking && alert.at !== null && impact.people.warned && <Sooner quake={quake} impact={impact} shaking={state.shaking} times={times} at={alert.at} needs={needs} />}
      {impact && impact.hits.length > 0 && <Lifelines hits={impact.hits} needs={needs} onNeeds={onNeeds} onGroup={onGroup} timed={alert.at !== null} />}
      {impact && <First hits={impact.hits} onSelect={onSelect} />}
      <div className="impact__tools">
        <button type="button" className="button" onClick={() => setAsking(true)}>{sites.length ? `Your sites (${sites.length})` : "Add your sites"}</button>
        <button type="button" className="button" disabled={!impact?.hits.length} onClick={() => impact && save(quake, csv(impact.hits, needs, shakingWord))}>Download list</button>
        <Share quake={quake} own={alert.own} />
      </div>
      <p className="impact__source">People: <a href="https://data.humdata.org/dataset/kontur-population-dataset">Kontur</a> (CC BY 4.0). Places: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; volunteers map it, so some places are missing or mislabeled. For planning and study only.</p>
      {asking && <Sites sites={sites} onSites={onSites} onClose={() => setAsking(false)} />}
    </div>
  );
}

/** The answer in one line, and everything it rests on folded away. */
function Assumptions({ alert, state, quake }: { alert: AlertSetting; state: ImpactState; quake: Shock }) {
  return (
    <details className="assume" open={alert.at === null}>
      <summary><span>{alert.at === null ? "No alert time yet" : `Alert ${alert.at.toFixed(alert.own === null ? 1 : 0)} s after it begins`}, shaking from {state.map ? "USGS" : "size and depth"}</span><em>Change</em></summary>
      <AlertTime alert={alert} />
      <Shake state={state} quake={quake} />
    </details>
  );
}

/** What a faster network would be worth here. */
function Sooner({ quake, impact, shaking, times, at, needs }: { quake: Shock; impact: Impact; shaking: Shaking; times: WorldTimes; at: number; needs: Needs }) {
  const gain = useMemo(() => (at > 2 ? [2, 5].filter((s) => s < at).map((s) => ({ s, ...sooner(quake, impact, shaking, times, at, needs, s) })) : []), [quake, impact, shaking, times, at, needs]);
  const worth = gain.filter((g) => g.people >= 100 || g.places > 0);
  if (!worth.length) return null;
  return (
    <section aria-labelledby="sooner">
      <h2 id="sooner">What faster alerts would change</h2>
      <ul className="gain">{worth.map((g) => <li key={g.s}><strong>{g.s} s sooner</strong><span>{g.people >= 100 ? `${about(g.people)} more people get a warning` : ""}{g.people >= 100 && g.places > 0 ? ", and " : ""}{g.places > 0 ? `${g.places.toLocaleString("en-US")} more places have time to act` : ""}</span></li>)}</ul>
    </section>
  );
}

function AlertTime({ alert }: { alert: AlertSetting }) {
  return (
    <section className="alertat">
      <label htmlFor="alert-at">Alert goes out</label>
      <span><input id="alert-at" type="number" min={0} max={300} step={1} value={alert.own ?? ""} placeholder={alert.open === null ? "?" : alert.open.toFixed(1)}
        onChange={(e) => { const v = e.target.value === "" ? null : Math.min(300, Math.max(0, Number(e.target.value))); alert.set(v === null || Number.isFinite(v) ? v : null); }} /> s after it begins</span>
      <p>{alert.own !== null ? <>Your own figure. <button type="button" className="link" onClick={() => alert.set(null)}>{alert.open === null ? "Clear it" : `Use open stations, ${alert.open.toFixed(1)} s`}</button></>
        : alert.open !== null ? "What open stations could manage. Type your own network’s time to compare."
        : "Too few open stations here. Type how fast your own network alerts to see who would be warned."}</p>
    </section>
  );
}

function Shake({ state, quake }: { state: ImpactState; quake: Shock }) {
  const big = quake.mag >= 7.5 && !state.map;
  return (
    <section className="shakefrom">
      {state.hasMap && (
        <fieldset className="modes">
          <legend>Shaking from</legend>
          {([["shakemap", "USGS ShakeMap"], ["estimate", "Size and depth"]] as const).map(([id, label]) => (
            <label key={id}><input type="radio" name="shaking-from" checked={state.source === id} onChange={() => state.setSource(id)} /><span>{label}</span></label>
          ))}
        </fieldset>
      )}
      <p>{state.map ? "USGS drew this map from recordings, soil and the fault." : `Worked out from size and depth alone. People counts are usually within about two times what USGS found, sometimes further off.${big ? " An earthquake this large breaks a long fault, so shaking near the fault is underestimated." : ""}`}</p>
    </section>
  );
}

function Exposed({ people, onMode }: { people: People; onMode: (m: "past" | "simulate") => void }) {
  const over = (least: number) => people.level.slice(least).reduce((a, b) => a + b, 0);
  const [moderate, strong] = [over(5), over(6)];
  const most = Math.max(...people.level);
  const w = people.warned;
  if (moderate < 1) return <section><h2>No one is known to live where it shakes moderately or harder</h2><p className="impact__note">It began far from towns, so there is nothing here to count.</p>
    <div className="examples">
      <button type="button" className="button button--primary" onClick={() => onMode("simulate")}>Simulate one</button>
      <button type="button" className="button" onClick={() => onMode("past")}>See past earthquakes</button>
    </div></section>;
  const all = w ? w.none + w.short + w.good : 0;
  return (
    <section aria-labelledby="people">
      <h2 id="people">{strong >= 1 ? <><b>{about(strong)}</b> people in strong shaking or worse</> : <><b>{about(moderate)}</b> people in moderate shaking</>}</h2>
      <ul className="levels">
        {[10, 9, 8, 7, 6, 5].filter((l) => people.level[l]! >= 1).map((l) => (
          <li key={l}><span>{shakingWord(l)}</span><i><b style={{ width: `${Math.max(1, (people.level[l]! / most) * 100)}%`, background: heat(l) }} /></i><span>{about(people.level[l]!)}</span></li>
        ))}
      </ul>
      {w && all > 0 && (
        <div className="warned">
          <div className="split" aria-hidden="true">{([["none", "blind"], ["short", "short"], ["good", "time"]] as const).map(([k, v]) => w[k] / all > 0.004 && <i key={k} style={{ flexGrow: w[k] / all, background: VERDICT[v].color }} />)}</div>
          <dl>
            <div><dt>No warning</dt><dd>{about(w.none)}</dd></div>
            <div><dt>Under 10 s</dt><dd>{about(w.short)}</dd></div>
            <div><dt>10 s or more</dt><dd>{about(w.good)}</dd></div>
          </dl>
        </div>
      )}
    </section>
  );
}

function Lifelines({ hits, needs, onNeeds, onGroup, timed }: { hits: Hit[]; needs: Needs; onNeeds: (n: Needs) => void; onGroup: (g: Group) => void; timed: boolean }) {
  const rows = tally(hits);
  const [editing, setEditing] = useState(false);
  const changed = rows.some((r) => needs[r.kind] !== NEEDS[r.kind]);
  return (
    <section aria-labelledby="lifelines">
      <h2 id="lifelines">{hits.length.toLocaleString("en-US")} places shaken. Would the alert come in time?</h2>
      <ul className="verdicts">{(timed ? ["time", "short", "blind"] as const : ["unknown"] as const).map((v) => <li key={v}><i style={{ background: VERDICT[v].color }} />{VERDICT[v].label}</li>)}</ul>
      <ul className="lifelines">
        {rows.map((r) => (
          <li key={r.kind}>
            <button type="button" className="lifelines__name" title="Show only these on the map" onClick={() => onGroup(KINDS[r.kind].group)}><Badge kind={r.kind} color="#9fb2ba" />{KINDS[r.kind].many}<strong>{r.all.toLocaleString("en-US")}</strong></button>
            <div className="split" role="img" aria-label={timed ? `${r.time} with enough time, ${r.short} too short, ${r.blind} with no warning` : "No alert time"}>
              {timed ? (["time", "short", "blind"] as const).map((v) => r[v] > 0 && <i key={v} style={{ flexGrow: r[v], background: VERDICT[v].color }} title={`${VERDICT[v].label}: ${r[v].toLocaleString("en-US")}`} />) : <i style={{ flexGrow: 1, background: VERDICT.unknown.color, opacity: 0.35 }} />}
            </div>
            <label className="lifelines__needs">{KINDS[r.kind].action}<span>{editing ? <input type="number" min={0} max={600} value={needs[r.kind]} aria-label={`Seconds to: ${KINDS[r.kind].action}`}
              onChange={(e) => onNeeds({ ...needs, [r.kind]: Math.min(600, Math.max(0, Math.round(Number(e.target.value) || 0))) })} /> : needs[r.kind]} s</span></label>
          </li>
        ))}
      </ul>
      <p className="impact__note">The seconds are planning guesses. <button type="button" className="link" onClick={() => setEditing(!editing)}>{editing ? "Done" : "Change them"}</button> {changed && <button type="button" className="link" onClick={() => onNeeds(NEEDS)}>Put them back</button>}</p>
    </section>
  );
}

/** Where help is likely to be needed first: hospitals, bridges, plants and dams, and your own sites. */
const FIRST = new Set<Hit["kind"]>(["hospital", "bridge", "airport", "plant", "dam", "refinery", "site"]);
function First({ hits, onSelect }: { hits: Hit[]; onSelect: (h: Hit) => void }) {
  // OpenStreetMap tags some clinics and offices as hospitals, so those known to take emergencies come first.
  const sure = hits.some((h) => h.kind === "hospital" && h.note);
  const named = hits.filter((h) => h.name && FIRST.has(h.kind) && !(sure && h.kind === "hospital" && !h.note));
  const taken = new Map<Hit["kind"], number>();
  const mixed = named.filter((h) => h.kind !== "site" && (taken.set(h.kind, (taken.get(h.kind) ?? 0) + 1), taken.get(h.kind)! <= (h.kind === "hospital" ? 3 : 1)));
  const list = [...named.filter((h) => h.kind === "site").slice(0, 5), ...mixed].slice(0, 10);
  if (!list.length) return null;
  return (
    <section aria-labelledby="first">
      <h2 id="first">Check these first</h2>
      <p className="impact__note">Your sites, then the hardest shaken of each kind.</p>
      <ul className="first">
        {list.map((h) => (
          <li key={`${h.kind}${h.osm}${h.lat}`}><button type="button" onClick={() => onSelect(h)}><Badge kind={h.kind} color={VERDICT[h.verdict].color} /><span>{h.name}</span><small>{shakingWord(h.mmi)}{h.warning !== null && (h.warning < 1 ? ", no warning" : `, ${Math.floor(h.warning)} s`)}</small></button></li>
        ))}
      </ul>
    </section>
  );
}

function save(q: Shock, text: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = `quakewave-m${q.mag.toFixed(1)}-${(q.place || "earthquake").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function Share({ quake, own }: { quake: Shock; own: number | null }) {
  const [said, setSaid] = useState("");
  const copy = () => {
    const url = `${window.location.origin}${window.location.pathname}${toLink(quake, own)}`;
    const shown = () => { window.history.replaceState(null, "", url); setSaid("The link is in the address bar"); };
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => setSaid("Copied"), shown);
    else shown();
  };
  useEffect(() => { if (!said) return; const id = setTimeout(() => setSaid(""), 3000); return () => clearTimeout(id); }, [said]);
  return <button type="button" className="button" onClick={copy}><span aria-live="polite">{said || "Copy link"}</span></button>;
}

function Sites({ sites, onSites, onClose }: { sites: Asset[]; onSites: (s: Asset[]) => void; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(() => sites.map((s) => [/[",\n]/.test(s.name) ? `"${s.name.replaceAll('"', '""')}"` : s.name, s.lat, s.lon, s.needs ?? ""].join(",").replace(/,$/, "")).join("\n"));
  const [note, setNote] = useState("");
  useEffect(() => { box.current?.showModal(); }, []);
  const use = () => {
    const { sites: got, skipped } = readSites(text);
    if (text.trim() && !got.length) { setNote("None of these rows has a latitude and longitude this page can read."); return; }
    onSites(got);
    if (skipped) setNote(`Saved ${got.length}. ${skipped} ${skipped === 1 ? "row was" : "rows were"} left out: no usable position, or over the limit of ${MOST_SITES.toLocaleString("en-US")}.`);
    else onClose();
  };
  return (
    <dialog ref={box} className="dialog dialog--sites" aria-labelledby="sites-title" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); use(); }}>
        <h2 id="sites-title">Your sites</h2>
        <p>One on each line: name, latitude, longitude, and seconds your action needs if you know it. Paste from a spreadsheet or open a CSV file. The list stays in this browser and is never sent anywhere.</p>
        <textarea rows={8} spellCheck={false} aria-label="Your sites" value={text} placeholder={"Oakland depot, 37.80, -122.27, 12\nReno warehouse, 39.53, -119.81"} onChange={(e) => setText(e.target.value)} />
        <input type="file" accept=".csv,.tsv,.txt,text/csv" aria-label="Open a CSV file" onChange={(e) => { const f = e.target.files?.[0]; if (!f) return; if (f.size > 2e6) setNote("That file is over 2 MB. Split it into smaller lists."); else void f.text().then(setText); }} />
        {note && <p role="status">{note}</p>}
        <div className="dialog__buttons"><button type="submit" className="button button--primary">Save sites</button><button type="button" className="button" onClick={onClose}>Close</button></div>
      </form>
    </dialog>
  );
}
