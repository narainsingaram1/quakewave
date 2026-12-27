"use client";
import { useState } from "react";
import { api } from "@/lib/api";
import { useSession } from "@/lib/hooks";
import { offset } from "@/lib/format";
import type { Session } from "@/lib/session";
import { offline } from "./SeismicMap";

export function SystemPanel({ session, admin }: { session: Session; admin: boolean }) {
  useSession(session);
  const [error, setError] = useState("");
  const { system, run } = session;
  const origin = session.main()?.origin ?? session.run?.sensor ?? 0;
  const down = session.stations.filter((s) => offline(session, s.id)).length;
  const kill = async (name: string) => {
    setError("");
    try {
      await api.send("POST", "/api/admin/scorers/kill", { name });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section className="system" aria-labelledby="system-title">
      <h2 id="system-title">Servers</h2>
      <ul className="servers">
        {system.scorers.map((s) => (
          <li key={s.name}>
            <span className={`lamp ${s.ready ? "lamp--on" : "lamp--off"}`} aria-hidden="true" />
            <span className="servers__name">{pretty(s.name)}</span>
            <span className="servers__state">{s.ready ? "Running" : "Down"}</span>
            {admin && (
              <button type="button" className="button button--danger" disabled={!s.ready} onClick={() => void kill(s.name)}>
                Kill
              </button>
            )}
          </li>
        ))}
        {!system.scorers.length && <li>No detection servers reporting</li>}
        <li>
          <span className={`lamp ${system.database ? "lamp--on" : "lamp--off"}`} aria-hidden="true" />
          <span className="servers__name">Database</span>
          <span className="servers__state">{system.database ? "Running" : "Down, alerts still work"}</span>
        </li>
      </ul>
      {error && <p className="error" role="alert">{error}</p>}
      <dl className="facts">
        <div>
          <dt>Packet to detection</dt>
          <dd>{system.latencyMs ? `${system.latencyMs} ms` : "No picks yet"}</dd>
        </div>
        <div>
          <dt>Stations offline</dt>
          <dd>{down} of {session.stations.length}</dd>
        </div>
        {run && run.addedDelay > 0 && (
          <div>
            <dt>Added delay</dt>
            <dd>{run.addedDelay} s per packet</dd>
          </div>
        )}
      </dl>
      {session.notes.length > 0 && (
        <ol className="notes">
          {session.notes.slice(-4).map((n, i) => (
            <li key={`${n.at}-${i}`} className={n.bad ? "notes__bad" : ""}>
              <time>{offset(n.at - origin)}</time> {pretty(n.text)}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

const pretty = (s: string) => s.replace(/(?:quakewave-)?scorer-(\S+)/, "Detector $1");
