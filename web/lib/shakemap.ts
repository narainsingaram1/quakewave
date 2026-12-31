/** Shaking as USGS mapped it, from instruments, soil and the length of the fault. */
export interface ShakeMap {
  west: number; south: number; east: number; north: number;
  nx: number; ny: number;
  /** Shaking levels, south to north, west to east. 0 where there is no value. */
  level: Float32Array;
  most: number;
}

interface Axis { start: number; stop: number; num: number }
export interface Coverage { domain: { axes: { x: Axis; y: Axis } }; ranges: { MMI: { shape: [number, number]; values: (number | null)[] } } }

export function readCoverage(c: Coverage): ShakeMap {
  const { x, y } = c.domain.axes;
  const [ny, nx] = c.ranges.MMI.shape;
  if (nx !== x.num || ny !== y.num || c.ranges.MMI.values.length !== nx * ny) throw new Error("The ShakeMap is not a grid this page can read.");
  const level = new Float32Array(nx * ny);
  const upward = y.stop > y.start;
  let most = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const v = c.ranges.MMI.values[j * nx + i] ?? 0;
    level[(upward ? j : ny - 1 - j) * nx + i] = v;
    if (v > most) most = v;
  }
  return { west: x.start, east: x.stop, south: Math.min(y.start, y.stop), north: Math.max(y.start, y.stop), nx, ny, level, most };
}

/** The level at a point, or 1 (not felt) beyond the edge of the map. */
export function levelAt(m: ShakeMap, lat: number, lon: number): number {
  // Maps near the date line may run past 180 degrees.
  const around = lon < m.west ? lon + 360 : lon > m.east ? lon - 360 : lon;
  const i = Math.round(((around - m.west) / (m.east - m.west)) * (m.nx - 1));
  const j = Math.round(((lat - m.south) / (m.north - m.south)) * (m.ny - 1));
  if (!(i >= 0 && i < m.nx && j >= 0 && j < m.ny)) return 1;
  return Math.max(1, m.level[j * m.nx + i]!);
}

const USGS = "https://earthquake.usgs.gov/";
interface Detail { properties: { products: { shakemap?: { contents: Record<string, { url: string }> }[] } } }

/** The ShakeMap for a USGS event, or null if USGS has not made one. */
export async function fetchShakeMap(id: string, signal: AbortSignal): Promise<ShakeMap | null> {
  if (!/^[\w-]{3,60}$/.test(id)) return null;
  const get = async <T>(url: string): Promise<T> => {
    const r = await fetch(url, { signal, referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error(`USGS answered ${r.status}.`);
    return r.json() as Promise<T>;
  };
  const detail = await get<Detail>(`${USGS}fdsnws/event/1/query?format=geojson&eventid=${encodeURIComponent(id)}`);
  const files = detail.properties.products.shakemap?.[0]?.contents;
  const url = files?.["download/coverage_mmi_medium_res.covjson"]?.url ?? files?.["download/coverage_mmi_low_res.covjson"]?.url;
  if (!url?.startsWith(USGS)) return null;
  return readCoverage(await get<Coverage>(url));
}
