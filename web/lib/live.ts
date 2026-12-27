import type { Session } from "./session";
import type { Snapshot, Update } from "./types";

export type Link = "connecting" | "online" | "reconnecting";

type Message =
  | Snapshot
  | { type: "catchup"; epoch: string; seq: number; now: number; updates: (Update & { seq: number })[] }
  | ({ type: "update"; epoch: string; seq: number } & Update)
  | { type: "wave"; data: { station: string; t: number; v: number[] } }
  | { type: "system"; data: Snapshot["system"] };

/**
 * Follows a gateway. After a drop it reconnects and asks only for the updates
 * it missed; if the gateway no longer has them it sends everything again.
 */
export class LiveLink {
  link: Link = "connecting";
  private epoch = "";
  private seq = 0;
  private skew = 0; // server clock minus ours
  private socket: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wait = 500;
  private closed = false;

  constructor(
    private url: string,
    private feed: "replay" | "live",
    readonly session: Session,
  ) {
    session.clear();
    session.now = () => this.now();
    this.open();
  }

  now(): number {
    const r = this.session.run;
    if (!r) return 0;
    if (r.status !== "running") return r.sensor;
    return r.sensor + (Date.now() + this.skew - r.wall) * r.speed;
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.socket?.close();
  }

  private open(): void {
    const q = new URLSearchParams({ feed: this.feed });
    if (this.epoch) {
      q.set("epoch", this.epoch);
      q.set("since", String(this.seq));
    }
    const ws = new WebSocket(`${this.url}?${q}`);
    this.socket = ws;
    ws.onmessage = (e) => this.receive(JSON.parse(String(e.data)) as Message);
    ws.onclose = () => {
      if (this.closed) return;
      this.link = "reconnecting";
      this.session.touch();
      this.timer = setTimeout(() => this.open(), this.wait);
      this.wait = Math.min(this.wait * 2, 8000);
    };
  }

  private receive(m: Message): void {
    switch (m.type) {
      case "snapshot": {
        const same = this.session.run?.id === m.run?.id;
        this.session.clear(same);
        this.skew = m.now - Date.now();
        if (m.run) this.session.apply({ kind: "run", data: m.run });
        m.health.forEach((data) => this.session.apply({ kind: "health", data }));
        m.picks.forEach((data) => this.session.apply({ kind: "pick", data }));
        m.events.forEach((data) => this.session.apply({ kind: "event", data }));
        this.session.apply({ kind: "system", data: m.system });
        this.position(m.epoch, m.seq);
        break;
      }
      case "catchup":
        this.skew = m.now - Date.now();
        m.updates.forEach((u) => this.session.apply(u));
        this.position(m.epoch, m.seq);
        break;
      case "update":
        if (m.epoch !== this.epoch || m.seq !== this.seq + 1) {
          this.socket?.close(); // a hole in the numbers: catch up properly
          return;
        }
        this.seq = m.seq;
        this.session.apply(m);
        break;
      case "wave":
        this.session.wave(m.data);
        break;
      case "system":
        this.session.apply({ kind: "system", data: m.data });
        break;
    }
  }

  private position(epoch: string, seq: number): void {
    this.epoch = epoch;
    this.seq = seq;
    this.link = "online";
    this.wait = 500;
    this.session.touch();
  }
}
