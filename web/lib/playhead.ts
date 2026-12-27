import { useSyncExternalStore } from "react";

interface Change { t?: number; speed?: number; playing?: boolean }

/**
 * Where playback is. The map and the depth slice read it as they draw, so a
 * moving wave never renders React; panels follow it through the hooks below.
 */
export class Playhead {
  playing = false;
  speed = 10;
  private t = 0;
  private at = 0;
  private subs = new Set<() => void>();
  private stop: ReturnType<typeof setTimeout> | undefined;
  constructor(readonly end: number, private time: () => number = () => performance.now()) {}

  now = (): number => (this.playing ? Math.min(this.end, this.t + ((this.time() - this.at) / 1000) * this.speed) : this.t);

  set = (change: Change): void => {
    this.t = change.t ?? this.now();
    this.at = this.time();
    this.speed = change.speed ?? this.speed;
    this.playing = (change.playing ?? this.playing) && this.t < this.end;
    clearTimeout(this.stop);
    if (this.playing) this.stop = setTimeout(() => this.set({ t: this.end, playing: false }), ((this.end - this.t) / this.speed) * 1000);
    for (const f of this.subs) f();
  };

  toggle = (): void => this.set(this.now() >= this.end ? { t: 0, playing: true } : { playing: !this.playing });

  subscribe = (f: () => void): (() => void) => {
    this.subs.add(f);
    return () => { this.subs.delete(f); };
  };

  /** Milliseconds to wait before the P-wave, about 8 km/s, has moved far enough to see. */
  pause(kmPerPixel: number, most = 100): number {
    return Math.min(most, ((0.35 * kmPerPixel) / (8 * this.speed)) * 1000);
  }
}

export const usePlaying = (h: Playhead): boolean => useSyncExternalStore(h.subscribe, () => h.playing, () => false);
export const useSpeed = (h: Playhead): number => useSyncExternalStore(h.subscribe, () => h.speed, () => h.speed);

/** Playback time in tenths of a second. Renders only when it has changed, at most ten times a second. */
export function useTime(h: Playhead): number {
  const read = () => Math.floor(h.now() * 10) / 10;
  return useSyncExternalStore((f) => {
    const off = h.subscribe(f);
    const id = setInterval(f, 100);
    return () => { off(); clearInterval(id); };
  }, read, () => 0);
}
