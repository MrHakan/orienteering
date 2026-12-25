// Relief light: what the real elevation grid says about light, baked once per terrain.
//
// Everything here is read from the same heights as the mesh and the contour map and only
// changes how the surface is SHADED. Geometry, skyline, map and answers never see it, and
// no landform is invented: a gully that shows up in the light is a gully on the map.

import { boxBlur, clamp, smoothstep } from '../engine/grid.js';

export const HORIZON_DIRECTIONS = 16;
/** Slope detail stored in one byte per axis covers -SLOPE_RANGE..SLOPE_RANGE (rise over run). */
export const SLOPE_RANGE = 0.5;
// Sample distances in metres: dense near the point, sparse far away (a 10 degree sun throws 1 km shadows).
const REACH = [8, 14, 22, 34, 50, 74, 108, 156, 225, 325, 470, 680, 980];

/**
 * @param {import('../engine/terrainModel.js').TerrainModel} model
 * @returns {{n:number, horizon:Float32Array, openness:Float32Array, form:Float32Array, flow:Float32Array, slopeX:Float32Array, slopeY:Float32Array}}
 * horizon: tangent of the horizon elevation, HORIZON_DIRECTIONS values per node (bearing k * 360 / directions);
 * openness: visible share of the sky 0..1; form: -1 hollow .. 1 crest; flow: 0..1 drainage line;
 * slopeX/slopeY: local gradient minus the broad slope around it (east, north).
 */
export function bakeRelief(model) {
  const { n, cell, heights: h } = model, N = n * n, last = n - 1;
  const horizon = new Float32Array(N * HORIZON_DIRECTIONS), openness = new Float32Array(N);
  for (let d = 0; d < HORIZON_DIRECTIONS; d++) {
    const bearing = d * 2 * Math.PI / HORIZON_DIRECTIONS, east = Math.sin(bearing) / cell, north = Math.cos(bearing) / cell;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = j * n + i, z = h[k];
      let tan = 0;
      for (const reach of REACH) {
        const x = i + east * reach, y = j + north * reach;
        if (x < 0 || y < 0 || x > last || y > last) break; // off the map lies low ground: open sky
        const a = Math.min(last - 1, x | 0), b = Math.min(last - 1, y | 0), u = x - a, v = y - b, q = b * n + a;
        const rise = h[q] + (h[q + 1] - h[q]) * u + (h[q + n] - h[q]) * v + (h[q] - h[q + 1] - h[q + n] + h[q + n + 1]) * u * v - z;
        if (rise > tan * reach) tan = rise / reach;
      }
      horizon[k * HORIZON_DIRECTIONS + d] = tan;
      openness[k] += (1 - tan / Math.hypot(1, tan)) / HORIZON_DIRECTIONS;
    }
  }

  // Crests and hollows at two scales, both relative to the ground around them.
  const near = boxBlur(h, n, 2, 2), wide = boxBlur(h, n, 6, 2);
  const form = new Float32Array(N);
  for (let k = 0; k < N; k++) form[k] = Math.tanh((h[k] - near[k]) / 1.6 + (h[k] - wide[k]) / 6);

  // Drainage lines, only where the ground really is a hollow (flow routed over flats draws straight lines).
  const accumulation = model.drainage.accumulation, raw = new Float32Array(N);
  for (let k = 0; k < N; k++) raw[k] = smoothstep(Math.log(25), Math.log(900), Math.log(1 + accumulation[k]));
  const flow = boxBlur(raw, n, 1, 1);
  for (let k = 0; k < N; k++) flow[k] *= smoothstep(0, 0.35, -form[k]);

  const gx = new Float32Array(N), gy = new Float32Array(N);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const w = Math.max(0, i - 1), e = Math.min(last, i + 1), s = Math.max(0, j - 1), t = Math.min(last, j + 1);
    gx[j * n + i] = (h[j * n + e] - h[j * n + w]) / ((e - w) * cell);
    gy[j * n + i] = (h[t * n + i] - h[s * n + i]) / ((t - s) * cell);
  }
  const bx = boxBlur(gx, n, 6, 2), by = boxBlur(gy, n, 6, 2);
  for (let k = 0; k < N; k++) { gx[k] -= bx[k]; gy[k] -= by[k]; }
  return { n, horizon, openness, form, flow, slopeX: gx, slopeY: gy };
}

const byte = (v) => Math.round(clamp(v, 0, 1) * 255);

/**
 * RGBA pixels for the shader: sunlight, openness, form (0.5 = even ground), flow.
 * @param {number[]} sun unit vector towards the sun in GL axes (x east, y up, z = -north)
 * @param {Uint8Array} [out] reuse the previous pixels: only the sunlight channel depends on the sun
 */
export function reliefPixels(relief, sun, out = null) {
  const { n, horizon, openness, form, flow } = relief, N = n * n;
  if (!out) {
    out = new Uint8Array(N * 4);
    for (let k = 0; k < N; k++) {
      out[k * 4 + 1] = byte(openness[k]); out[k * 4 + 2] = byte(form[k] * .5 + .5); out[k * 4 + 3] = byte(flow[k]);
    }
  }
  const turn = ((Math.atan2(sun[0], -sun[2]) / (2 * Math.PI)) % 1 + 1) % 1 * HORIZON_DIRECTIONS;
  const a = Math.floor(turn) % HORIZON_DIRECTIONS, b = (a + 1) % HORIZON_DIRECTIONS, t = turn - Math.floor(turn);
  const altitude = Math.atan2(sun[1], Math.hypot(sun[0], sun[2]));
  for (let k = 0; k < N; k++) {
    const q = k * HORIZON_DIRECTIONS, edge = Math.atan(horizon[q + a] + (horizon[q + b] - horizon[q + a]) * t);
    // About five degrees of penumbra: soft edges instead of the 8 m grid's staircase.
    out[k * 4] = byte(smoothstep(-0.045, 0.045, altitude - edge));
  }
  return out;
}

/** RGBA pixels: local slope detail east and north, 0.5 = none. */
export function slopePixels({ n, slopeX, slopeY }) {
  const out = new Uint8Array(n * n * 4);
  for (let k = 0; k < n * n; k++) {
    out[k * 4] = byte(slopeX[k] / SLOPE_RANGE * .5 + .5); out[k * 4 + 1] = byte(slopeY[k] / SLOPE_RANGE * .5 + .5);
    out[k * 4 + 3] = 255;
  }
  return out;
}
