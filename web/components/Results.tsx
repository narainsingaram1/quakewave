"use client";
import { useEffect, useState } from "react";
import { json } from "@/lib/api";
import { day, percent, town, type Benchmark, type Range } from "@/lib/benchmark";
import type { AftershockFile } from "@/lib/aftershocks";
import { intensity } from "@/lib/shaking";
import { distanceKm } from "@/lib/traveltime";
import { ALERT_OVERHEAD, WorldTimes, type WorldTable } from "@/lib/world";
import type { City, Site } from "@/lib/types";
import { Legend, Scatter, ShareBars } from "./Charts";

const MODEL = "#1b62b5";
const CLASSIC = "#d07f00";

export function Results() {
  const [data, setData] = useState<{ b: Benchmark; cities: City[]; shaking: Shaken[]; abroad: Abroad | null; times: WorldTimes; exposed: Exposure[]; after: AftershockFile | null } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    Promise.all([json<Benchmark>("/data/benchmark.json"), json<{ targets: City[] }>("/data/targets.json"),
      json<{ quakes: Shaken[] }>("/data/shaking.json").catch(() => ({ quakes: [] })), json<Abroad>("/data/abroad.json").catch(() => null), json<WorldTable>("/data/world/times.json"),
      json<{ quakes: Exposure[] }>("/data/exposure.json").catch(() => ({ quakes: [] })), json<AftershockFile>("/data/aftershocks.json").catch(() => null)])
      .then(([b, c, s, abroad, t, e, after]) => setData({ b, cities: c.targets, shaking: s.quakes, abroad, times: new WorldTimes(t), exposed: e.quakes, after }))
      .catch(() => setFailed(true));
  }, []);
  if (failed) return <main id="main" className="page"><h1>Results</h1><p>No benchmark has been run for this build. Run <code>make benchmark</code> and reload.</p></main>;
  if (!data) return <main id="main" className="loading">Loading results</main>;
  return <Report {...data} />;
}

const r = (x: Range, unit: string, digits = 1) => (x.n ? `${x.median!.toFixed(digits)}${unit}` : "none");

/** Forecast chances against what happened, from bench/aftershocks.py. */
function After({ file }: { file: AftershockFile }) {
  const { fitted, tested, scores } = file.test;
  const rows = [["Magnitude 5 or more, first week", "hour-week-5"], ["Magnitude 5 or more, first month", "hour-month-5"], ["Magnitude 6 or more, first month", "hour-month-6"], ["Something as large or larger, first month", "hour-month-larger"], ["Magnitude 5 or more, next month, forecast after a day", "day-month-5"]] as const;
  const bins = scores["hour-month-5"]!.bins;
  const whole = (x: number) => `${Math.round(x * 100)}%`;
  return (
    <section id="aftershocks">
      <h2>Aftershock forecasts</h2>
      <p>The forecast uses the model USGS uses for its public ones, fitted here on {fitted.toLocaleString("en-US")} earthquakes from 1980 to 2009. It was then tested on all {tested.toLocaleString("en-US")} of magnitude 6 or more from 2010 to 2024 that were not aftershocks themselves, using only what was known at the time.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="Aftershock forecasts against what happened">
        <table className="table">
          <thead><tr><th scope="col">Forecast</th><th scope="col">Expected</th><th scope="col">Happened</th><th scope="col">Count inside the 95% range</th><th scope="col">Better than always giving the average</th></tr></thead>
          <tbody>{rows.map(([label, key]) => { const s = scores[key]!; return <tr key={key}><th scope="row">{label}</th><td>{Math.round(s.expected)}</td><td>{s.happened}</td><td>{whole(s.inside)}</td><td>{s.skill < 0.03 ? "No" : `By ${whole(s.skill)}`}</td></tr>; })}</tbody>
        </table>
      </div>
      <p>Split into five groups from least to most likely, it gave {bins.map((b) => whole(b.said)).join(", ")} for a magnitude 5 within a month. It happened in {bins.map((b) => whole(b.was)).join(", ")}.</p>
      <p>It cannot tell which earthquake will be followed by a larger one. It gives about the same few percent each time, and that is how often it happens.</p>
      <p className="aside">Earthquakes of the same sequence are counted by distance, so some unrelated ones slip in. Magnitudes below 6, and shaking from aftershocks at a given town, have not been tested.</p>
    </section>
  );
}

interface Exposure { name: string; year: number; id: string; mag: number; depth: number; usgs: Counts; formula: Counts; shakemap: Counts | null }
interface Counts { strong: number; severe: number }

/** People in strong shaking, against what USGS PAGER published. From bench/exposure.py. */
function Exposed({ quakes }: { quakes: Exposure[] }) {
  const near = (get: (q: Exposure) => Counts | null) => quakes.filter((q) => { const x = (get(q)?.strong ?? 0) / q.usgs.strong; return x >= 0.5 && x <= 2; }).length;
  const people = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : n.toLocaleString("en-US"));
  const times = (c: Counts | null, q: Exposure) => (c ? `${people(c.strong)} (${(c.strong / q.usgs.strong).toFixed(2)}×)` : "No ShakeMap");
  return (
    <section id="people">
      <h2>How many people it reaches</h2>
      <p>The Watch page counts people in strong shaking or worse. We compared {quakes.length} well-known earthquakes, chosen before looking, with the counts USGS published. With a USGS ShakeMap, {near((q) => q.shakemap)} of {quakes.length} came within a factor of two. From size and depth alone, {near((q) => q.formula)} did.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="People exposed, compared with USGS">
        <table className="table">
          <thead><tr><th scope="col">Earthquake</th><th scope="col">USGS</th><th scope="col">QuakeWave with the ShakeMap</th><th scope="col">QuakeWave from size and depth</th></tr></thead>
          <tbody>{quakes.map((q) => <tr key={q.id}><th scope="row">{q.name} {q.year}, {q.mag.toFixed(1)}</th><td>{people(q.usgs.strong)}</td><td>{times(q.shakemap, q)}</td><td>{times(q.formula, q)}</td></tr>)}</tbody>
        </table>
      </div>
      <p>Amatrice stands out because USGS redrew its ShakeMap in 2020, much weaker, and its published count still uses the 2016 map. Four of the fourteen earthquakes on the list have no published count and are left out: Northridge, Kobe, Christchurch and Tohoku.</p>
      <p className="aside">The hospitals, bridges and other places come from OpenStreetMap and have not been checked. The seconds each action needs are planning guesses.</p>
    </section>
  );
}

/** What stations recorded in one earthquake, from bench/shaking.py. */
interface Shaken { id: string; title: string; lat: number; lon: number; depthKm: number; magnitude: number; stations: (Site & { mmi: number })[] }

/** Predicted minus recorded shaking at every station, in Mercalli levels. */
function misses(q: Shaken, magnitude: number): number[] {
  return q.stations.map((s) => intensity(magnitude, distanceKm(q, s), q.depthKm) - s.mmi).sort((a, b) => a - b);
}
const within = (e: number[]) => (e.length ? percent(e.filter((x) => Math.abs(x) <= 1).length / e.length) : "");
const lean = (e: number[]) => { const m = e[e.length >> 1]!; return Math.abs(m) < 0.05 ? "None" : `${Math.abs(m).toFixed(1)} too ${m > 0 ? "strong" : "weak"}`; };

function Strength({ quakes, b }: { quakes: Shaken[]; b: Benchmark }) {
  const every = quakes.flatMap((q) => misses(q, q.magnitude));
  return (
    <section id="shaking">
      <h2>How hard it shakes</h2>
      <p>The shaking shown on this site is an estimate from size and distance, using a formula published by Allen, Wald and Worden in 2012. We checked it against what {every.length} station records of four real earthquakes measured. {within(every)} were within one level on the ten-level Mercalli scale.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="Expected against recorded shaking">
        <table className="table">
          <thead><tr><th scope="col">Earthquake</th><th scope="col">Stations</th><th scope="col">Within one level</th><th scope="col">Typical error, in levels</th><th scope="col">Within one level, using our own size estimate</th></tr></thead>
          <tbody>
            {[...quakes].sort((x, y) => y.magnitude - x.magnitude).map((q) => {
              const e = misses(q, q.magnitude);
              const ours = b.showcase.find((s) => s.magnitude.toFixed(2) === q.magnitude.toFixed(2))?.finalMagnitude;
              return <tr key={q.id}><th scope="row">{q.title}, {q.magnitude.toFixed(1)}</th><td>{e.length}</td><td>{within(e)}</td><td>{lean(e)}</td><td>{ours ? `${within(misses(q, ours))}, sized at ${ours.toFixed(1)}` : ""}</td></tr>;
            })}
          </tbody>
        </table>
      </div>
      <p>The last column is what the Replays page has to work with. When the size comes out too high, so does the shaking: treat it as a guide to the order of places, not an exact level.</p>
      <p className="aside">Stations that barely rose above their background noise are left out, which favors places that shook harder. Local soil is not included.</p>
    </section>
  );
}

/** The same system on earthquakes elsewhere, from bench/abroad.py. */
interface Abroad {
  rows: { id: string; title: string; time: number; magnitude: number; depth: number; stations: number; fourthKm: number; alerted: boolean; falseAlerts: number; alertAfter?: number; firstMagnitude?: number; finalMagnitude?: number; finalErrorKm?: number }[];
  missing: { title: string; why: string }[];
}

function Elsewhere({ data, times }: { data: Abroad; times: WorldTimes }) {
  const rows = [...data.rows].sort((a, b) => a.fourthKm - b.fourthKm);
  const hits = rows.filter((x) => x.alerted).length;
  const wrong = rows.reduce((n, x) => n + x.falseAlerts, 0);
  return (
    <section id="world">
      <h2>Outside California</h2>
      <p>The detector learned only from Southern California. We ran it, unchanged, on large earthquakes in New Zealand, Italy and Greece, from a list fixed beforehand. It alerted on {hits} of {rows.length}, with {wrong || "no"} false {wrong === 1 ? "alert" : "alerts"} in the 45 seconds before each one. How close the stations are decides it, so the table is in that order.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="Earthquakes outside California">
        <table className="table">
          <thead><tr><th scope="col">Earthquake</th><th scope="col">Fourth-nearest station</th><th scope="col">First alert</th><th scope="col">Our map would say</th><th scope="col">First size</th><th scope="col">Final size</th><th scope="col">Location error</th></tr></thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x.id}><th scope="row">{x.title}, {x.magnitude.toFixed(1)}</th><td>{x.fourthKm} km</td><td>{x.alerted ? `${x.alertAfter!.toFixed(1)} s` : "None"}</td>
                <td>{(times.p(x.fourthKm, x.depth) + ALERT_OVERHEAD).toFixed(1)} s</td><td>{x.firstMagnitude?.toFixed(1) ?? ""}</td><td>{x.finalMagnitude?.toFixed(1) ?? ""}</td><td>{x.finalErrorKm !== undefined ? `${Math.round(x.finalErrorKm)} km` : ""}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="aside">
        {data.missing.length > 0 && `Could not be tested: ${data.missing.map((m) => `${m.title} (${m.why})`).join("; ")}. `}
        The Visso alert came late because a small shock seconds earlier confused the system. Each recording is under two minutes long, so this says little about false alerts over months of listening.
      </p>
    </section>
  );
}

function Report({ b, cities, shaking, abroad, times, exposed, after }: { b: Benchmark; cities: City[]; shaking: Shaken[]; abroad: Abroad | null; times: WorldTimes; exposed: Exposure[]; after: AftershockFile | null }) {
  const m = b.detectors.model;
  const c = b.detectors.stalta;
  const s = m.summary;
  const name = new Map(cities.map((x) => [x.id, x.name]));
  const must = m.earthquakes.filter((e) => e.magnitude >= b.qualifyingMagnitude);
  const ranked = [...must].sort((x, y) => y.magnitude - x.magnitude);
  const classic = new Map(c.earthquakes.map((e) => [e.id, e]));
  const latest = Math.ceil(Math.max(...[...m.earthquakes, ...c.earthquakes].map((e) => e.alertAfter ?? 0), 20) / 10) * 10;
  const cityPoints = must.flatMap((e) => (e.cities ?? []).filter((x) => x.km <= 300).map((x) => ({ e, x })));
  const quakeTip = (e: (typeof must)[number]) => <><strong>{e.magnitude.toFixed(1)} near {town(e.place)}</strong><span>{day(e.time)}</span></>;
  return (
    <main id="main" className="page">
      <h1>Does it work?</h1>
      <p className="lead">
        {b.quick ? "This is the quick version of the benchmark. " : ""}We replayed {s.earthquakes} real earthquakes the model had never seen, plus {Math.round(s.quietHours * 60)} minutes with no earthquakes.
        {" "}It raised an alert for {s.alerted} of the {s.qualifying} that were magnitude {b.qualifyingMagnitude} or larger, a median of {r(s.alertAfter, " seconds")} after they began,
        with {s.falseAlerts + s.quietFalseAlerts === 0 ? "no false alerts" : `${s.falseAlerts + s.quietFalseAlerts} false ${s.falseAlerts + s.quietFalseAlerts === 1 ? "alert" : "alerts"}`}.
      </p>

      <section>
        <h2>How much warning a city gets</h2>
        <p>Each dot is one city in one earthquake. The first alert usually comes too late for anywhere within about {r(s.blindKm, " km", 0)} of the source; beyond that, every extra kilometre buys time.</p>
        <Scatter width={1100} height={420} summary="Warning time against distance, one point per city per earthquake"
          x={{ min: 0, max: 300, ticks: [0, 50, 100, 150, 200, 250, 300], label: "Kilometres from the earthquake to the city" }}
          y={{ min: -20, max: 90, ticks: [-20, 0, 20, 40, 60, 80], label: "Seconds of warning" }}
          reference={{ from: [0, 0], to: [300, 0], label: "Below this line the shaking arrived first" }}
          series={[{ name: "Cities", color: MODEL, points: cityPoints.map(({ e, x }) => ({ x: x.km, y: Math.max(-20, Math.min(90, x.warning)), key: e.id + x.id, shape: x.warning > 0 ? "dot" as const : "ring" as const,
            label: `${name.get(x.id)}, ${x.km} km from a magnitude ${e.magnitude.toFixed(1)}: ${x.warning.toFixed(0)} seconds`,
            tip: <><strong>{name.get(x.id)}: {x.warning > 0 ? `${x.warning.toFixed(0)} s warning` : "no warning"}</strong><span>{e.magnitude.toFixed(1)} near {town(e.place)}, {x.km} km away</span></> })) }]} />
      </section>

      <section>
        <h2>How fast the first alert came</h2>
        <p>Every earthquake of magnitude {b.qualifyingMagnitude} or more, largest at the top. STA/LTA is the classic detector; it feeds the same alert logic, so any difference comes from the model.</p>
        <Legend items={[{ name: "QuakeWave model", color: MODEL }, { name: "STA/LTA", color: CLASSIC, shape: "ring" }]} />
        <Scatter width={1100} height={Math.max(320, ranked.length * 22 + 60)} summary="Seconds from the start of each earthquake to its first alert"
          x={{ min: 0, max: latest, ticks: Array.from({ length: latest / 10 + 1 }, (_, i) => i * 10), label: "Seconds after the earthquake began" }}
          y={{ min: -0.5, max: ranked.length - 0.5, label: "Magnitude", ticks: ranked.map((_, i) => ranked.length - 1 - i).filter((_, i) => i % Math.max(1, Math.round(ranked.length / 8)) === 0),
            format: (v) => ranked[ranked.length - 1 - v]?.magnitude.toFixed(1) ?? "" }}
          links={ranked.flatMap((e, i) => { const o = classic.get(e.id); return e.alertAfter !== undefined && o?.alertAfter !== undefined ? [{ key: e.id, x1: e.alertAfter, x2: o.alertAfter, y: ranked.length - 1 - i }] : []; })}
          series={[
            { name: "STA/LTA", color: CLASSIC, points: ranked.flatMap((e, i) => { const o = classic.get(e.id); return o?.alertAfter !== undefined ? [{ x: o.alertAfter, y: ranked.length - 1 - i, key: e.id, shape: "ring" as const, label: `STA/LTA, magnitude ${e.magnitude.toFixed(1)} near ${town(e.place)}: ${o.alertAfter} seconds`, tip: <>{quakeTip(e)}<span>STA/LTA: {o.alertAfter.toFixed(1)} s</span></> }] : []; }) },
            { name: "Model", color: MODEL, points: ranked.flatMap((e, i) => (e.alertAfter !== undefined ? [{ x: e.alertAfter, y: ranked.length - 1 - i, key: e.id, label: `Model, magnitude ${e.magnitude.toFixed(1)} near ${town(e.place)}: ${e.alertAfter} seconds`, tip: <>{quakeTip(e)}<span>Model: {e.alertAfter.toFixed(1)} s</span></> }] : [])) },
          ]} />
        <p className="aside">
          Missed by the model: {s.missed === 0 ? "none" : ranked.filter((e) => !e.alerted).map((e) => `${e.magnitude.toFixed(1)} near ${town(e.place)} (${day(e.time)})`).join("; ")}.
          {" "}Missed by STA/LTA: {c.summary.missed}.
        </p>
      </section>

      <section className="columns">
        <div>
          <h2>Finding the P-wave</h2>
          <p>Share of arrivals found at a single station, by how much signal the detector has seen.</p>
          <Legend items={[{ name: "QuakeWave model", color: MODEL }, { name: "STA/LTA", color: CLASSIC }]} />
          <ShareBars summary="Share of P-wave arrivals found" groups={([1, 2, 4] as const).map((t) => ({ name: `${t} second${t > 1 ? "s" : ""}`, bars: [
            { name: "QuakeWave model", value: m.stations[`recall${t}`], color: MODEL }, { name: "STA/LTA", value: c.stations[`recall${t}`], color: CLASSIC }] }))} />
          <p className="aside">
            On quiet recordings the model makes {m.stations.falsePicksPerStationDay} false picks per station per day and STA/LTA makes {c.stations.falsePicksPerStationDay}.
            An alert needs four stations to agree, which removes nearly all of them.
          </p>
        </div>
        <div>
          <h2>Estimating the size</h2>
          <p>Final estimate against the official catalog. Very large earthquakes come out low, because the first seconds of a rupture look alike. Rings are the replays on the Replays page, which the benchmark rules leave out.</p>
          <Scatter width={530} height={400} summary="Estimated magnitude against catalog magnitude"
            x={{ min: 3.8, max: 7.4, ticks: [4, 5, 6, 7], label: "Catalog magnitude" }} y={{ min: 3, max: 7.4, ticks: [3, 4, 5, 6, 7], label: "Our final estimate" }}
            reference={{ from: [3.8, 3.8], to: [7.4, 7.4], label: "Perfect match" }}
            series={[{ name: "Earthquakes", color: MODEL, points: [...must, ...b.showcase.filter((e) => !must.some((x) => x.id === e.id))].flatMap((e) => (e.finalMagnitude !== undefined ? [{ x: e.magnitude, y: e.finalMagnitude, key: e.id, shape: e.group === "replay" ? "ring" as const : "dot" as const, label: `Catalog ${e.magnitude.toFixed(1)}, estimate ${e.finalMagnitude.toFixed(1)}`,
              tip: <>{quakeTip(e)}<span>Estimated {e.finalMagnitude.toFixed(1)}</span></> }] : [])) }]} />
        </div>
      </section>

      {abroad && <Elsewhere data={abroad} times={times} />}

      {shaking.length > 0 && <Strength quakes={shaking} b={b} />}
      {exposed.length > 0 && <Exposed quakes={exposed} />}
      {after && <After file={after} />}

      {b.faults && (
        <section>
          <h2>When parts fail</h2>
          <p>{b.faults.note}</p>
          <div className="scroll" tabIndex={0} role="region" aria-label="Failure tests">
            <table className="table">
              <thead><tr><th scope="col">What we broke</th><th scope="col">First alert</th><th scope="col">Against a clean run</th><th scope="col">Packets lost</th><th scope="col">Duplicate alerts</th><th scope="col">What happened</th></tr></thead>
              <tbody>{b.faults.rows.map((f) => <tr key={f.name}><th scope="row">{f.name}</th><td>{f.firstAlert}</td><td>{f.change}</td><td>{f.lost}</td><td>{f.duplicates}</td><td>{f.detail}</td></tr>)}</tbody>
            </table>
          </div>
        </section>
      )}

      <section className="columns">
        <div>
          <h2>The numbers</h2>
          <table className="table">
            <thead><tr><td /><th scope="col">Model</th><th scope="col">STA/LTA</th></tr></thead>
            <tbody>
              <Compare label={`Alerted, magnitude ${b.qualifyingMagnitude} and up`} f={(d) => `${d.summary.alerted} of ${d.summary.qualifying}`} b={b} />
              <Compare label="False alerts" f={(d) => String(d.summary.falseAlerts + d.summary.quietFalseAlerts)} b={b} />
              <Compare label="Median time to alert" f={(d) => r(d.summary.alertAfter, " s")} b={b} />
              <Compare label={`Median warning, cities within ${b.cityKm} km`} f={(d) => r(d.summary.cityWarning, " s")} b={b} />
              <Compare label="Location error, first alert" f={(d) => r(d.summary.firstErrorKm, " km")} b={b} />
              <Compare label="Magnitude error, final" f={(d) => r(d.summary.finalMagnitudeError, "", 2)} b={b} />
              <Compare label="P-wave timing error" f={(d) => `${d.stations.timingMedianAbs} s`} b={b} />
            </tbody>
          </table>
          {b.system && (
            <>
              <h3>Speed</h3>
              <p>{b.system.note}</p>
              <table className="table">
                <thead><tr><th scope="col">Measure</th><th scope="col">Target</th><th scope="col">Measured</th></tr></thead>
                <tbody>{b.system.rows.map((x) => <tr key={x.measure}><th scope="row">{x.measure}</th><td>{x.target}</td><td>{x.value}{x.met ? "" : " (missed)"}</td></tr>)}</tbody>
              </table>
            </>
          )}
        </div>
        <div>
          <h2>Known limits</h2>
          <ul className="prose">
            <li>Places near the source get no warning. That is physics, not a bug.</li>
            <li>Very large earthquakes are underestimated: {magnitudeNote(b.showcase)}. The benchmark itself has none above {Math.max(...must.map((e) => e.magnitude)).toFixed(1)}, because its rules ask for isolated earthquakes.</li>
            <li>Network delay is simulated from a typical distribution, and processing adds {b.processingSeconds} s measured on one laptop.</li>
            <li>The full benchmark covers only Southern California, with 202 of its stations. Elsewhere there are the few earthquakes above.</li>
            <li>Offshore and border earthquakes have stations on one side only, so their locations are weaker.</li>
          </ul>
          <h3>Rules set before the results</h3>
          <ul className="prose">{b.rules.map((x) => <li key={x}>{x}</li>)}</ul>
          <h3>Checks before a model ships</h3>
          <ul className="prose">{b.promotion.map((p) => <li key={p.rule}><strong>{p.passed ? "Passed" : "Failed"}.</strong> {p.rule}: {p.value}.</li>)}</ul>
        </div>
      </section>

      <details className="stations">
        <summary>All {m.earthquakes.length} earthquakes</summary>
        <div className="scroll" tabIndex={0} role="region" aria-label="All earthquakes">
          <table className="table">
            <thead><tr><th scope="col">Date</th><th scope="col">Near</th><th scope="col">Magnitude</th><th scope="col">First alert</th><th scope="col">Location error</th><th scope="col">Estimate</th><th scope="col">STA/LTA alert</th></tr></thead>
            <tbody>
              {m.earthquakes.map((e) => (
                <tr key={e.id}>
                  <th scope="row">{day(e.time)}</th><td>{town(e.place)}</td><td>{e.magnitude.toFixed(1)}</td>
                  <td>{e.alerted ? `${e.alertAfter!.toFixed(1)} s` : e.magnitude >= b.qualifyingMagnitude ? "Missed" : "None needed"}</td>
                  <td>{e.finalErrorKm !== undefined ? `${e.finalErrorKm} km` : ""}</td><td>{e.finalMagnitude?.toFixed(1) ?? ""}</td>
                  <td>{classic.get(e.id)?.alertAfter !== undefined ? `${classic.get(e.id)!.alertAfter!.toFixed(1)} s` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <p className="aside">
        For context, ShakeAlert reported a 7.4% false alert rate and a 22.6% missed event rate for magnitude 4.5 and above in 2019 to 2023. It ran live, on different earthquakes and rules, so the numbers cannot be compared directly.
        {" "}Model {b.model}, earthquake list {b.listHash}. Station recall at 2 s: {percent(m.stations.recall2, 1)}.
      </p>
    </main>
  );
}

function Compare({ label, f, b }: { label: string; f: (d: Benchmark["detectors"]["model"]) => string; b: Benchmark }) {
  return <tr><th scope="row">{label}</th><td>{f(b.detectors.model)}</td><td>{f(b.detectors.stalta)}</td></tr>;
}

function magnitudeNote(rows: { magnitude: number; finalMagnitude?: number }[]): string {
  const top = [...rows].sort((a, b) => b.magnitude - a.magnitude)[0];
  return top?.finalMagnitude !== undefined ? `the ${top.magnitude.toFixed(1)} came out as ${top.finalMagnitude.toFixed(1)}` : "see the chart";
}
