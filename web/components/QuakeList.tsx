"use client";
import { memo } from "react";
import { ago } from "@/lib/format";
import type { Shock } from "@/lib/play";

export const QuakeList = memo(function QuakeList({ quakes, onPick }: { quakes: Shock[]; onPick: (q: Shock) => void }) {
  return (
    <ul className="quakes">
      {quakes.map((q) => <li key={q.id}><button type="button" onClick={() => onPick(q)}><strong>{q.mag.toFixed(1)}</strong><span>{q.place || "Unnamed place"}</span><small>{q.time ? ago(Date.now() - q.time) : q.year}</small></button></li>)}
    </ul>
  );
});
