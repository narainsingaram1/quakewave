import type * as GeoJSON from "geojson";
import type { ExpressionSpecification, FilterSpecification, GeoJSONSource, ImageSource, ImageSourceSpecification, Map as MapLibre, SymbolLayerSpecification } from "maplibre-gl";
import { GROUPS, KIND_LIST, KINDS, type Asset, type Group, type Hit, type Kind, type Verdict } from "./impact";
import type { ShakeMap } from "./shakemap";
import { HEAT, night } from "./theme";

/** What each verdict looks like, here and in the panel. */
export const VERDICT: Record<Verdict, { color: string; label: string }> = {
  time: { color: "#4fcf9a", label: "Enough time" },
  short: { color: "#f6b91a", label: "Too short" },
  blind: { color: "#ff4f64", label: "No warning" },
  unknown: { color: "#c3d0d6", label: "No alert time" },
  calm: { color: "#7f98a4", label: "Not shaken" },
};

/** Marks on a 16 by 16 grid. */
export const GLYPH: Record<Kind, string> = {
  hospital: "M6.5 3h3v3.5H13v3H9.5V13h-3V9.5H3v-3h3.5z",
  fire: "M8 2c.6 2.4 3.8 3.8 3.8 7.2A3.8 3.8 0 0 1 8 13.5 3.8 3.8 0 0 1 4.2 9.7C4.2 8 5.2 7.2 5.7 6c.8.5 1.1 1.1 1.2 1.8C7.8 6.5 8.2 4.5 8 2z",
  station: "M5 2.5h6A1.5 1.5 0 0 1 12.5 4v5.5A1.5 1.5 0 0 1 11 11l1.5 2.5H11L10 11.8H6L5 13.5H3.5L5 11A1.5 1.5 0 0 1 3.5 9.5V4A1.5 1.5 0 0 1 5 2.5zM5 4v3h6V4z",
  rail: "M5 2.5h6A1.5 1.5 0 0 1 12.5 4v5.5A1.5 1.5 0 0 1 11 11l1.5 2.5H11L10 11.8H6L5 13.5H3.5L5 11A1.5 1.5 0 0 1 3.5 9.5V4A1.5 1.5 0 0 1 5 2.5zM5 4v3h6V4z",
  airport: "M7.2 2.6c0-1.1 1.6-1.1 1.6 0v3.6l5 3v1.5l-5-1.5v2.9l1.5 1.1v1.1L8 13.6l-2.3.7v-1.1l1.5-1.1V9.2l-5 1.5V9.2l5-3z",
  bridge: "M1.5 10h13v1.6h-1.7V13.5h-1.6v-1.9H4.8v1.9H3.2v-1.9H1.5zM3.2 3h1.6c.4 2.7 1.6 4.2 3.2 4.2s2.8-1.5 3.2-4.2h1.6v6h-1.6V6.8C10.4 8 9.3 8.7 8 8.7S5.6 8 4.8 6.8V9H3.2z",
  gas: "M2 6h2v1h2.2V5H5V3.5h6V5H9.8v2H12V6h2v6h-2v-1H4v1H2z",
  plant: "M9.2 1.8 3.8 9h3.4l-.8 5.2L12.2 6.8H8.6z",
  substation: "M9.2 1.8 3.8 9h3.4l-.8 5.2L12.2 6.8H8.6z",
  refinery: "M2.5 13.5V7l3.3 2.2V7l3.3 2.2V2.5h2.6l.8 11z",
  dam: "M4 3h3l3.5 7H4zM2 11.5h12V13H2z",
  water: "M8 2.2c2.4 3 3.9 5 3.9 7.1a3.9 3.9 0 0 1-7.8 0C4.1 7.2 5.6 5.2 8 2.2z",
  data: "M3 3h10v2.8H3zM3 6.7h10v2.8H3zM3 10.4h10v2.8H3z",
  site: "M8 2l1.8 3.9 4.2.5-3.1 2.9.8 4.2L8 11.4l-3.7 2.1.8-4.2L2 6.4l4.2-.5z",
};

const VERDICTS = Object.keys(VERDICT) as Verdict[];
const byVerdict = (): ExpressionSpecification => ["match", ["get", "v"], ...VERDICTS.flatMap((v) => [v, VERDICT[v].color]), "#fff"] as unknown as ExpressionSpecification;

function badge(kind: Kind, verdict: Verdict): ImageData | null {
  const c = document.createElement("canvas");
  c.width = c.height = 44;
  const x = c.getContext("2d");
  if (!x) return null;
  x.scale(2, 2);
  x.beginPath();
  // Places hit without warning are square, so color is not the only sign.
  x.roundRect(1.5, 1.5, 19, 19, verdict === "blind" ? 3 : 9.5);
  x.fillStyle = VERDICT[verdict].color;
  x.fill();
  x.lineWidth = 1.5;
  x.strokeStyle = night.space;
  x.stroke();
  x.translate(4.2, 4.2);
  x.scale(0.85, 0.85);
  x.fillStyle = night.space;
  x.fill(new Path2D(GLYPH[kind]), "evenodd");
  return x.getImageData(0, 0, 44, 44);
}

const EMPTY: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };
const HOME: Corners = [[-1, 1], [1, 1], [1, -1], [-1, -1]];
const WORLD: Corners = [[-180, 84], [180, 84], [180, -84], [-180, -84]];
/** From this zoom on, the map loads everything in view instead of the world sample. */
export const NEAR = 5.5;
type Corners = [[number, number], [number, number], [number, number], [number, number]];
/** The layers a click can hit, the ones on top first. */
export const PIN_LAYERS = ["pin-sites", "pins", "pin-dots", "pin-lines"];
/** The same for places the earthquake does not reach. */
export const CALM_LAYERS = ["calm", "calm-dots", "calm-lines"];

export function addPins(m: MapLibre): void {
  for (const kind of KIND_LIST) for (const v of VERDICTS) {
    const image = badge(kind, v);
    if (image) m.addImage(`${kind}-${v}`, image, { pixelRatio: 2 });
  }
  for (const id of ["people-world", "shakemap"]) {
    const world = id === "people-world";
    m.addSource(id, { type: "image", ...(world ? { url: "/data/lifelines/people.png" } : {}), coordinates: world ? WORLD : HOME } as ImageSourceSpecification);
    m.addLayer({ id, type: "raster", source: id, layout: { visibility: "none" }, paint: { "raster-fade-duration": 0, "raster-opacity": world ? 0.55 : 0.62 }, ...(world ? { maxzoom: NEAR } : {}) }, "waves");
  }
  m.addSource("calm", { type: "geojson", data: EMPTY });
  m.addSource("calm-lines", { type: "geojson", data: EMPTY });
  m.addLayer({ id: "calm-lines", type: "line", source: "calm-lines", paint: { "line-color": VERDICT.calm.color, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.8, 9, 2], "line-opacity": 0.7 } }, "past");
  m.addLayer({ id: "calm-dots", type: "circle", source: "calm", paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 0.8, 6, 1.5, 9, 3], "circle-color": VERDICT.calm.color, "circle-opacity": 0.75 } }, "past");
  m.addSource("pin-lines", { type: "geojson", data: EMPTY });
  m.addSource("pins", { type: "geojson", data: EMPTY });
  m.addLayer({ id: "pin-lines", type: "line", source: "pin-lines", layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": byVerdict(), "line-width": ["interpolate", ["linear"], ["zoom"], 3, 1, 8, 3, 11, 5], "line-opacity": 0.85 } }, "past");
  // Every place is at least a dot; badges take turns where there is room.
  m.addLayer({ id: "pin-dots", type: "circle", source: "pins", paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 3, 0.9, 6, 1.8, 9, 3.2], "circle-color": byVerdict(), "circle-opacity": 0.8 } }, "past");
  m.addLayer({ id: "pin-on", type: "circle", source: "pins", filter: ["==", ["id"], -1], paint: { "circle-radius": 15, "circle-opacity": 0, "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
  m.addLayer({ id: "pins", type: "symbol", source: "pins", minzoom: 3.4, layout: { "icon-image": ["concat", ["get", "k"], "-", ["get", "v"]], "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.72, 8, 1], "icon-padding": ["interpolate", ["linear"], ["zoom"], 4, 9, 8, 3, 11, 1], "symbol-sort-key": ["get", "rank"] } }, "levels");
  // Under the shaken places, which claim their room first.
  m.addLayer({ id: "calm", type: "symbol", source: "calm", layout: { "icon-image": ["concat", ["get", "k"], "-calm"], "icon-size": ["interpolate", ["linear"], ["zoom"], 1, 0.6, 8, 0.9], "icon-padding": ["interpolate", ["linear"], ["zoom"], 1, 13, 5.4, 22, 5.6, 14, 8, 6, 10, 1], "symbol-sort-key": ["get", "rank"] } }, "pins");
  // The largest cities keep their names; smaller ones fit around the badges.
  const large = [">=", ["get", "population"], ["step", ["zoom"], 4e6, 4, 1.5e6, 6, 4e5, 8, 5e4]];
  const towns = m.getStyle().layers.find((l) => l.id === "towns") as SymbolLayerSpecification;
  m.addLayer({ ...towns, id: "towns-small", filter: ["!", large] as unknown as FilterSpecification }, "calm");
  m.setFilter("towns", large as unknown as FilterSpecification);
  // Someone's own sites, and the place they chose, never give way to a label.
  const always = { "icon-image": ["concat", ["get", "k"], "-", ["get", "v"]] as unknown as ExpressionSpecification, "icon-overlap": "always" as const, "icon-ignore-placement": true };
  m.addLayer({ id: "pin-sites", type: "symbol", source: "pins", filter: ["==", ["get", "k"], "site"], layout: always });
  m.addLayer({ id: "pin-chosen", type: "symbol", source: "pins", filter: ["==", ["id"], -1], layout: always });
}

/** A scattered order from 0 to 1, so that no corner of the map takes all the badges. */
const scatter = (id: number) => ((id * 7919) % 10007) / 10007;
/**
 * The zoom from which a place asks for a badge; until then it is a dot. Only
 * some 80 badges fit on the screen, and laying out thousands more that never
 * show would stop the map each time it loads. Up to 250 of a kind compete at the
 * zoom that shows all `km` around, and four times as many with each step closer.
 */
export function badgeFrom(id: number, ofKind: number, km: number): number {
  const whole = Math.log2((40075 * 800) / (512 * 2 * Math.max(20, km)));
  return Math.max(0, Math.round((Math.floor(whole) + Math.log2(Math.max(1e-6, (scatter(id) * ofKind) / 250)) / 2) * 10) / 10);
}
const HAS_BADGE = ["<=", ["get", "z"], ["zoom"]];
function countKinds(list: Asset[]): Map<Kind, number> {
  const n = new Map<Kind, number>();
  for (const a of list) n.set(a.kind, (n.get(a.kind) ?? 0) + 1);
  return n;
}

/** New shapes for a source. An empty one is hidden, because the map does work on every frame for each source it shows. */
export function fill(m: MapLibre, source: string, data: GeoJSON.GeoJSON, layers: string[], empty: boolean): void {
  const seen = empty ? "none" : "visible";
  for (const id of layers) if ((m.getLayoutProperty(id, "visibility") ?? "visible") !== seen) m.setLayoutProperty(id, "visibility", seen);
  m.getSource<GeoJSONSource>(source)?.setData(data);
}

/** Places to look at that the earthquake does not reach. */
export function setCalm(m: MapLibre, assets: Asset[], km: number): void {
  const total = countKinds(assets);
  const [points, lines]: [GeoJSON.Feature[], GeoJSON.Feature[]] = [[], []];
  assets.forEach((a, id) => {
    const properties = { k: a.kind, v: "calm", z: badgeFrom(id, total.get(a.kind)!, km), rank: Math.round(scatter(id) * 10007) + (a.kind === "station" || a.kind === "fire" ? 6000 : 0) };
    if (a.line) lines.push({ type: "Feature", id, properties, geometry: { type: "LineString", coordinates: a.line } });
    else points.push({ type: "Feature", id, properties, geometry: { type: "Point", coordinates: [a.lon, a.lat] } });
  });
  m.getSource<GeoJSONSource>("calm")?.setData({ type: "FeatureCollection", features: points });
  m.getSource<GeoJSONSource>("calm-lines")?.setData({ type: "FeatureCollection", features: lines });
}

/** Kinds take turns for the badges, so that one common kind does not crowd out the others. */
export function setPins(m: MapLibre, hits: Hit[], km: number): void {
  const seen = new Map<Kind, number>();
  const total = countKinds(hits);
  const [points, lines]: [GeoJSON.Feature[], GeoJSON.Feature[]] = [[], []];
  for (const h of hits) {
    const nth = (seen.get(h.kind) ?? 0) + 1;
    seen.set(h.kind, nth);
    const properties = { k: h.kind, v: h.verdict, z: badgeFrom(h.id, total.get(h.kind)!, km), rank: h.kind === "site" ? 0 : nth / Math.sqrt(total.get(h.kind)!) };
    if (h.line) lines.push({ type: "Feature", id: h.id, properties, geometry: { type: "LineString", coordinates: h.line } });
    else points.push({ type: "Feature", id: h.id, properties, geometry: { type: "Point", coordinates: [h.lon, h.lat] } });
  }
  fill(m, "pins", { type: "FeatureCollection", features: points }, ["pins", "pin-dots", "pin-on", "pin-sites", "pin-chosen"], !points.length);
  fill(m, "pin-lines", { type: "FeatureCollection", features: lines }, ["pin-lines"], !lines.length);
}

export function showGroups(m: MapLibre, on: Set<Group>): void {
  const kinds = KIND_LIST.filter((k) => on.has(KINDS[k].group));
  const filter = ["in", ["get", "k"], ["literal", kinds]] as unknown as FilterSpecification;
  const and = (...more: unknown[]) => ["all", filter, ...more] as unknown as FilterSpecification;
  for (const id of [...CALM_LAYERS, ...PIN_LAYERS]) m.setFilter(id, id === "pin-sites" ? and(["==", ["get", "k"], "site"]) : id === "pins" || id === "calm" ? and(HAS_BADGE) : filter);
}
export function markPin(m: MapLibre, id: number | null): void {
  for (const layer of ["pin-on", "pin-chosen"]) m.setFilter(layer, ["==", ["id"], id ?? -1]);
}
export const ALL_GROUPS = GROUPS.map((g) => g.id);

// Pictures laid over the ground ------------------------------------------------

const rise = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (Math.min(85, Math.max(-85, lat)) * Math.PI) / 360));
const sink = (y: number) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const RAMP = HEAT.map(rgb);

/** The ShakeMap in the page's own shaking colors. Rows are respaced because the map stretches with latitude. */
export async function layShakeMap(m: MapLibre, s: ShakeMap, wanted: () => boolean): Promise<void> {
  const c = document.createElement("canvas");
  [c.width, c.height] = [s.nx, s.ny];
  const x = c.getContext("2d");
  if (!x) return;
  const image = x.createImageData(s.nx, s.ny);
  const [top, bottom] = [rise(s.north), rise(s.south)];
  for (let r = 0; r < s.ny; r++) {
    const lat = sink(top + ((bottom - top) * r) / (s.ny - 1));
    const j = Math.min(s.ny - 1, Math.max(0, Math.round(((lat - s.south) / (s.north - s.south)) * (s.ny - 1))));
    for (let i = 0; i < s.nx; i++) {
      const v = s.level[j * s.nx + i]!;
      const at = Math.min(RAMP.length - 1.001, Math.max(0, v - 2));
      const [a, b, f] = [RAMP[Math.floor(at)]!, RAMP[Math.floor(at) + 1]!, at % 1];
      const o = (r * s.nx + i) * 4;
      for (let k = 0; k < 3; k++) image.data[o + k] = a[k]! + (b[k]! - a[k]!) * f;
      // Fade out at the edge, where USGS stopped drawing but the shaking did not stop.
      const edge = Math.min(1, Math.min(i, s.nx - 1 - i) / (s.nx * 0.12), Math.min(r, s.ny - 1 - r) / (s.ny * 0.12));
      image.data[o + 3] = 255 * Math.min(1, Math.max(0, (v - 1.5) / 2)) * edge;
    }
  }
  x.putImageData(image, 0, 0);
  const picture = await createImageBitmap(c);
  if (wanted()) m.getSource<ImageSource>("shakemap")?.updateImage({ image: picture, coordinates: [[s.west, s.north], [s.east, s.north], [s.east, s.south], [s.west, s.south]] });
}
