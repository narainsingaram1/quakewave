/**
 * How hard the ground shakes, on the Modified Mercalli scale (1 to 10).
 *
 * Allen, Wald and Worden (2012), "Intensity attenuation in active crustal
 * regions", without local soil effects. bench/shaking.py measures what stations
 * really recorded; the tests and the Results page compare the two.
 */
export function intensity(mag: number, km: number, depth: number): number {
  const r = Math.hypot(km, depth);
  const near = -0.209 + 2.042 * Math.exp(mag - 5);
  const far = r > 50 ? 0.078 * Math.log(r / 50) : 0;
  return clamp(2.085 + 1.428 * mag - 1.402 * Math.log(Math.hypot(r, near)) + far);
}

/** How far out shaking stays at `mmi` or above, or 0 if it never gets there. */
export function shakingReach(mmi: number, mag: number, depth: number, most = 3000): number {
  if (intensity(mag, 0, depth) < mmi) return 0;
  let [lo, hi] = [0, most];
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2;
    if (intensity(mag, mid, depth) >= mmi) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The formula was fitted to shallow earthquakes; below this it is only a rough guide. */
export const ROUGH_DEPTH = 150;

/** The shaking a plan should count: whatever rounds to "Moderate" (5) or more. */
export const MATTERS = 4.5;

const clamp = (x: number) => Math.min(10, Math.max(1, x));

const WORDS = ["", "Not felt", "Weak", "Weak", "Light", "Moderate", "Strong", "Very strong", "Severe", "Violent", "Extreme"];
const EFFECTS = [
  "", "Nobody notices.", "A few people notice, indoors.", "Like a truck going past.", "Dishes and windows rattle.",
  "Everyone feels it. Small things fall.", "Furniture moves. Plaster cracks.", "Hard to stand. Weak buildings are damaged.",
  "Ordinary buildings are damaged.", "Even strong buildings are badly damaged.", "Most masonry is destroyed.",
];

export const level = (mmi: number): number => Math.round(clamp(mmi));
export const shakingWord = (mmi: number): string => WORDS[level(mmi)]!;
export const shakingEffect = (mmi: number): string => EFFECTS[level(mmi)]!;
