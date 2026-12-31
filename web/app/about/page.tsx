import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "How it works" };

const STEPS = [
  ["Ingest", "Reads a replay or the public feed and passes on one second of data per station."],
  ["Windower", "Puts late data in order, marks what is missing, and cuts overlapping 4-second windows."],
  ["Detector", "Runs the model on each window and reports P-waves and S-waves. Two or more run at once."],
  ["Associator", "Decides whether several stations saw the same earthquake, then works out where and how big. A standby is always ready."],
  ["Gateway", "Stores alerts and streams them to this page."],
] as const;

export default function Page() {
  return (
    <main id="main" className="page page--text">
      <h1>A head start of seconds</h1>
      <p className="lead">An earthquake sends out two kinds of waves. The P-wave is fast and usually harmless. The S-wave is slower and does the damage. Detect the first near the source, and places farther away can be warned about the second.</p>
      <Travel />
      <p>P-waves cross Southern California at about 6 to 8 km per second, S-waves at a little over half that. An alert travels at nearly the speed of light. So the warning a city gets is the S-wave&rsquo;s travel time, minus the time it takes to be sure.</p>
      <p>Being sure is the hard part. Trucks, storms and faulty sensors all look like small earthquakes to a single station. QuakeWave waits until at least four stations agree on one source, and it treats nearby stations that stayed quiet as evidence against.</p>

      <h2>What happens to each second of data</h2>
      <ol className="steps">
        {STEPS.map(([name, text]) => (
          <li key={name}><h3>{name}</h3><p>{text}</p></li>
        ))}
      </ol>
      <p>The five services pass messages through a log called Redpanda, which keeps every message until it has been dealt with. If a service dies, another picks up where it stopped. You can watch that happen in <Link href="/replays?run=ridgecrest-server-killed">this recorded run</Link>, where one detector is killed two seconds into the Ridgecrest earthquake.</p>

      <h2>The Watch globe</h2>
      <p>Live shows the last seven days from USGS, refreshed each minute. Past holds the large ones since 1950. Simulate lets you start your own. Drag to turn the globe, scroll to zoom, and click an earthquake to play it. The rings are where the waves should be, from a standard model of the Earth, and stations change color as each wave reaches them. The dashed blue ring is the fast, weak P-wave; the heavy orange one is the slower S-wave that does the damage, and the gap between them is the warning. The colors inside show how hard the ground shakes, from the USGS ShakeMap where there is one, and otherwise worked out from size and depth. The block of ground beside the map shows how deep it began, to scale. These are calculations; the Replays page plays real recordings.</p>

      <h2>The impact figures</h2>
      <p>People are counted on a grid of cells about 6 km across. Hospitals, stations, bridges, power, gas, water and data centers come from OpenStreetMap. Each one gets the shaking at its spot, the moment the S-wave arrives, and the seconds between the alert and that moment. That is compared with how long a protective step takes, such as stopping a train.</p>
      <p>You can set your own alert time and step times, add your own sites, download the list as a spreadsheet, and copy a link that opens the same view. Your sites and settings stay in your browser. A link carries the earthquake and alert time, never your sites. <Link href="/results#people">How close the counts are.</Link></p>

      <h2>Simulated earthquakes and aftershocks</h2>
      <p>A simulated earthquake of magnitude 6.5 or more breaks a length of fault, with the average length for its size. Shaking is strongest along that line. The waves still set out from one point, so near the far end of a long fault the real shaking would last longer than shown.</p>
      <p>Aftershock chances come from how thousands of past earthquakes behaved. Numbers fall quickly with time, and small ones are far more common than large ones. For a recent earthquake, the forecast also counts the aftershocks so far. A possible month is one random draw from those chances, never a prediction. <Link href="/results#aftershocks">How well it does.</Link></p>

      <h2>Reading the Replays page</h2>
      <p>The green sign works like the mileage signs on California freeways, except the number is seconds until shaking. Cities too close to the source say so: no system can warn them. The word beside each city is how hard it is expected to shake there, so a long countdown to weak shaking does not look like an emergency.</p>
      <p>If <Link href="/place">your place</Link> is in the region, it appears on a yellow panel at the top of the sign.</p>

      <h2>From California to the world</h2>
      <p>The detector was trained in Southern California, but it also <Link href="/results#world">works on large earthquakes in Italy and New Zealand</Link> without retraining. The Your place page takes what was learned there, about two seconds from the fourth station feeling the P-wave to an alert, and applies it to open stations everywhere. Where fewer than four are close enough, it says so. Japan, China, Taiwan and others run dense networks whose data is not fully open, so their own services do better than this page suggests.</p>
      <p>The plot on the right places each station&rsquo;s recording at its distance from the source. The dashed blue line is where the P-wave should be, the solid red line the S-wave. Where the two spread apart, there is time to act.</p>

      <h2>What this is not</h2>
      <p>This does not predict earthquakes. It reacts after one has started. It does not send alerts to anyone, and its live detector follows only Southern California. For real alerts, use your country&rsquo;s official service; in California that is the MyShake app.</p>

      <h2>Credits</h2>
      <p>The design follows <a href="https://github.com/AI4EPS/QuakeFlow">QuakeFlow</a>, an earthquake monitoring system by Weiqiang Zhu and colleagues; no code was taken from it. Recordings, picks and catalog come from the Southern California Earthquake Data Center at Caltech (<a href="https://doi.org/10.7909/C3WD3xH1">doi:10.7909/C3WD3xH1</a>). Magnitudes use the relationship published by Kuyuk and Allen in 2013.</p>
    </main>
  );
}

// From the travel-time table and the recorded Ridgecrest run.
const P_WAVE = [1.4, 8.4, 16.4, 24.0, 30.5];
const S_WAVE = [2.4, 14.6, 28.3, 41.4, 52.7];
const ALERT = 6.4;
const WARNING = Math.floor(S_WAVE[4]! - ALERT);

/** Distance against time for both waves, with one city's warning marked. */
function Travel() {
  const x = (s: number) => 70 + s * 9;
  const y = (km: number) => 30 + km * 1.02;
  const alert = ALERT;
  const path = (times: number[]) => times.map((t, i) => `${i ? "L" : "M"}${x(t)},${y(i * 50)}`).join("");
  return (
    <figure className="figure">
      <svg viewBox="0 0 720 290" role="img" aria-label={`Both waves leave the source together. By 200 kilometres, the distance to Los Angeles, the S-wave is 22 seconds behind the P-wave and ${WARNING} seconds behind the alert.`}>
        {[0, 50, 100, 150, 200].map((km) => (
          <g key={km}>
            <line x1={70} x2={700} y1={y(km)} y2={y(km)} className="chart__grid" />
            <text x={60} y={y(km)} textAnchor="end" className="chart__tick">{km} km</text>
          </g>
        ))}
        {[0, 10, 20, 30, 40, 50, 60].map((s) => <text key={s} x={x(s)} y={262} textAnchor="middle" className="chart__tick">{s}</text>)}
        <text x={385} y={284} textAnchor="middle" className="chart__axis">Seconds since the Ridgecrest earthquake began</text>
        <rect x={x(alert)} y={y(200) - 9} width={x(S_WAVE[4]!) - x(alert)} height={18} fill="var(--sign)" rx={3} />
        <text x={(x(alert) + x(S_WAVE[4]!)) / 2} y={y(200)} textAnchor="middle" className="figure__band">{WARNING} seconds of warning in Los Angeles</text>
        <path d={path(P_WAVE)} fill="none" stroke="var(--p)" strokeWidth={2.5} strokeDasharray="8 5" />
        <path d={path(S_WAVE)} fill="none" stroke="var(--s)" strokeWidth={4} />
        <line x1={x(alert)} x2={x(alert)} y1={y(0) - 14} y2={y(200) + 9} stroke="var(--ink)" strokeWidth={1.5} />
        <text x={x(alert) + 7} y={y(0) - 14} className="figure__label">Alert, {ALERT} s</text>
        <text x={x(19)} y={y(112)} className="figure__label">P-wave</text>
        <text x={x(37)} y={y(126)} className="figure__label">S-wave</text>
      </svg>
    </figure>
  );
}
