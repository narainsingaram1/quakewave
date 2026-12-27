import type { Session } from "./session";
import type { Recording } from "./types";

/** Plays a saved run through a session. Seeking back rebuilds from the start. */
export class RecordedPlayer {
  playing = false;
  speed = 1;
  private at: number;
  private stamp = 0;
  private next = 0;
  private frame = 0;

  constructor(
    readonly recording: Recording,
    readonly session: Session,
    /** Skip most of the quiet lead-in. */
    private lead = 8_000,
  ) {
    this.at = this.begin;
    session.clear();
    session.stations = recording.stations;
    session.catalog = recording.catalog;
    session.traces.clear();
    for (const [id, w] of Object.entries(recording.waves)) {
      session.traces.set(id, { t0: w.t0, hz: w.hz, v: Float32Array.from(w.v), length: w.v.length });
    }
    session.now = () => this.now();
    this.catchUp();
  }

  get begin(): number {
    return Math.max(this.recording.start, this.recording.catalog.time * 1000 - this.lead);
  }
  get end(): number {
    return this.recording.end;
  }

  now(): number {
    if (!this.playing) return this.at;
    return Math.min(this.end, this.at + (performance.now() - this.stamp) * this.speed);
  }

  play(): void {
    if (this.playing) return;
    if (this.at >= this.end - 50) this.seek(this.begin);
    this.stamp = performance.now();
    this.playing = true;
    this.loop();
    this.session.touch();
  }

  pause(): void {
    this.at = this.now();
    this.playing = false;
    cancelAnimationFrame(this.frame);
    this.session.touch();
  }

  setSpeed(speed: number): void {
    this.at = this.now();
    this.stamp = performance.now();
    this.speed = speed;
    this.session.touch();
  }

  seek(to: number): void {
    const target = Math.min(this.end, Math.max(this.begin, to));
    if (target < this.now()) {
      this.next = 0;
      this.session.clear(true);
    }
    this.at = target;
    this.stamp = performance.now();
    this.catchUp();
  }

  dispose(): void {
    this.playing = false;
    cancelAnimationFrame(this.frame);
  }

  private catchUp(): void {
    const now = this.now();
    const { updates } = this.recording;
    while (this.next < updates.length && updates[this.next]!.at <= now) this.session.apply(updates[this.next++]!);
    this.session.touch();
  }

  private loop = (): void => {
    if (!this.playing) return;
    this.catchUp();
    if (this.now() >= this.end) {
      this.pause();
      return;
    }
    this.frame = requestAnimationFrame(this.loop);
  };
}
