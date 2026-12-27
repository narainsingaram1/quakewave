"use client";
import { useEffect, useRef, useState } from "react";
import { reach, reachBelow, type Shock } from "@/lib/play";
import type { Playhead } from "@/lib/playhead";
import { intensity, ROUGH_DEPTH, shakingReach, shakingWord } from "@/lib/shaking";
import { face, heat, night } from "@/lib/theme";
import type { WorldTimes } from "@/lib/world";

const TILT = 0.5;
const CRUST = 35; // km, where the ak135 travel-time model puts its base
const HEIGHT = 250;
/** How far out the ground shakes within `drop` levels of the strongest. */
const core = (q: Shock, drop: number) => shakingReach(intensity(q.mag, 0, q.depth) - drop, q.mag, q.depth);
/** One of three sizes, so that earthquakes can be compared: room for the depth, and for the shaking to fade. */
const deepest = (q: Shock) => { const need = Math.max(q.depth * 1.25, core(q, 1.5) / 2); return need <= 70 ? 70 : need <= 300 ? 300 : 750; };

type Spot = [x: number, y: number];
interface View { at: (east: number, north: number, up: number) => Spot; wide: number; back: number; deep: number; width: number }

function view(width: number, turn: number, q: Shock): View {
  const deep = deepest(q);
  const [wide, back] = [deep * 0.86, deep * 0.72];
  const [cos, sin, lift, stand] = [Math.cos(turn), Math.sin(turn), Math.sin(TILT), Math.cos(TILT)];
  const k = Math.min((width - 74) / (2 * wide * Math.cos(0.3) + back * Math.sin(0.3)), (HEIGHT - 26) / (deep * stand + (back + wide * 0.5) * lift));
  const [cx, cy] = [width / 2 + 22 - (back * sin * k) / 2, HEIGHT - 12 - (deep * stand + wide * Math.abs(sin) * lift) * k];
  return { wide, back, deep, width, at: (e, n, u) => [cx + (e * cos + n * sin) * k, cy - (u * stand + (n * cos - e * sin) * lift) * k] };
}

const path = (c: CanvasRenderingContext2D, spots: Spot[], close = true) => {
  c.beginPath();
  spots.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
  if (close) c.closePath();
};
const half = (v: View, km: number): Spot[] => Array.from({ length: 49 }, (_, i) => v.at(km * Math.cos((i / 48) * Math.PI), km * Math.sin((i / 48) * Math.PI), 0));
const sheet = (v: View, from: number, to: number): Spot[] => [v.at(-v.wide, 0, -from), v.at(v.wide, 0, -from), v.at(v.wide, 0, -to), v.at(-v.wide, 0, -to)];
const top = (v: View): Spot[] => [v.at(-v.wide, 0, 0), v.at(v.wide, 0, 0), v.at(v.wide, v.back, 0), v.at(-v.wide, v.back, 0)];

/** The block, the shaking on top and the cone below: drawn once for each earthquake. */
function drawBlock(c: CanvasRenderingContext2D, v: View, q: Shock) {
  c.clearRect(0, 0, v.width, HEIGHT);
  const side = Math.sign(v.at(0, v.back, 0)[0] - v.at(0, 0, 0)[0]) || 1;
  for (const [from, to, front, flank] of [[0, CRUST, "#31434d", "#23323a"], [CRUST, v.deep, "#17242c", "#101b21"]] as const) {
    path(c, [v.at(side * v.wide, 0, -from), v.at(side * v.wide, v.back, -from), v.at(side * v.wide, v.back, -to), v.at(side * v.wide, 0, -to)]);
    c.fillStyle = flank;
    c.fill();
    path(c, sheet(v, from, to));
    c.fillStyle = front;
    c.fill();
  }
  path(c, top(v));
  c.fillStyle = "#24343d";
  c.fill();

  const bands = [2, 3, 4, 5, 6, 7, 8, 9].map((level) => [level, shakingReach(level - 0.5, q.mag, q.depth)] as const).filter(([, km]) => km > 0);
  c.save();
  path(c, top(v));
  c.clip();
  for (const [level, km] of bands) { path(c, half(v, km)); c.fillStyle = heat(level); c.fill(); }
  c.restore();

  const strongest = core(q, 0.5);
  const [hx, hy] = v.at(0, 0, -q.depth);
  if (strongest > 0) {
    c.save();
    path(c, sheet(v, 0, v.deep));
    c.clip();
    path(c, [v.at(-strongest, 0, 0), v.at(strongest, 0, 0), [hx, hy]]);
    const up = c.createLinearGradient(0, v.at(0, 0, 0)[1], 0, hy);
    up.addColorStop(0, "rgba(255, 194, 122, 0.5)");
    up.addColorStop(1, "rgba(255, 194, 122, 0.12)");
    c.fillStyle = up;
    c.fill();
    c.restore();
  }
  c.strokeStyle = night.coast;
  c.lineWidth = 1;
  path(c, top(v));
  c.stroke();
  path(c, sheet(v, 0, v.deep));
  c.stroke();

  c.font = `500 12.5px ${face}`;
  c.fillStyle = night.ink2;
  c.textAlign = "right";
  c.textBaseline = "middle";
  const every = v.deep === 70 ? 20 : v.deep === 300 ? 100 : 200;
  for (let d = 0; d <= v.deep; d += every) {
    const [x, y] = v.at(-v.wide, 0, -d);
    c.fillText(d ? `${d} km` : "0", x - 8, y);
  }
  c.textAlign = "left";
  if (v.deep <= 300) {
    const [x, y] = v.at(-v.wide, 0, v.deep === 70 ? -28 : -CRUST / 2);
    c.fillText("Crust", x + 7, y + 3);
  }

  c.setLineDash([3, 3]);
  c.strokeStyle = "#fff";
  path(c, [v.at(0, 0, 0), [hx, hy]], false);
  c.stroke();
  c.setLineDash([]);
  c.beginPath();
  c.arc(hx, hy, 4.5, 0, 7);
  c.fillStyle = "#fff";
  c.fill();
  c.font = `600 14px ${face}`;
  c.lineWidth = 4;
  c.strokeStyle = "rgba(5, 11, 16, 0.8)";
  const text = `${Math.round(q.depth)} km deep`;
  c.strokeText(text, hx + 11, hy + 1);
  c.fillText(text, hx + 11, hy + 1);
}

/** Only the waves: this is all that changes from frame to frame. */
function drawWaves(c: CanvasRenderingContext2D, v: View, q: Shock, times: WorldTimes, t: number) {
  c.clearRect(0, 0, v.width, HEIGHT);
  if (t <= 0) return;
  for (const phase of ["p", "s"] as const) {
    c.strokeStyle = night[phase];
    c.lineWidth = phase === "p" ? 1.6 : 3;
    c.setLineDash(phase === "p" ? [6, 4] : []);
    const under = reachBelow(times, phase, t, q.depth);
    if (under < v.deep * 3) {
      c.save();
      path(c, sheet(v, 0, v.deep));
      c.clip();
      path(c, Array.from({ length: 73 }, (_, i) => v.at(under * Math.cos((i / 36) * Math.PI), 0, -q.depth + under * Math.sin((i / 36) * Math.PI))));
      c.stroke();
      c.restore();
    }
    const out = reach(times, phase, t, q.depth);
    if (out > 0 && out < v.deep * 3) {
      c.save();
      path(c, top(v));
      c.clip();
      path(c, half(v, out), false);
      c.stroke();
      c.restore();
    }
  }
}

/** A block of ground cut through the earthquake, to true scale. */
export function DepthSlice({ quake: q, times, head }: { quake: Shock; times: WorldTimes; head: Playhead }) {
  const [open, setOpen] = useState(true);
  const block = useRef<HTMLCanvasElement>(null);
  const waves = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const [a, b] = [block.current, waves.current];
    const [ca, cb] = [a?.getContext("2d"), b?.getContext("2d")];
    if (!open || !a || !b || !ca || !cb) return;
    let v = view(1, 0, q);
    let turn = 0.3;
    let [frame, timer, seen, last] = [0, 0, true, -1];
    const step = () => {
      frame = 0;
      const t = head.now();
      if (t !== last) drawWaves(cb, v, q, times, last = t);
      if (!head.playing || !seen) return;
      // Thirty frames a second at most, and fewer when the waves barely move.
      timer = window.setTimeout(wake, Math.max(33, head.pause((2 * v.wide) / v.width, 200)));
    };
    const wake = () => { clearTimeout(timer); frame ||= requestAnimationFrame(step); };
    const redraw = () => {
      const width = a.clientWidth;
      if (!width) return;
      const dpr = Math.min(2, window.devicePixelRatio);
      for (const [el, c] of [[a, ca], [b, cb]] as const) {
        if (el.width !== Math.round(width * dpr)) { el.width = Math.round(width * dpr); el.height = HEIGHT * dpr; }
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      v = view(width, turn, q);
      drawBlock(ca, v, q);
      last = -1;
      wake();
    };
    const size = new ResizeObserver(redraw);
    size.observe(a);
    const sight = new IntersectionObserver(([e]) => { seen = !!e?.isIntersecting; if (seen) wake(); });
    sight.observe(a);
    const drag = (e: PointerEvent) => {
      if (!e.buttons) return;
      turn = Math.min(0.75, Math.max(-0.75, turn + e.movementX * 0.006));
      redraw();
    };
    const hold = (e: PointerEvent) => b.setPointerCapture(e.pointerId);
    b.addEventListener("pointermove", drag);
    b.addEventListener("pointerdown", hold);
    const off = head.subscribe(wake);
    let live = true;
    void document.fonts.ready.then(() => { if (live) redraw(); });
    return () => {
      live = false;
      off(); size.disconnect(); sight.disconnect(); cancelAnimationFrame(frame); clearTimeout(timer);
      b.removeEventListener("pointermove", drag);
      b.removeEventListener("pointerdown", hold);
    };
  }, [open, q, times, head]);

  const here = shakingWord(intensity(q.mag, 0, q.depth)).toLowerCase();
  const shallow = shakingWord(intensity(q.mag, 0, 10)).toLowerCase();
  const say = (word: string) => (word === "not felt" ? "too weak to feel" : word);
  return (
    <details className="slice" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Under the ground</summary>
      <div className="slice__view" role="img" aria-label={`A block of ground cut through the earthquake, ${Math.round(q.depth)} km below the surface.`}>
        <canvas ref={block} /><canvas ref={waves} />
      </div>
      <p className="slice__note">
        {q.depth <= 15 ? `This one is shallow, so shaking right above it is ${say(here)}.`
          : here === shallow ? `Right above it, shaking is ${say(here)}, about the same as if it were 10 km deep.`
          : `Right above it, shaking is ${say(here)}. At 10 km deep it would be ${say(shallow)}.`}
        {" The cone reaches up to where it shakes hardest."}
        {q.depth > ROUGH_DEPTH && " The shaking formula was made for shallow earthquakes, so for this one it is a rough guide."}
      </p>
    </details>
  );
}
