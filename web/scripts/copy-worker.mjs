// MapLibre runs its worker as a separate module; serve it from our own site.
import { cpSync, mkdirSync } from "node:fs";

const to = "public/map/worker";
mkdirSync(to, { recursive: true });
for (const f of ["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs"]) cpSync(`node_modules/maplibre-gl/dist/${f}`, `${to}/${f}`);
