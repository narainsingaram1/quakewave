/** Colors used on canvas. The same values are CSS variables in globals.css. */
export const color = {
  ink: "#14242c",
  ink2: "#4a5d66",
  ink3: "#6d7f87",
  line: "#d3dad6",
  panel: "#fbfcfb",
  p: "#1b62b5",
  s: "#c8371b",
  caution: "#f6b91a",
  sea: "#a9c3ca",
  land: "#e8e6db",
  road: "#a69f8c",
  fault: "#8d5f3f",
};

/** The Watch globe and depth slice, on dark. The same values are CSS variables under `.world`. */
export const night = {
  space: "#050b10",
  sea: "#071219",
  land: "#33464f",
  coast: "#7f9aa6",
  border: "#4a5f6a",
  plate: "#9a9fd8",
  ink: "#e9f0f2",
  ink2: "#9fb2ba",
  station: "#6f8995",
  p: "#62d6f5",
  s: "#ff5a33",
  live: "#ffc27a",
};

/** Shaking colors from level 2 (weak) to 9 (violent), dark to light so they still read in grey. */
export const HEAT = ["#2c2140", "#452650", "#702d58", "#a03950", "#cf5238", "#ee7f2c", "#fbb548", "#ffe9a6"];
export const heat = (level: number): string => HEAT[Math.min(HEAT.length - 1, Math.max(0, level - 2))]!;

export const face = '"Barlow", system-ui, sans-serif';
