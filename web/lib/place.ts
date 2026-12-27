"use client";
import { useCallback, useEffect, useState } from "react";
import type { Point } from "./world";

export interface Place extends Point { name: string }

const KEY = "quakewave.place";

/** The visitor's own place. It is kept in this browser and never sent anywhere. */
export function usePlace(): [Place | null, (p: Place | null) => void] {
  const [place, set] = useState<Place | null>(null);
  useEffect(() => {
    try {
      const p = JSON.parse(localStorage.getItem(KEY) ?? "null") as Place | null;
      if (p && typeof p.name === "string" && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180) set(p);
    } catch {
      // Storage is blocked or damaged: start without a place.
    }
  }, []);
  const save = useCallback((p: Place | null) => {
    set(p);
    try {
      if (p) localStorage.setItem(KEY, JSON.stringify(p));
      else localStorage.removeItem(KEY);
    } catch {
      // It still works for this visit.
    }
  }, []);
  return [place, save];
}
