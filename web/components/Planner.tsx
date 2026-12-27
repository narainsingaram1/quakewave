"use client";
import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";
import { json } from "@/lib/api";
import { ago, whereabouts } from "@/lib/format";
import { usePlace, type Place } from "@/lib/place";
import { useRecent, type Recent } from "@/lib/recent";
import { intensity, MATTERS, shakingEffect, shakingWord } from "@/lib/shaking";
import { distanceKm } from "@/lib/traveltime";
import { felt, readQuakes, readTowns, search, SPARSE_KM, Stations, WorldTimes, type Forecast, type Point, type Town, type WorldQuake, type WorldTable } from "@/lib/world";
import { BANDS, key, NO_NETWORK, WorldMap } from "./WorldMap";

interface Base { towns: Town[]; times: WorldTimes; stations: Stations; quakes: WorldQuake[] }

export function Planner() {
  const [base, setBase] = useState<Base | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    Promise.all([
      json<Parameters<typeof readTowns>[0]>("/data/world/cities.json"),
      json<WorldTable>("/data/world/times.json"),
      json<{ at: number[] }>("/data/world/stations.json"),
      json<Parameters<typeof readQuakes>[0]>("/data/world/quakes.json"),
    ])
      .then(([towns, table, stations, quakes]) => setBase({ towns: readTowns(towns), times: new WorldTimes(table), stations: new Stations(stations.at), quakes: readQuakes(quakes) }))
      .catch(() => setFailed(true));
  }, []);
  if (failed) return <main id="main" className="loading" role="alert">The earthquake data did not load. Reload the page to try again.</main>;
  if (!base) return <main id="main" className="loading">Loading the world&rsquo;s earthquakes</main>;
  return <Plan {...base} />;
}

const none: Forecast[] = [];

function Plan({ towns, times, stations, quakes }: Base) {
  const [place, setPlace] = usePlace();
  const [focus, setFocus] = useState<string | null>(null);
  const recent = useRecent();
  const past = useMemo(() => (place ? felt(place, quakes, stations, times) : none), [place, quakes, stations, times]);
  const hard = past.filter((o) => o.mmi >= MATTERS);
  const known = hard.filter((o) => o.warning !== null);
  const reach = useMemo(() => (place ? stations.fourth(place, 2000) : 0), [place, stations]);
  const choose = (p: Point) => setPlace({ lat: p.lat, lon: p.lon, name: whereabouts(p, towns) });

  return (
    <main id="main" className="page plan">
      <h1>How much warning would you get?</h1>
      <p className="lead">Pick anywhere on Earth. We take every large earthquake since 1950 and work out how hard each would shake you today, and how many seconds ahead the world&rsquo;s open seismic stations could tell you.</p>
      <Picker place={place} towns={towns} onChoose={choose} onTown={(t) => setPlace({ lat: t.lat, lon: t.lon, name: t.name })} onForget={() => setPlace(null)} />

      <div className="plan__top">
        <div>
          <div className="plan__map">
            <WorldMap place={place} stations={stations} times={times} past={past} recent={recent.quakes} towns={towns} focus={focus} onPick={choose} />
          </div>
          <ul className="bands" aria-label="Map colors">
            {place && BANDS.map((b) => <li key={b.label}><span style={{ background: `rgba(${b.fill.join(",")})` }} />{b.label}</li>)}
            {place && <li><span style={{ background: `rgba(${NO_NETWORK.join(",")})` }} />Too few open stations</li>}
            <li><span className="bands__dot" />Last 24 hours</li>
          </ul>
          <p className="aside">{place ? `Colors show the warning ${place.name} would get from an earthquake starting at each point. Stars are past earthquakes. Click the map to move your place.` : "Click the map or search to choose your place."} Map data: Natural Earth. Earthquakes: USGS.</p>
        </div>
        {place ? (
          <section className="plan__list" aria-labelledby="past">
            <h2 id="past">{headline(hard.length, known)}</h2>
            {reach > SPARSE_KM && <p className="sparse">{reach === Infinity ? "There are fewer than four open stations within 2,000 km." : `The fourth-nearest open station is ${Math.round(reach)} km away.`} That is too sparse for a fast warning. Your country may run its own network without sharing the data, so check for an official alert service.</p>}
            {past.length > 0 && <Past results={past} onFocus={setFocus} />}
          </section>
        ) : <Latest quakes={recent.quakes} state={recent.state} place={null} />}
      </div>

      {place && <Latest quakes={recent.quakes} state={recent.state} place={place} />}
      {place && <Actions hard={known} place={place} />}

      <section className="plan__limits">
        <h2>How far to trust this</h2>
        <p>This is what open data could do, not what your country&rsquo;s alert service does. Warning times assume every listed station is working, streams without delay, and is processed as fast as QuakeWave managed in Southern California. On six earthquakes in Italy and New Zealand, four alerts came within about 2 seconds of this estimate and two came 4 and 8 seconds later. <Link href="/results#world">See them all.</Link></p>
        <p>Shaking comes from size and distance alone. It was checked against real records in California only, where it was within one level four times in five. Soft soil shakes harder, and deep earthquakes and those along ocean trenches can differ more. Very large earthquakes are treated as a point, so near a long rupture the shaking would be stronger. <Link href="/results#shaking">See the comparison.</Link></p>
      </section>
    </main>
  );
}

function headline(hard: number, known: Forecast[]): string {
  if (!hard) return "No earthquake since 1950 would shake you hard";
  const n = hard === 1 ? "One earthquake would shake you hard" : `${hard} earthquakes would shake you hard`;
  if (!known.length) return `${n}, with no open network to warn you`;
  const early = known.filter((o) => o.warning! >= 10).length;
  return `${n}. ${early || "None"} would give you 10 seconds or more`;
}

function Picker({ place, towns, onChoose, onTown, onForget }: { place: Place | null; towns: Town[]; onChoose: (p: Point) => void; onTown: (t: Town) => void; onForget: () => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const found = useMemo(() => search(towns, text), [towns, text]);
  const show = open && text.trim().length > 1;
  const take = (t: Town) => { onTown(t); setText(""); setOpen(false); setNote(""); };
  const locate = () => {
    if (!navigator.geolocation) { setNote("This browser cannot share a location. Search for a city or click the map."); return; }
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => { setBusy(false); setNote(""); onChoose({ lat: coords.latitude, lon: coords.longitude }); },
      () => { setBusy(false); setNote("Your location was not available. Search for a city or click the map."); },
      { timeout: 10_000, maximumAge: 600_000 },
    );
  };
  return (
    <div className="picker">
      <div className="field finder">
        <label htmlFor={id}>Search for a city</label>
        <input id={id} type="text" role="combobox" autoComplete="off" value={text} placeholder={place?.name ?? "Tokyo, Istanbul, Santiago"}
          aria-expanded={show} aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={show && found[at] ? `${id}-${at}` : undefined}
          onChange={(e) => { setText(e.target.value); setAt(0); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); setAt((n) => Math.max(0, Math.min(found.length - 1, n + (e.key === "ArrowDown" ? 1 : -1)))); }
            else if (e.key === "Enter" && show && found[at]) take(found[at]);
            else if (e.key === "Escape") setOpen(false);
          }} />
        <ul id={`${id}-list`} role="listbox" aria-label="Cities" className="finder__list" hidden={!show}>
          {found.map((t, i) => (
            <li key={`${t.name}${t.lat}${t.lon}`} id={`${id}-${i}`} role="option" aria-selected={i === at} onMouseDown={(e) => { e.preventDefault(); take(t); }} onMouseEnter={() => setAt(i)}>
              {t.name}<small>{t.country}</small>
            </li>
          ))}
          {show && !found.length && <li className="finder__none">No city by that name. Try a larger one nearby, or click the map.</li>}
        </ul>
      </div>
      <button type="button" className="button" onClick={locate} disabled={busy}>{busy ? "Finding you" : "Use my location"}</button>
      {place && <button type="button" className="button button--quiet" onClick={onForget}>Forget {place.name}</button>}
      <p className="picker__note" role="status">{note || "Your place stays in this browser. It is never sent anywhere."}</p>
    </div>
  );
}

/** The last day's earthquakes. With a place, how each one felt there. */
function Latest({ quakes, state, place }: { quakes: Recent[]; state: "loading" | "ok" | "failed"; place: Place | null }) {
  const top = useMemo(() => [...quakes].sort((a, b) => b.mag - a.mag).slice(0, 8), [quakes]);
  const here = place ? quakes.filter((q) => { const km = distanceKm(q, place); return km < 1500 && intensity(q.mag, km, q.depth) >= 2.5; }) : [];
  return (
    <section className={place ? "" : "plan__list"} aria-labelledby="latest">
      <h2 id="latest">{state === "loading" ? "Loading the last 24 hours" : `${quakes.length} earthquakes in the last 24 hours`}</h2>
      {state === "failed" && <p className="error" role="status">The USGS feed did not answer. Trying again each minute.</p>}
      {place && state !== "loading" && <p>{here.length ? `${here.length === 1 ? "One" : here.length} may have been felt in ${place.name}: ${here.slice(0, 3).map((q) => `${q.mag.toFixed(1)}, ${q.place}`).join("; ")}.` : `None was likely to be felt in ${place.name}.`}</p>}
      <table className="table past">
        <thead><tr><th scope="col">Largest</th><th scope="col" className="num">Size</th><th scope="col" className="num">When</th></tr></thead>
        <tbody>
          {top.map((q) => (
            <tr key={q.id}><th scope="row"><a href={q.url}>{q.place}</a></th><td className="num">{q.mag.toFixed(1)}</td><td className="num">{ago(Date.now() - q.time)}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="aside">Listed by the USGS some minutes after each one, so this is news and not a warning.</p>
    </section>
  );
}

function Past({ results, onFocus }: { results: Forecast[]; onFocus: (id: string | null) => void }) {
  const [all, setAll] = useState(false);
  const shown = results.slice(0, all ? 60 : 8);
  return (
    <>
      <table className="table past">
        <thead><tr><th scope="col">Earthquake</th><th scope="col">Shaking</th><th scope="col" className="num">Warning</th></tr></thead>
        <tbody>
          {shown.map((o) => (
            <tr key={key(o)} className={o.mmi >= MATTERS ? "" : "past__light"} onMouseEnter={() => onFocus(key(o))} onMouseLeave={() => onFocus(null)}>
              <th scope="row">{o.quake.year}, magnitude {o.quake.mag.toFixed(1)}<small>{o.quake.place ? `${o.quake.place}, ` : ""}{Math.round(o.km)} km from you</small></th>
              <td title={shakingEffect(o.mmi)}>{shakingWord(o.mmi)}</td>
              <td className="num">{o.warning === null ? "No network" : o.warning < 1 ? "None" : `${Math.floor(o.warning)} s`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {results.length > 8 && <button type="button" className="button past__more" onClick={() => setAll(!all)}>{all ? "Show fewer" : results.length > 60 ? "Show the top 60" : `Show all ${results.length}`}</button>}
    </>
  );
}

interface Action { id: number; name: string; needs: number }

const START: Action[] = [
  { id: 1, name: "Drop, cover and hold on", needs: 5 },
  { id: 2, name: "Open fire station doors", needs: 10 },
  { id: 3, name: "Stop an elevator at the next floor", needs: 15 },
  { id: 4, name: "Pause surgery safely", needs: 20 },
  { id: 5, name: "Slow a train", needs: 30 },
];

/** Which protective steps would have finished before the shaking. */
function Actions({ hard, place }: { hard: Forecast[]; place: Place }) {
  const [actions, setActions] = useState(START);
  const [delay, setDelay] = useState(3);
  const change = (id: number, patch: Partial<Action>) => setActions((a) => a.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const number = (v: string, max: number) => Math.min(max, Math.max(0, Math.round(Number(v) || 0)));
  return (
    <section aria-labelledby="actions">
      <h2 id="actions">What could you finish in time?</h2>
      <p>{hard.length ? `Checked against the ${hard.length === 1 ? "one earthquake" : `${hard.length} earthquakes`} since 1950 that would shake ${place.name} moderately or harder and began near enough open stations.` : `No past earthquake here can be checked, because none was both strong enough and near enough open stations.`} The times are starting guesses. Replace them with ones you have measured.</p>
      <label className="field delay">
        <span>Seconds for the alert to reach you</span>
        <input type="number" min={0} max={60} value={delay} onChange={(e) => setDelay(number(e.target.value, 60))} />
      </label>
      <div className="scroll">
        <table className="table actions">
          <thead><tr><th scope="col">Action</th><th scope="col">Seconds it takes</th><th scope="col">Finished before the shaking</th><th scope="col"><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>
            {actions.map((a) => {
              const done = hard.filter((o) => o.warning! - delay >= a.needs).length;
              return (
                <tr key={a.id}>
                  <td><input className="cell" aria-label="Action" value={a.name} placeholder="Name this action" onChange={(e) => change(a.id, { name: e.target.value })} /></td>
                  <td><input className="cell cell--num" type="number" min={0} max={300} aria-label={`Seconds to ${a.name || "finish"}`} value={a.needs} onChange={(e) => change(a.id, { needs: number(e.target.value, 300) })} /></td>
                  <td>
                    <span className="tally">
                      <span className="tally__bar" aria-hidden="true"><i style={{ width: `${hard.length ? (done / hard.length) * 100 : 0}%` }} /></span>
                      {hard.length ? `${done} of ${hard.length} in time` : "Nothing to check"}
                    </span>
                  </td>
                  <td><button type="button" className="button button--quiet" aria-label={`Remove ${a.name || "this action"}`} onClick={() => setActions((x) => x.filter((y) => y.id !== a.id))}>Remove</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button type="button" className="button" onClick={() => setActions((a) => [...a, { id: Math.max(0, ...a.map((x) => x.id)) + 1, name: "", needs: 10 }])}>Add an action</button>
    </section>
  );
}
