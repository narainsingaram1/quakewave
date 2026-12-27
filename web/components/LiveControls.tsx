"use client";
import { useRef, useState, type FormEvent } from "react";
import { api } from "@/lib/api";
import { useSession } from "@/lib/hooks";
import type { Session } from "@/lib/session";
import type { ReplayEntry } from "@/lib/types";

/** Replay and failure controls. The server checks the role on every request. */
export function LiveControls({ session, replays, user, onUser }: {
  session: Session;
  replays: ReplayEntry[];
  user: string | null;
  onUser: (u: string | null) => void;
}) {
  useSession(session);
  const [replay, setReplay] = useState("ridgecrest-m71");
  const [speed, setSpeed] = useState(1);
  const [drop, setDrop] = useState(0);
  const [clustered, setClustered] = useState(false);
  const [delay, setDelay] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { run } = session;
  const active = run && run.status !== "ended";

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      await api.send("POST", "/api/admin/replay", body);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const faults = { dropPercent: drop, clustered, addedDelaySeconds: delay };

  if (!user) {
    return (
      <div className="live">
        <p className="deck__text">{describe(run, replays)}</p>
        <SignIn onUser={onUser} />
      </div>
    );
  }
  return (
    <div className="live">
      <label className="field">
        <span>Earthquake</span>
        <select value={replay} onChange={(e) => setReplay(e.target.value)}>
          {replays.map((r) => <option key={r.id} value={r.id}>{r.title}, {r.catalog.magnitude.toFixed(1)}</option>)}
        </select>
      </label>
      <label className="field">
        <span>Speed</span>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[1, 2, 5, 10].map((s) => <option key={s} value={s}>{s}&times;</option>)}
        </select>
      </label>
      <label className="field">
        <span>Stations lost</span>
        <select value={drop} onChange={(e) => setDrop(Number(e.target.value))}>
          {[0, 10, 30, 50].map((s) => <option key={s} value={s}>{s}%</option>)}
        </select>
      </label>
      <label className="field">
        <span>Which ones</span>
        <select value={clustered ? "near" : "random"} onChange={(e) => setClustered(e.target.value === "near")} disabled={drop === 0}>
          <option value="random">Random</option>
          <option value="near">Nearest the quake</option>
        </select>
      </label>
      <label className="field">
        <span>Added delay</span>
        <select value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
          {[0, 1, 2, 5].map((s) => <option key={s} value={s}>{s} s</option>)}
        </select>
      </label>
      <div className="live__buttons">
        <button type="button" className="button button--primary" disabled={busy} onClick={() => void send({ action: "start", replayId: replay, speed, ...faults })}>
          {active ? "Start over" : "Start replay"}
        </button>
        {active && (
          <>
            <button type="button" className="button" disabled={busy} onClick={() => void send({ action: run.status === "paused" ? "resume" : "pause", runId: run.id })}>
              {run.status === "paused" ? "Resume" : "Pause"}
            </button>
            <button type="button" className="button" disabled={busy} onClick={() => void send({ action: "faults", runId: run.id, ...faults })}>
              Apply faults now
            </button>
          </>
        )}
        <button type="button" className="button button--quiet" onClick={() => void api.send("DELETE", "/api/session").catch(() => undefined).finally(() => onUser(null))}>
          Sign out
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function describe(run: Session["run"], replays: ReplayEntry[]): string {
  if (!run) return "No replay has run yet. Sign in to start one.";
  const name = replays.find((r) => r.id === run.replayId)?.title ?? "A replay";
  const what = run.status === "ended" ? "has finished" : run.status === "paused" ? "is paused" : `is playing at ${run.speed}\u00d7`;
  return `${name} ${what}. ${run.faults.length ? `Faults: ${run.faults.join(", ")}.` : ""} Sign in to control it.`;
}

function SignIn({ onUser }: { onUser: (u: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setError("");
    try {
      const s = await api.send<{ user: string }>("POST", "/api/session", { user: form.get("user"), password: form.get("password") });
      dialog.current?.close();
      onUser(s.user);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <>
      <button type="button" className="button" onClick={() => dialog.current?.showModal()}>Sign in</button>
      <dialog ref={dialog} className="dialog" aria-labelledby="signin-title">
        <form onSubmit={(e) => void submit(e)}>
          <h2 id="signin-title">Sign in to control the replay</h2>
          <p>On your own machine, the password is in the <code>.env</code> file that <code>make demo</code> created.</p>
          <label className="field"><span>User name</span><input name="user" autoComplete="username" required defaultValue="admin" /></label>
          <label className="field"><span>Password</span><input name="password" type="password" autoComplete="current-password" required /></label>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="dialog__buttons">
            <button type="submit" className="button button--primary">Sign in</button>
            <button type="button" className="button" onClick={() => dialog.current?.close()}>Cancel</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
