"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, hasGateway, json, socketUrl } from "@/lib/api";
import { announce, cityStatus, placeStatus } from "@/lib/countdown";
import { clock, date } from "@/lib/format";
import { useNow, useSession } from "@/lib/hooks";
import { LiveLink } from "@/lib/live";
import { usePlace } from "@/lib/place";
import { RecordedPlayer } from "@/lib/recorded";
import { Session } from "@/lib/session";
import { distanceKm, TravelTimes, type TravelTable } from "@/lib/traveltime";
import type { City, Recording, RecordingEntry, ReplayEntry, Site } from "@/lib/types";
import { EventPanel } from "./EventPanel";
import { LiveControls } from "./LiveControls";
import { PlayerBar } from "./PlayerBar";
import { RecordSection } from "./RecordSection";
import { SeismicMap } from "./SeismicMap";
import { Sign } from "./Sign";
import { SystemPanel } from "./SystemPanel";

type Mode = "recorded" | "replay" | "live";

interface Base { cities: City[]; times: TravelTimes; recordings: RecordingEntry[]; gateway: boolean }

export function Watch() {
  const [base, setBase] = useState<Base | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    Promise.all([
      json<{ targets: City[] }>("/data/targets.json"),
      json<TravelTable>("/data/traveltimes.json"),
      json<RecordingEntry[]>("/data/recordings/index.json").catch(() => []),
      hasGateway(),
    ])
      .then(([t, table, recordings, gateway]) => setBase({ cities: t.targets, times: new TravelTimes(table), recordings, gateway }))
      .catch(() => setError("The dashboard data did not load. Reload the page to try again."));
  }, []);
  if (error) return <main id="main" className="loading" role="alert">{error}</main>;
  if (!base) return <main id="main" className="loading">Loading the station network</main>;
  return <Dashboard {...base} />;
}

function Dashboard({ cities, times, recordings, gateway }: Base) {
  const session = useMemo(() => new Session(), []);
  const wanted = useRef(typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("run") ?? "");
  const [mode, setMode] = useState<Mode>(gateway && !wanted.current ? "replay" : "recorded");
  const [choice, setChoice] = useState(() => recordings.find((r) => r.id === wanted.current)?.id ?? recordings[0]?.id ?? "");
  const [player, setPlayer] = useState<RecordedPlayer | null>(null);
  const [link, setLink] = useState<LiveLink | null>(null);
  const [replays, setReplays] = useState<ReplayEntry[]>([]);
  const [user, setUser] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saved] = usePlace();
  // These replays are Californian. A place elsewhere has no part in them.
  const place = saved && distanceKm(saved, cities[0]!) < 600 ? saved : null;
  useSession(session);

  useEffect(() => {
    if (!gateway) return;
    api.get<ReplayEntry[]>("/api/replays").then(setReplays).catch(() => setError("The list of earthquakes did not load."));
    api.get<{ user: string | null }>("/api/session").then((s) => setUser(s.user)).catch(() => undefined);
  }, [gateway]);

  // Recorded runs
  useEffect(() => {
    if (mode !== "recorded") return;
    const entry = recordings.find((r) => r.id === choice);
    if (!entry) return;
    let p: RecordedPlayer | null = null;
    let cancelled = false;
    setError("");
    json<Recording>(entry.file)
      .then((r) => {
        if (cancelled) return;
        p = new RecordedPlayer(r, session);
        setPlayer(p);
        p.play();
      })
      .catch(() => setError("That recording did not load. Choose another one or reload the page."));
    return () => {
      cancelled = true;
      p?.dispose();
      setPlayer(null);
    };
  }, [mode, choice, recordings, session]);

  // A running system
  useEffect(() => {
    if (mode === "recorded") return;
    const l = new LiveLink(socketUrl(), mode === "live" ? "live" : "replay", session);
    setLink(l);
    session.catalog = null;
    return () => {
      l.dispose();
      setLink(null);
    };
  }, [mode, session]);

  const replayId = mode === "replay" ? session.run?.replayId : undefined;
  useEffect(() => {
    if (mode === "recorded") return;
    if (mode === "live") {
      api.get<Site[]>("/api/stations?feed=live").then((s) => { session.stations = s; session.touch(); }).catch(() => undefined);
      return;
    }
    const r = replays.find((x) => x.id === replayId);
    if (r) {
      session.stations = r.stations;
      session.catalog = r.catalog;
      session.touch();
    }
  }, [mode, replayId, replays, session]);

  const now = useNow(session, 500);
  const quake = session.main();
  const spoken = announce(quake, cityStatus(quake, cities, now), placeStatus(quake, place, times, now));
  const refreshUser = useCallback((u: string | null) => setUser(u), []);

  return (
    <main id="main" className="watch">
      <h1 className="sr-only">Earthquake early warning, Southern California</h1>
      <p className="sr-only" aria-live="assertive">{spoken}</p>
      <div className="stage">
        <SeismicMap session={session} cities={cities} times={times} place={place} />
        <Sign session={session} cities={cities} times={times} place={place} />
        <p className="stage__clock">
          {now > 0 && (
            <>
              <strong>{clock(now)}</strong> {date(now)}
            </>
          )}
        </p>
        <MapKey />
      </div>
      <aside className="side" aria-label="Details">
        {error && <p className="error" role="alert">{error}</p>}
        {link?.link === "reconnecting" && <p className="error" role="status">Connection lost. Reconnecting, then catching up on what you missed.</p>}
        <EventPanel session={session} cities={cities} />
        <RecordSection session={session} cities={cities} times={times} />
        <SystemPanel session={session} admin={mode === "replay" && user !== null} />
        <StationTable session={session} />
      </aside>
      <div className="deck">
        {gateway && (
          <fieldset className="modes">
            <legend className="sr-only">Source</legend>
            {([["replay", "Running system"], ["live", "Live network"], ["recorded", "Recorded runs"]] as const).map(([m, label]) => (
              <label key={m}>
                <input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
        )}
        {mode === "recorded" && (
          <PlayerBar player={player} session={session} recordings={recordings} choice={choice} onChoose={setChoice} />
        )}
        {mode === "replay" && <LiveControls session={session} replays={replays} user={user} onUser={refreshUser} />}
        {mode === "live" && (
          <p className="deck__text">
            {session.run ? "Public stations, streamed by EarthScope. Data arrives several seconds late, so this feed is for demonstration only." : "The live feed is not running. Start it with: make live"}
          </p>
        )}
      </div>
    </main>
  );
}

function MapKey() {
  return (
    <ul className="mapkey" aria-label="Map symbols">
      <li><svg viewBox="0 0 14 14"><path d="M7 1l6 11H1z" className="k-idle" /></svg>Listening</li>
      <li><svg viewBox="0 0 14 14"><path d="M7 1l6 11H1z" className="k-p" /></svg>P-wave</li>
      <li><svg viewBox="0 0 14 14"><path d="M7 1l6 11H1z" className="k-s" /><path d="M4.5 8.5h5" className="k-bar" /></svg>S-wave</li>
      <li><svg viewBox="0 0 14 14"><path d="M3 3l8 8M11 3l-8 8" className="k-off" /></svg>Offline</li>
      <li><svg viewBox="0 0 14 14"><path d="M1 11L13 3" className="k-fault" /></svg>Fault</li>
    </ul>
  );
}

/** The map's station data as text. */
function StationTable({ session }: { session: Session }) {
  const [open, setOpen] = useState(false);
  const quake = session.main();
  const km = new Map(quake?.arrivals.map((a) => [a.station, a.km]));
  return (
    <details className="stations" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Station list</summary>
      {open && (
        <div className="stations__scroll" tabIndex={0} role="region" aria-label="Stations">
          <table>
            <thead><tr><th scope="col">Station</th><th scope="col">Status</th><th scope="col">Distance</th></tr></thead>
            <tbody>
              {session.stations.map((s) => {
                const p = session.picksAt(s.id);
                const h = session.health.get(s.id);
                const off = session.run?.dropped.includes(s.id) || h?.ok === false;
                return (
                  <tr key={s.id}>
                    <th scope="row">{s.id.replace("CI.", "")}</th>
                    <td>{off ? "Offline" : p?.S ? "S-wave" : p?.P ? "P-wave" : "Listening"}</td>
                    <td>{km.has(s.id) ? `${km.get(s.id)!.toFixed(0)} km` : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}
