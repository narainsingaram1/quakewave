"use client";
import { useEffect } from "react";
import { useNow, useSession } from "@/lib/hooks";
import { offset } from "@/lib/format";
import type { RecordedPlayer } from "@/lib/recorded";
import type { Session } from "@/lib/session";
import type { RecordingEntry } from "@/lib/types";

const SPEEDS = [1, 2, 5];

export function PlayerBar({ player, session, recordings, choice, onChoose }: {
  player: RecordedPlayer | null;
  session: Session;
  recordings: RecordingEntry[];
  choice: string;
  onChoose: (id: string) => void;
}) {
  useSession(session);
  const now = useNow(session, 100);
  const entry = recordings.find((r) => r.id === choice);

  useEffect(() => {
    if (!player) return;
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, select, button, textarea, summary, a")) return;
      if (e.key === " ") {
        e.preventDefault();
        if (player.playing) player.pause();
        else player.play();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [player]);

  if (!recordings.length) return <p className="deck__text">No recorded runs are bundled with this build.</p>;
  const origin = (player?.recording.catalog.time ?? 0) * 1000;
  const at = player ? Math.min(player.end, Math.max(player.begin, now)) : 0;
  const share = (t: number) => (player ? ((t - player.begin) / (player.end - player.begin)) * 100 : 0);
  const firstAlert = player?.recording.updates.find((u) => u.kind === "event" && u.data.state === "issued");
  const ended = player ? at >= player.end - 60 : false;
  return (
    <div className="player">
      <label className="field">
        <span>Recorded run</span>
        <select value={choice} onChange={(e) => onChoose(e.target.value)}>
          {recordings.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}
        </select>
      </label>
      <button type="button" className="play" disabled={!player} onClick={() => (player?.playing ? player.pause() : player?.play())}
        aria-label={player?.playing ? "Pause" : ended ? "Play again" : "Play"}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          {player?.playing ? <path d="M5 3h3.6v14H5zM11.4 3H15v14h-3.6z" /> : <path d="M5 2.5v15l12-7.5z" />}
        </svg>
      </button>
      <div className="scrub">
        <div className="scrub__marks" aria-hidden="true">
          {player && (
            <>
              <span className="scrub__start" style={{ left: `${share(origin)}%` }} title="The earthquake begins" />
              {firstAlert && <span className="scrub__alert" style={{ left: `${share(firstAlert.at)}%` }}>First alert</span>}
            </>
          )}
        </div>
        <input type="range" aria-label="Position in the recording" min={player?.begin ?? 0} max={player?.end ?? 1} step={100} value={at}
          aria-valuetext={player ? `${offset(at - origin)} from the start of the earthquake` : ""} disabled={!player}
          onChange={(e) => player?.seek(Number(e.target.value))} style={{ "--fill": `${share(at)}%` } as React.CSSProperties} />
        <p className="scrub__note">{entry?.note}</p>
      </div>
      <output className="player__time">{player ? offset(at - origin) : ""}</output>
      <fieldset className="speeds">
        <legend className="sr-only">Playback speed</legend>
        {SPEEDS.map((s) => (
          <label key={s}>
            <input type="radio" name="speed" checked={(player?.speed ?? 1) === s} onChange={() => player?.setSpeed(s)} />
            <span>{s}&times;</span>
          </label>
        ))}
      </fieldset>
    </div>
  );
}
