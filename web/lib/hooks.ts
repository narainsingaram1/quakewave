"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Session } from "./session";

/** Re-render when the session changes. */
export function useSession(session: Session): Session {
  useSyncExternalStore(session.subscribe, session.getVersion, () => 0);
  return session;
}

/** The session's clock, refreshed a few times a second for text. */
export function useNow(session: Session, everyMs = 100): number {
  const [now, set] = useState(0);
  useEffect(() => {
    set(session.now());
    const id = setInterval(() => set(session.now()), everyMs);
    return () => clearInterval(id);
  }, [session, everyMs]);
  return now;
}

/** Run a draw function on every frame, at most `fps` times a second. */
export function useFrames(draw: () => void, fps = 60): void {
  useEffect(() => {
    let id = 0;
    let last = 0;
    const loop = (t: number) => {
      id = requestAnimationFrame(loop);
      if (t - last < 1000 / fps - 2) return;
      last = t;
      draw();
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, [draw, fps]);
}

/** Match a canvas to its CSS size and screen density. Returns the CSS size. */
export function fit(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const d = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) {
    canvas.width = Math.round(w * d);
    canvas.height = Math.round(h * d);
  }
  ctx.setTransform(d, 0, 0, d, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}
