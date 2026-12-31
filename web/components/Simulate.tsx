"use client";

import { faultLength, LINE_FROM } from "@/lib/rupture";
import { intensity, shakingWord } from "@/lib/shaking";
import type { Point } from "@/lib/world";

export interface Setup extends Point { mag: number; depth: number; strike: number; line: boolean; name: string }

/** Places people plan for. The first two are published USGS scenarios; positions are rounded. */
export const READY: (Setup & { note: string })[] = [
  { name: "San Francisco Bay, Hayward fault", note: "USGS HayWired scenario", lat: 37.8, lon: -122.18, mag: 7, depth: 8, strike: 145, line: true },
  { name: "Los Angeles, San Andreas fault", note: "USGS ShakeOut scenario", lat: 34.3, lon: -117.5, mag: 7.8, depth: 8, strike: 115, line: true },
  { name: "Istanbul, Marmara Sea", note: "Example", lat: 40.87, lon: 28.4, mag: 7.3, depth: 10, strike: 85, line: true },
  { name: "Tokyo, under the bay", note: "Example", lat: 35.6, lon: 139.9, mag: 7.3, depth: 40, strike: 0, line: false },
  { name: "Seattle fault", note: "Example", lat: 47.58, lon: -122.33, mag: 7, depth: 8, strike: 95, line: true },
  { name: "Kathmandu, Nepal", note: "Example", lat: 27.8, lon: 85.3, mag: 7.8, depth: 15, strike: 110, line: true },
];

const LIKE: [number, string][] = [[5, "Rattles a town"], [5.8, "Damages weak buildings nearby"], [6.4, "Serious near the start"], [7, "As large as Haiti in 2010"], [7.8, "As large as Nepal in 2015"], [8.3, "A great earthquake, felt across countries"], [8.8, "As large as Chile in 2010"], [9.1, "As large as Tohoku in 2011"]];
const like = (m: number) => LIKE.reduce((best, x) => (Math.abs(x[0] - m) < Math.abs(best[0] - m) ? x : best))[1];
const TURN = ["north to south", "northeast to southwest", "east to west", "southeast to northwest"];

export function SimulatePanel({ setup, onChange, onStart, ready }: { setup: Setup; onChange: (s: Setup) => void; onStart: () => void; ready: boolean }) {
  const set = (part: Partial<Setup>) => onChange({ ...setup, ...part });
  const large = setup.mag >= LINE_FROM;
  return (
    <form className="setup" onSubmit={(e) => { e.preventDefault(); onStart(); }}>
      <section>
        <h2>Where does it start?</h2>
        <p className="setup__place"><strong>{setup.name}</strong><span>{Math.abs(setup.lat).toFixed(2)}&deg; {setup.lat < 0 ? "south" : "north"}, {Math.abs(setup.lon).toFixed(2)}&deg; {setup.lon < 0 ? "west" : "east"}</span></p>
        <p className="hint">Click anywhere on the map to move it, or start from one of these.</p>
        <div className="ready">{READY.map((r) => <button key={r.name} type="button" className="ready__one" aria-pressed={r.name === setup.name} title={r.note} onClick={() => onChange(r)}>{r.name.split(",")[0]}<small>{r.mag.toFixed(1)}</small></button>)}</div>
      </section>
      <section className="setup__dial">
        <label htmlFor="sim-mag"><span className="setup__q">How big?</span><output>{setup.mag.toFixed(1)}</output></label>
        <input id="sim-mag" type="range" min={5} max={9} step={0.1} value={setup.mag} onChange={(e) => set({ mag: Number(e.target.value) })} style={{ "--fill": `${((setup.mag - 5) / 4) * 100}%` } as React.CSSProperties} />
        <p className="hint">{like(setup.mag)}. Right above it: {shakingWord(intensity(setup.mag, 0, setup.depth)).toLowerCase()} shaking.</p>
      </section>
      <section className="setup__dial">
        <label htmlFor="sim-depth"><span className="setup__q">How deep?</span><output>{setup.depth} km</output></label>
        <input id="sim-depth" type="range" min={2} max={200} step={1} value={setup.depth} onChange={(e) => set({ depth: Number(e.target.value) })} style={{ "--fill": `${((setup.depth - 2) / 198) * 100}%` } as React.CSSProperties} />
        <p className="hint">{setup.depth < 20 ? "Shallow: the most damaging kind for places close by." : setup.depth < 70 ? "Medium: less violent on top, felt more widely." : "Deep: weaker on top, felt over a wide area."}</p>
      </section>
      {large && (
        <section className="setup__dial">
          <label className="check"><input type="checkbox" checked={setup.line} onChange={(e) => set({ line: e.target.checked })} /><span className="setup__q">Break a length of fault</span></label>
          {setup.line ? <>
            <input type="range" min={0} max={179} step={1} value={setup.strike} aria-label="Direction of the fault, degrees from north" onChange={(e) => set({ strike: Number(e.target.value) })} style={{ "--fill": `${(setup.strike / 179) * 100}%` } as React.CSSProperties} />
            <p className="hint">About {Math.round(faultLength(setup.mag))} km, running {TURN[Math.round(setup.strike / 45) % 4]}. A new spot takes the direction of the nearest plate edge.</p>
          </> : <p className="hint">Off: shaking spreads evenly from one point.</p>}
        </section>
      )}
      <button type="submit" className="button button--primary setup__go" disabled={!ready}>Start the earthquake</button>
    </form>
  );
}
