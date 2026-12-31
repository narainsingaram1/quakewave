import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibre } from "maplibre-gl";
import type { Cells } from "./impact";
import { reach, type Shock } from "./play";
import type { Playhead } from "./playhead";
import { estimate } from "./rupture";
import { HEAT, night } from "./theme";
import { destination, distanceKm } from "./traveltime";
import type { WorldTimes } from "./world";

/*
 * Waves, shaking and stations, drawn by the graphics card inside the map.
 *
 * Choosing an earthquake uploads one disc around it and one point per station,
 * each carrying its distance or arrival times. After that a frame changes only
 * a few numbers: no shapes are rebuilt and nothing goes through the map worker.
 */

const RINGS = 96;
const TURNS = 192;
const NEVER = 1e6;

/** Web Mercator, 0 to 1, which MapLibre's own shader code projects onto the globe. */
export function mercator(lon: number, lat: number): [number, number] {
  const y = Math.min(89.9, Math.max(-89.9, lat)) * (Math.PI / 180);
  return [lon / 360 + 0.5, 0.5 - Math.log(Math.tan(Math.PI / 4 + y / 2)) / (2 * Math.PI)];
}

const ringKm = (i: number, most: number) => most * (i / RINGS) ** 2.2;

/** A disc around the source: x, y, distance, shaking level and turn (0 to 1) for each corner. */
export function disc(q: Shock, most: number): Float32Array {
  const out = new Float32Array((RINGS + 1) * (TURNS + 1) * 5);
  const shaking = estimate(q);
  let o = 0;
  for (let i = 0; i <= RINGS; i++) {
    const km = ringKm(i, most);
    for (let j = 0; j <= TURNS; j++) {
      const [lon, lat] = destination(q, km, (j / TURNS) * 2 * Math.PI);
      const [x, y] = mercator(lon, lat);
      out[o++] = x; out[o++] = y; out[o++] = km; out[o++] = shaking({ lat, lon }, km); out[o++] = j / TURNS;
    }
  }
  return out;
}

function discIndex(): Uint16Array {
  const out = new Uint16Array(RINGS * TURNS * 6);
  let o = 0;
  for (let i = 0; i < RINGS; i++) for (let j = 0; j < TURNS; j++) {
    const a = i * (TURNS + 1) + j;
    const b = a + TURNS + 1;
    out[o++] = a; out[o++] = b; out[o++] = a + 1; out[o++] = a + 1; out[o++] = b; out[o++] = b + 1;
  }
  return out;
}

const vec = (hex: string) => `vec3(${[1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(4)).join(",")})`;

const DISC_VERTEX = `
in vec2 a_pos; in vec3 a_at;
out vec3 v_at;
void main() { v_at = a_at; gl_Position = projectTile(a_pos); }`;

const DISC_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_at; // distance, shaking level, turn
uniform vec2 u_front; // how far the P and S waves have come, or -1
uniform vec2 u_fade;
uniform float u_dot; // canvas pixels in one CSS pixel
uniform float u_shaking;
uniform float u_dashes;
out vec4 color;
const vec3 HEAT[${HEAT.length}] = vec3[](${HEAT.map(vec).join(",")});
vec4 over(vec4 under, vec3 c, float a) { return vec4(c * a, a) + under * (1.0 - a); }
void main() {
  float km = v_at.x, level = v_at.y;
  float px = max(fwidth(km), 1e-4);
  float slope = max(fwidth(level), 1e-5);
  float dashes = abs(fract(v_at.z * u_dashes) - 0.5);
  float dashEdge = max(fwidth(v_at.z * u_dashes), 1e-4);
  vec2 off = (km - u_front) / (px * u_dot);
  vec4 c = vec4(0.0);

  if (u_shaking > 0.0 && level > 1.5) {
    float shaken = u_front.y > 0.0 ? 1.0 - smoothstep(-1.0, 1.0, off.y) : 0.0;
    float rank = clamp(level - 2.0, 0.0, ${(HEAT.length - 1).toFixed(1)});
    int i = int(min(rank, ${(HEAT.length - 2).toFixed(1)}));
    vec3 heat = mix(HEAT[i], HEAT[i + 1], rank - float(i));
    c = over(c, heat, smoothstep(1.5, 3.2, level) * mix(0.26, 0.66, shaken) * u_shaking);
    // One line where each level rounds up to the next.
    float line = 1.0 - smoothstep(0.35, 1.1, abs(fract(level) - 0.5) / (slope * u_dot));
    c = over(c, mix(heat, vec3(1.0), 0.35), line * step(2.2, level) * mix(0.45, 0.85, shaken) * u_shaking);
  }
  if (u_front.x > 0.0) {
    float wake = off.x < 0.0 ? exp((km - u_front.x) / (0.10 * u_front.x + 12.0)) * 0.16 : 0.0;
    float dash = 1.0 - smoothstep(0.30 - dashEdge, 0.30 + dashEdge, dashes);
    float core = (1.0 - smoothstep(0.6, 1.5, abs(off.x))) * mix(0.12, 0.95, dash);
    c = over(c, ${vec(night.p)}, max(wake, core) * u_fade.x);
  }
  if (u_front.y > 0.0) {
    float wake = off.y < 0.0 ? exp((km - u_front.y) / (0.12 * u_front.y + 10.0)) * 0.42 : 0.0;
    float glow = exp(-off.y * off.y / 90.0) * 0.38;
    c = over(c, ${vec(night.s)}, max(wake, glow) * u_fade.y);
    c = over(c, ${vec(night.s)}, (1.0 - smoothstep(2.2, 3.2, abs(off.y))) * u_fade.y);
    c = over(c, vec3(1.0, 0.86, 0.66), (1.0 - smoothstep(0.3, 1.3, abs(off.y))) * u_fade.y);
  }
  color = c;
}`;

const POINT_VERTEX = `
in vec2 a_pos; in vec2 a_wave; // when the P and S waves arrive
uniform float u_time, u_size;
out vec4 v_color; out float v_size;
void main() {
  float p = step(a_wave.x, u_time), s = step(a_wave.y, u_time);
  float fresh = max(p * exp((a_wave.x - u_time) / 6.0), s * exp((a_wave.y - u_time) / 9.0));
  vec3 c = mix(mix(${vec(night.station)}, ${vec(night.p)}, p), ${vec("#ff8a5c")}, s);
  v_color = vec4(mix(c, vec3(1.0), fresh * 0.7), mix(0.6, 0.85, p));
  v_size = u_size * (1.0 + 0.25 * p + 0.9 * fresh);
  gl_PointSize = v_size + 1.0;
  gl_Position = projectTile(a_pos);
}`;

const POINT_FRAGMENT = `#version 300 es
precision highp float;
in vec4 v_color; in float v_size;
out vec4 color;
void main() {
  float r = length(gl_PointCoord - 0.5) * (v_size + 1.0);
  float a = v_color.a * (1.0 - smoothstep(v_size * 0.5 - 0.7, v_size * 0.5 + 0.3, r));
  color = vec4(v_color.rgb * a, a);
}`;

const SHADES = ["#16414f", "#1f6b80", "#37a0bb", "#7bd4ea", "#e2f8ff"];
const CELL_VERTEX = `
in vec4 a_cell; // x, y, size and shade of one hexagon
uniform float u_least; // the smallest size still seen
out vec3 v_color;
const vec3 SHADE[${SHADES.length}] = vec3[](${SHADES.map(vec).join(",")});
void main() {
  // Six corners as a strip: 0, 1, 5, 2, 4, 3.
  int i = gl_VertexID;
  float turn = float(i == 0 ? 0 : i == 5 ? 3 : (i & 1) == 1 ? (i + 1) / 2 : 6 - i / 2) * 1.0471976 + 0.3;
  v_color = SHADE[int(a_cell.w)];
  gl_Position = projectTile(a_cell.xy + vec2(sin(turn), cos(turn)) * max(a_cell.z, u_least));
}`;
const CELL_FRAGMENT = `#version 300 es
precision mediump float;
in vec3 v_color;
out vec4 color;
void main() { color = vec4(v_color, 1.0) * 0.38; }`;

type GL = WebGL2RenderingContext;
interface Program { program: WebGLProgram; checked: boolean; at: (name: string) => WebGLUniformLocation | null }

/** One shader pair. MapLibre swaps its projection code while zooming, so there is one build for each kind. */
class Shader {
  private built = new Map<string, Program>();
  constructor(private vertex: string, private fragment: string, private inputs: string[]) {}
  /** Starts the build without waiting for it, so that the first use does not stop the page. */
  warm(gl: GL, input: CustomRenderMethodInput): void {
    if (!this.built.has(input.shaderData.variantName)) this.build(gl, input);
  }
  private build(gl: GL, input: CustomRenderMethodInput): Program {
    const { variantName, vertexShaderPrelude, define } = input.shaderData;
    const program = gl.createProgram();
    for (const [kind, code] of [[gl.VERTEX_SHADER, `#version 300 es\n${vertexShaderPrelude}\n${define}\n${this.vertex}`], [gl.FRAGMENT_SHADER, this.fragment]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    this.inputs.forEach((name, i) => gl.bindAttribLocation(program, i, name));
    gl.linkProgram(program);
    const found = new Map<string, WebGLUniformLocation | null>();
    const b: Program = { program, checked: false, at: (name) => { if (!found.has(name)) found.set(name, gl.getUniformLocation(program, name)); return found.get(name)!; } };
    this.built.set(variantName, b);
    return b;
  }
  use(gl: GL, input: CustomRenderMethodInput): Program {
    const b = this.built.get(input.shaderData.variantName) ?? this.build(gl, input);
    if (!b.checked) {
      b.checked = true;
      if (!gl.getProgramParameter(b.program, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw new Error(`Map shader failed: ${gl.getProgramInfoLog(b.program)} ${gl.getAttachedShaders(b.program)?.map((s) => gl.getShaderInfoLog(s)).join(" ")}`);
      }
    }
    gl.useProgram(b.program);
    const d = input.defaultProjectionData;
    gl.uniformMatrix4fv(b.at("u_projection_matrix"), false, d.mainMatrix as Float32Array);
    gl.uniformMatrix4fv(b.at("u_projection_fallback_matrix"), false, d.fallbackMatrix as Float32Array);
    gl.uniform4f(b.at("u_projection_tile_mercator_coords"), ...d.tileMercatorCoords);
    gl.uniform4f(b.at("u_projection_clipping_plane"), ...d.clippingPlane);
    gl.uniform4f(b.at("u_projection_tile_origin"), ...d.tileOrigin);
    gl.uniform2f(b.at("u_projection_tile_origin_position"), ...d.tileOriginPosition);
    gl.uniform1f(b.at("u_projection_transition"), d.projectionTransition);
    return b;
  }
  drop(gl: GL): void {
    for (const b of this.built.values()) gl.deleteProgram(b.program);
    this.built.clear();
  }
}

/** Points the inputs at one buffer of floats. */
function layout(gl: GL, sizes: number[]): { vao: WebGLVertexArrayObject; buffer: WebGLBuffer } {
  const [vao, buffer] = [gl.createVertexArray(), gl.createBuffer()];
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = sizes.reduce((a, b) => a + b, 0) * 4;
  let offset = 0;
  sizes.forEach((n, i) => {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride, offset);
    offset += n * 4;
  });
  return { vao, buffer };
}

const dots = (gl: GL, map: MapLibre) => gl.drawingBufferWidth / Math.max(1, map.getCanvas().clientWidth);
/** Kilometres that one CSS pixel covers at the middle of the map. */
export const kmPerPixel = (map: MapLibre) => (40075 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());

/** Milliseconds between screen refreshes. Loading delays many of the frames, so the shortest gaps tell. */
let refresh = 16.7;
function measureRefresh(): void {
  const at: number[] = [];
  const tick = (t: number) => {
    at.push(t);
    if (at.length < 30) requestAnimationFrame(tick);
    else refresh = at.slice(1).map((x, i) => x - at[i]!).sort((a, b) => a - b)[3]!;
  };
  requestAnimationFrame(tick);
}
export const frameTime = (): number => refresh;
/** Draws the next frame; on a 120 Hz screen every second one, which looks the same for half the work. */
const again = (map: MapLibre) => (refresh < 12 ? requestAnimationFrame(() => map.triggerRepaint()) : map.triggerRepaint());

/** Shaking and the two wavefronts. */
export class WaveLayer implements CustomLayerInterface {
  readonly id = "waves";
  readonly type = "custom";
  shaking = true;
  /** Called on each frame with how far each wave has come, to place the labels. */
  onFrame: ((p: number, s: number) => void) | null = null;
  private quake: Shock | null = null;
  private fresh = false;
  private felt = 0;
  private map: MapLibre | null = null;
  private shape: { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; index: WebGLBuffer } | null = null;
  private shader = new Shader(DISC_VERTEX, DISC_FRAGMENT, ["a_pos", "a_at"]);
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private times: WorldTimes, private head: Playhead) {}

  show(q: Shock | null, felt: number): void {
    this.quake = q;
    this.felt = felt;
    this.fresh = true;
    this.map?.triggerRepaint();
  }
  onAdd(map: MapLibre, gl: GL): void {
    this.map = map;
    measureRefresh();
    const { vao, buffer } = layout(gl, [2, 3]);
    const index = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, discIndex(), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.shape = { vao, buffer, index };
    this.fresh = true;
  }
  onRemove(_: MapLibre, gl: GL): void {
    clearTimeout(this.timer);
    this.shader.drop(gl);
    if (this.shape) { gl.deleteVertexArray(this.shape.vao); gl.deleteBuffer(this.shape.buffer); gl.deleteBuffer(this.shape.index); }
    this.map = this.shape = null;
  }
  render = (gl: GL | WebGLRenderingContext, input: CustomRenderMethodInput): void => {
    const { quake: q, map, shape, times } = this;
    if (!map || !shape || !("bindVertexArray" in gl)) return;
    if (!q) { this.shader.warm(gl, input); return; }
    const most = times.reach;
    if (this.fresh) {
      gl.bindBuffer(gl.ARRAY_BUFFER, shape.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, disc(q, most), gl.STATIC_DRAW);
      this.fresh = false;
    }
    const t = this.head.now();
    const [p, s] = [reach(times, "p", t, q.depth), reach(times, "s", t, q.depth)];
    const fade = (km: number) => Math.min(1, Math.max(0, (most * 0.98 - km) / (most * 0.12)));
    // Leave out the part of the disc that nothing has reached.
    const edge = Math.max(fade(p) ? p * 1.02 + 20 * kmPerPixel(map) : 0, fade(s) ? s * 1.02 + 20 * kmPerPixel(map) : 0, this.shaking ? this.felt : 0);
    const rings = Math.min(RINGS, Math.ceil(RINGS * (edge / most) ** (1 / 2.2)) + 1);
    const { at } = this.shader.use(gl, input);
    gl.uniform2f(at("u_front"), p > 0 && fade(p) ? p : -1, s > 0 && fade(s) ? s : s > 0 ? most * 2 : -1);
    gl.uniform2f(at("u_fade"), fade(p), fade(s));
    gl.uniform1f(at("u_dot"), dots(gl, map));
    // About 20 pixels to a dash, halving each one as the ring grows.
    gl.uniform1f(at("u_dashes"), 2 ** Math.round(Math.log2(Math.max(16, Math.min(256, (2 * Math.PI * p) / (20 * kmPerPixel(map)))))));
    gl.uniform1f(at("u_shaking"), this.shaking ? 1 : 0);
    gl.bindVertexArray(shape.vao);
    gl.drawElements(gl.TRIANGLES, rings * TURNS * 6, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
    this.onFrame?.(fade(p) > 0.4 ? p : 0, fade(s) > 0.4 ? s : 0);

    // Slow playback moves less than a pixel in many frames; those are not drawn.
    clearTimeout(this.timer);
    if (!this.head.playing) return;
    const wait = this.head.pause(kmPerPixel(map));
    if (wait < 17) again(map);
    else this.timer = setTimeout(() => map.triggerRepaint(), wait);
  };
}

/** Every station, coloring itself as each wave arrives. */
export class StationLayer implements CustomLayerInterface {
  readonly id = "stations";
  readonly type = "custom";
  visible = true;
  private quake: Shock | null = null;
  private fresh = true;
  private map: MapLibre | null = null;
  private shape: ReturnType<typeof layout> | null = null;
  private shader = new Shader(POINT_VERTEX, POINT_FRAGMENT, ["a_pos", "a_wave"]);
  constructor(private at: number[], private times: WorldTimes, private head: Playhead) {}

  show(q: Shock | null): void {
    this.quake = q;
    this.fresh = true;
    this.map?.triggerRepaint();
  }
  private points(): Float32Array {
    const { at, quake: q, times } = this;
    const out = new Float32Array(at.length * 2);
    for (let i = 0; i < at.length; i += 2) {
      const [lat, lon] = [at[i]!, at[i + 1]!];
      const km = q ? distanceKm(q, { lat, lon }) : Infinity;
      out.set(mercator(lon, lat), i * 2);
      const near = q && km < times.reach * 0.9;
      out[i * 2 + 2] = near ? times.p(km, q.depth) : NEVER;
      out[i * 2 + 3] = near ? times.s(km, q.depth) : NEVER;
    }
    return out;
  }
  onAdd(map: MapLibre, gl: GL): void {
    this.map = map;
    this.shape = layout(gl, [2, 2]);
    gl.bindVertexArray(null);
    this.fresh = true;
  }
  onRemove(_: MapLibre, gl: GL): void {
    this.shader.drop(gl);
    if (this.shape) { gl.deleteVertexArray(this.shape.vao); gl.deleteBuffer(this.shape.buffer); }
    this.map = this.shape = null;
  }
  render = (gl: GL | WebGLRenderingContext, input: CustomRenderMethodInput): void => {
    const { map, shape } = this;
    if (!this.visible || !map || !shape || !("bindVertexArray" in gl)) return;
    if (this.fresh) {
      gl.bindBuffer(gl.ARRAY_BUFFER, shape.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.points(), gl.STATIC_DRAW);
      this.fresh = false;
    }
    const { at } = this.shader.use(gl, input);
    gl.uniform1f(at("u_time"), this.quake ? this.head.now() : -1);
    gl.uniform1f(at("u_size"), Math.min(4.5, 1.3 + 0.4 * Math.max(0, map.getZoom() - 1)) * dots(gl, map));
    gl.bindVertexArray(shape.vao);
    gl.drawArrays(gl.POINTS, 0, this.at.length / 2);
    gl.bindVertexArray(null);
  };
}

const KEEP = 40; // population tiles left on the graphics card

/** Where people live, as hexagons of about 6 km. Each tile is sent to the graphics card once; moving around then costs nothing more. */
export class PeopleLayer implements CustomLayerInterface {
  readonly id = "people";
  readonly type = "custom";
  visible = true;
  private cells: Cells[] = [];
  private map: MapLibre | null = null;
  private tiles = new Map<Cells, { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; count: number }>();
  private shader = new Shader(CELL_VERTEX, CELL_FRAGMENT, ["a_cell"]);
  constructor(private from: number) {}

  show(cells: Cells[]): void {
    this.cells = cells;
    this.map?.triggerRepaint();
  }
  onAdd(map: MapLibre): void { this.map = map; }
  onRemove(_: MapLibre, gl: GL): void {
    this.shader.drop(gl);
    for (const t of this.tiles.values()) { gl.deleteVertexArray(t.vao); gl.deleteBuffer(t.buffer); }
    this.tiles.clear();
    this.map = null;
  }
  private send(gl: GL, cells: Cells) {
    const { vao, buffer } = layout(gl, [4]);
    gl.vertexAttribDivisor(0, 1);
    const data = hexagons(cells);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const tile = { vao, buffer, count: data.length / 4 };
    this.tiles.set(cells, tile);
    return tile;
  }
  render = (gl: GL | WebGLRenderingContext, input: CustomRenderMethodInput): void => {
    const { map } = this;
    if (!map || !("bindVertexArray" in gl)) return;
    if (!this.visible || map.getZoom() < this.from || !this.cells.length) { this.shader.warm(gl, input); return; }
    const { at } = this.shader.use(gl, input);
    gl.uniform1f(at("u_least"), 0.7 / (512 * 2 ** map.getZoom()));
    let sent = 0;
    for (const cells of this.cells) {
      let tile = this.tiles.get(cells);
      // A few new tiles each frame, so that arriving somewhere new stays smooth.
      if (!tile) { if (++sent > 3) continue; tile = this.send(gl, cells); }
      gl.bindVertexArray(tile.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 6, tile.count);
    }
    gl.bindVertexArray(null);
    if (sent > 3) map.triggerRepaint();
    for (const [cells, t] of this.tiles) {
      if (this.tiles.size <= KEEP) break;
      if (this.cells.includes(cells)) continue;
      gl.deleteVertexArray(t.vao);
      gl.deleteBuffer(t.buffer);
      this.tiles.delete(cells);
    }
  };
}

/** One tile as x, y, size and shade for each hexagon with at least 50 people. */
export function hexagons({ lat, lon, people }: Cells): Float32Array {
  const out = new Float32Array(lat.length * 4);
  let o = 0;
  for (let i = 0; i < lat.length; i++) {
    if (people[i]! < 50) continue;
    const [x, y] = mercator(lon[i]!, lat[i]!);
    out[o++] = x; out[o++] = y;
    out[o++] = 3.4 / (40075 * Math.cos((lat[i]! * Math.PI) / 180));
    out[o++] = Math.min(SHADES.length - 1, Math.max(0, Math.floor(Math.log10(people[i]!) - 1)));
  }
  return out.subarray(0, o);
}
