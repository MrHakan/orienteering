import { Random } from '../engine/rng.js';
import { surfaceElevation } from '../engine/terrainSurface.js';
import { densityProfile } from './environment.js';
import { TERRAIN_TEXTURES } from './terrainTextures.js';

export const NATURE_STRIDE = 16;
export const SKYLINE_BINS = 256;
const SHADOW = 20;

// aKind = slot + 1 for atlas plants (0 for solid stones and flowers, 20 for ground shadows) plus a fraction:
// fade distance / 1000 m for low plants and solids, height / 20 m for shrubs, trees and shadows.
export const NATURE_VERT = `
attribute vec3 aPos, aNormal, aColor, aRoot;
attribute float aSway, aKind;
attribute vec2 aUV;
uniform mat4 uProj, uView;
uniform float uTime, uGust, uSnow, uDeck;
uniform vec2 uWind;
uniform vec3 uEye, uSunDir;
uniform vec4 uSkyline[${SKYLINE_BINS / 4}];
varying vec3 vWorld, vNormal, vColor, vRoot;
varying vec2 vUV;
varying float vKind;
float skyline(float bin) {
  int k = int(mod(bin, ${SKYLINE_BINS}.0)), r = k - (k / 4) * 4;
  vec4 four = uSkyline[k / 4];
  return r == 0 ? four.x : r == 1 ? four.y : r == 2 ? four.z : four.w;
}
void main() {
  float kind = floor(aKind + .0005), extra = aKind - kind;
  vec2 away = aRoot.xz - uEye.xz;
  float far = length(away), size = smoothstep(2.2, 3.4, far);
  vec3 rel = aPos - aRoot;
  if (kind < 4.0) {
    // Low plants shrink into the ground at their own distance: a meadow that thins out, without a visible edge.
    if (extra > .001) size *= 1.0 - smoothstep(extra * 720.0, extra * 1000.0, far);
    if (kind > .5) rel.y *= 1.0 - .4 * uSnow;
  } else {
    // The skyline is the clue, so nothing may grow over it. A tree that would stand against the sky is drawn lower,
    // and left out below about half its height, instead of being cut off along the ridge.
    float height = extra * 20.0, bin = floor((atan(away.x, -away.y) / 6.2831853 + .5) * ${SKYLINE_BINS}.0);
    float sky = min(skyline(bin), min(skyline(bin + ${SKYLINE_BINS - 1}.0), skyline(bin + 1.0)));
    float room = min(1.0, (sky * far + uEye.y - aRoot.y - .2 - far * .002) / height);
    if (height > 3.0) size = smoothstep(10.0, 16.0, far);
    size *= max(room, 0.0) * smoothstep(.45, .68, room);
  }
  if (kind > ${SHADOW - 1}.0) {
    // Ground shadow: a long ellipse away from the sun, or a soft pool under a closed deck.
    float wide = aColor.x * size, tall = extra * 20.0 * size;
    vec2 dir = -normalize(uSunDir.xz + vec2(.0001, 0.0));
    float reach = min(tall * length(uSunDir.xz) / max(.1, uSunDir.y), 14.0);
    vec2 thrown = dir * mix(-wide * .5, max(reach, wide), aUV.y * .5 + .5) + vec2(-dir.y, dir.x) * aUV.x * wide;
    vec2 off = mix(thrown, aUV * wide * 1.25, uDeck);
    rel = vec3(off.x, -dot(aNormal.xz, off) / max(.3, aNormal.y) + .05 + far * .0006, off.y);
  } else {
    rel *= size;
    float phase = dot(aRoot.xz, vec2(.13, .17)) - uTime * 2.1;
    float bend = max(0.0, rel.y) * aSway * (.65 + .35 * sin(phase)) * uGust * .045;
    rel.y -= min(max(0.0, rel.y) * .1, abs(bend) * length(uWind) * .04);
    rel.xz += vec2(uWind.x, -uWind.y) * bend;
  }
  vWorld = aRoot + rel; vNormal = aNormal; vColor = aColor; vRoot = aRoot;
  vUV = aUV; vKind = kind + (kind < .5 ? extra : .5);
  gl_Position = uProj * uView * vec4(vWorld, 1.0);
}`;
export const NATURE_FRAG = `
precision highp float;
varying vec3 vWorld, vNormal, vColor, vRoot;
varying vec2 vUV;
varying float vKind;
uniform vec3 uEye, uSunDir, uFogColor, uFriend, uGround;
uniform sampler2D uFoliage, uSurface, uRelief;
uniform vec2 uHeightRange;
uniform float uFogDensity, uWet, uSnow, uDusk, uHD, uDeck, uMist, uFlash, uMapSize, uReliefNodes;
float grain(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main() {
  float d = length(vWorld - uEye);
  float fog = clamp(1.0 - exp(-pow(d * uFogDensity, 1.35)), 0.0, 1.0);
  // The hills' own baked shadow and open sky also fall on what grows there.
  vec2 light = vec2(1.0);
  if (uHD > .5) {
    vec2 uv = (clamp(vec2(vRoot.x, -vRoot.z) / uMapSize, 0.0, 1.0) * (uReliefNodes - 1.0) + .5) / uReliefNodes;
    light = texture2D(uRelief, uv).rg;
  }
  if (vKind > ${SHADOW}.0) {
    float soft = 1.0 - smoothstep(.25, 1.0, length(vUV));
    gl_FragColor = vec4(.02, .03, .035, soft * mix(.62 * light.x, .34, uDeck) * (1.0 - fog) * (1.0 - .45 * uSnow));
    return;
  }
  vec3 n = normalize(vNormal), albedo = vColor;
  float alpha = 1.0, through = 0.0, shade = 1.0, snowOn = uSnow * smoothstep(.35, .85, n.y);
  if (vKind > 1.0) {
    vec4 leaf = texture2D(uFoliage, vUV);
    // Alpha averages away in distant mips: raise it with distance, or far trees thin out to nothing.
    alpha = clamp((leaf.a * (1.0 + .9 * smoothstep(40.0, 420.0, d)) - .36) * 4.0, 0.0, 1.0);
    if (alpha < .05) discard;
    // Keep the chosen friend's sightline readable when decorative plants are enabled.
    if (uFriend.z > .5) {
      vec2 line = uFriend.xy - uEye.xz;
      float t = dot(vRoot.xz - uEye.xz, line) / max(1.0, dot(line, line)), clear = vKind > 4.0 ? 4.0 : 1.5;
      if (t > 0.0 && t < 1.025 && length(vRoot.xz - uEye.xz - line * clamp(t, 0.0, 1.0)) < clear) discard;
    }
    vec3 color = leaf.rgb / max(leaf.a, .02);                  // the atlas is premultiplied, so edges carry no fringe
    float up = 1.0 - fract(vUV.y * 2.0), low = step(vKind, 4.0);
    albedo = mix(color * vColor, uGround * (.75 + .5 * dot(color, vec3(.34))), low * (1.0 - smoothstep(.04, .42, up)) * .8);
    shade = mix(mix(.55, .72, low), 1.0, smoothstep(0.0, .55, up)); // darker inside and near the ground
    through = .35;
    snowOn = uSnow * smoothstep(.10, .42, dot(color, vec3(.34)) + (up - .5) * .22) * mix(.72, .55, low);
  } else if (vKind > .3 && uHD > .5) {
    vec2 uv = vec2(.5, 0.0) + .00390625 + fract(vWorld.xz / 2.0) * .4921875;
    albedo *= .35 + 1.5 * dot(texture2D(uSurface, uv).rgb, vec3(.34));
  }
  // The same light and tone curve as the HD terrain, so plants sit in the scene instead of on top of it.
  albedo = mix(pow(max(albedo, 0.0), vec3(2.2)), vec3(.60, .66, .74), snowOn) * (1.0 - .2 * uWet);
  albedo = mix(albedo, vec3(dot(albedo, vec3(.299, .587, .114))), .16 * uDeck);
  float facing = dot(n, uSunDir), diff = max(0.0, facing) + through * max(0.0, .45 - facing) * .8;
  float sun = .95 * (1.0 - .35 * uWet) * (1.0 - .82 * uDeck) * mix(.16, 1.0, light.x);
  vec3 sky = mix(mix(vec3(.34, .42, .53), vec3(.44, .38, .46), uDusk), vec3(.50, .53, .56), uDeck) * (.72 + .28 * n.y) * light.y;
  vec3 direct = mix(vec3(1.18, 1.07, .90), vec3(2.75, 1.42, .60), uDusk) * sun * diff;
  vec3 lit = albedo * (sky + vec3(.10, .085, .06) * (1.0 - uDeck) + direct) * shade;
  lit = pow(lit / (vec3(1.0) + lit * .38), vec3(1.0 / 2.2));
  float air = (1.0 - exp(-d / 1900.0)) * (1.0 - .6 * uDeck);
  lit = mix(lit, vec3(dot(lit, vec3(.299, .587, .114))) * mix(vec3(.92, 1.0, 1.14), vec3(1.10, .98, .92), uDusk) + .07, air * .38);
  lit = lit * (1.0 + 1.1 * uFlash) + vec3(.030, .036, .050) * uFlash;
  vec3 col = mix(lit, uFogColor, fog);
  float above = max(0.0, vWorld.y - uHeightRange.x), depth = 8.0 + .45 * (uHeightRange.y - uHeightRange.x);
  float mist = uMist * (exp(-above / depth) * .52 + .06 + .62 * exp(-above / (.32 * depth))) * (1.0 - exp(-d / 260.0));
  gl_FragColor = vec4(mix(col, mix(uFogColor, vec3(.84, .86, .87), .5), clamp(mist, 0.0, .88)), alpha);
}`;

/**
 * What grows on each surface style (terrainTextures.js). Shares per landscape cell unless noted.
 * grass: weights of green grass, dry grass, fern. cover: share of meadow cells with a plant. match: how far leaves
 * take the ground's own colour. wood: how readily trees gather in groves; pine: share of pines in them; line: highest
 * ground (0..1 of the map's relief) that carries trees. leaf: colour of shrubs and broadleaf trees.
 */
const FLORA = {
  meadow: { grass: [.62, .30, .08], cover: 1, tall: 1, match: .55, shrub: .10, wood: .40, pine: .45, tree: [6.5, 11], line: .70, flowers: .16, stones: .05, leaf: [.27, .36, .13] },
  moss: { grass: [.46, .24, .30], cover: 1, tall: .9, match: .55, shrub: .15, wood: .32, pine: .80, tree: [5.5, 9], line: .62, flowers: .08, stones: .08, leaf: [.22, .30, .15] },
  autumn: { grass: [.16, .78, .06], cover: .95, tall: 1.05, match: .60, shrub: .13, wood: .40, pine: .30, tree: [6, 10], line: .70, flowers: .03, stones: .06, leaf: [.62, .36, .10] },
  desert: { grass: [0, 1, 0], cover: .30, tall: .8, match: .35, shrub: .17, wood: 0, pine: 0, tree: [0, 0], line: 0, flowers: 0, stones: .13, leaf: [.40, .39, .24] },
  alpine: { grass: [.18, .80, .02], cover: .55, tall: .65, match: .55, shrub: .09, wood: .30, pine: 1, tree: [4.5, 7.5], line: .36, flowers: .06, stones: .15, leaf: [.27, .32, .18] },
};
// Mean leaf colour of each atlas slot, so a tint can aim at a colour.
const LEAF = [[.435, .435, .179], [.521, .454, .222], [.398, .443, .162], [.363, .388, .161], [.343, .313, .177]];
const PINE = [.17, .24, .12];
const FLOWERS = [[.87, .76, .28], [.69, .59, .81], [.87, .85, .78], [.80, .38, .36]];
const mix3 = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
/** Colour low plants stand on: the style's grass with its share of soil. */
export const groundColor = (surface) => mix3(mix3(surface.low, surface.high, .4), surface.dry, surface.mix[0]);

/** Growable vertex store: ten thousands of vertices per camera step, without spreading arrays. */
class Vertices {
  constructor() { this.data = new Float32Array(1 << 15); this.length = 0; }
  push(px, py, pz, normal, color, root, sway, u, v, kind) {
    if (this.length + NATURE_STRIDE > this.data.length) { const next = new Float32Array(this.data.length * 2); next.set(this.data); this.data = next; }
    const d = this.data; let o = this.length;
    d[o++] = px; d[o++] = py; d[o++] = pz;
    d[o++] = normal[0]; d[o++] = normal[1]; d[o++] = normal[2];
    d[o++] = color[0]; d[o++] = color[1]; d[o++] = color[2];
    d[o++] = root[0]; d[o++] = root[1]; d[o++] = root[2];
    d[o++] = sway; d[o++] = u; d[o++] = v; d[o++] = kind;
    this.length = o;
  }
  done() { return this.data.slice(0, this.length); }
}
const unit = (x, y, z) => { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };
function groundNormal(model, x, y) {
  const s = 2.5, gx = (model.getElevation(x + s, y) - model.getElevation(x - s, y)) / (2 * s);
  const gy = (model.getElevation(x, y + s) - model.getElevation(x, y - s)) / (2 * s);
  return unit(-gx, 1, gy);
}
function triangle(out, a, b, c, color, root, sway, kind) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const n = unit(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  for (const p of [a, b, c]) out.push(p[0], p[1], p[2], n, color, root, sway, 0, 0, kind);
}
/** Crossed cards. Low plants shade like the ground under them; crowns bulge, so one side of a tree is in shade. */
function plant(out, root, up, { width, height, slot, angle, color, sway = 1, cards = 2, fade = 0, flip = false }) {
  const col = slot % 3, row = Math.floor(slot / 3), crown = slot > 2;
  // Inset by two source pixels to protect neighbouring silhouettes at low mips.
  const u0 = (col + (flip ? .996 : .004)) / 3, u1 = (col + (flip ? .004 : .996)) / 3, v0 = (row + .996) / 2, v1 = (row + .004) / 2;
  const kind = slot + 1 + (crown ? Math.min(.99, height / 20) : fade / 1000);
  for (let i = 0; i < cards; i++) {
    const a = angle + i * Math.PI / cards, cx = Math.cos(a), cz = Math.sin(a), dx = cx * width * .5, dz = cz * width * .5;
    const left = crown ? unit(up[0] * .3 - cx, .35, up[2] * .3 - cz) : unit(up[0] - cz * .3, up[1], up[2] + cx * .3);
    const right = crown ? unit(up[0] * .3 + cx, .35, up[2] * .3 + cz) : left;
    const y = root[1], top = y + height, l = [root[0] - dx, root[2] - dz], r = [root[0] + dx, root[2] + dz];
    out.push(l[0], y, l[1], left, color, root, sway, u0, v0, kind); out.push(r[0], y, r[1], right, color, root, sway, u1, v0, kind);
    out.push(r[0], top, r[1], right, color, root, sway, u1, v1, kind); out.push(l[0], y, l[1], left, color, root, sway, u0, v0, kind);
    out.push(r[0], top, r[1], right, color, root, sway, u1, v1, kind); out.push(l[0], top, l[1], left, color, root, sway, u0, v1, kind);
  }
}
function groundShadow(out, root, up, halfWidth, height) {
  const kind = SHADOW + Math.min(.99, height / 20), color = [halfWidth, 0, 0];
  for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) out.push(root[0], root[1], root[2], up, color, root, 0, u, v, kind);
}
function stone(out, root, radius, rng, color) {
  // Irregular, rounded boulders, longer than wide and sunk into the ground.
  const sides = radius > .6 ? 8 : 6, rings = [], turn = rng.range(0, Math.PI), long = rng.range(1, 1.5), flat = rng.range(.7, 1.1), kind = .6;
  const ct = Math.cos(turn), st = Math.sin(turn);
  for (let j = 0; j < 3; j++) {
    const ring = [], r = [1, .97, .60][j] * radius, y = [-.35, .22, .58][j] * radius * flat;
    for (let i = 0; i < sides; i++) {
      const a = i * Math.PI * 2 / sides, rough = rng.range(.84, 1.14), px = Math.cos(a) * r * rough * long, pz = Math.sin(a) * r * rough;
      ring.push([root[0] + px * ct - pz * st, root[1] + y + rng.range(-.07, .07) * radius, root[2] + px * st + pz * ct]);
    }
    rings.push(ring);
  }
  for (let j = 0; j < 2; j++) for (let i = 0; i < sides; i++) {
    const k = (i + 1) % sides;
    triangle(out, rings[j][i], rings[j + 1][i], rings[j + 1][k], color, root, 0, kind);
    triangle(out, rings[j][i], rings[j + 1][k], rings[j][k], color, root, 0, kind);
  }
  const top = [root[0], root[1] + radius * .72 * flat, root[2]];
  for (let i = 0; i < sides; i++) triangle(out, rings[2][i], top, rings[2][(i + 1) % sides], color, root, 0, kind);
}
function flower(out, root, rng, color) {
  const h = rng.range(.22, .5), [x, y, z] = root, kind = .09;
  triangle(out, root, [x + .02, y + h, z], [x - .02, y + h, z], [.24, .33, .12], root, 1, kind);
  for (let p = 0; p < 5; p++) {
    const a = p * Math.PI * 2 / 5, b = (p + 1) * Math.PI * 2 / 5;
    triangle(out, [x, y + h, z], [x + Math.cos(b) * .075, y + h - .02, z + Math.sin(b) * .075], [x + Math.cos(a) * .075, y + h - .02, z + Math.sin(a) * .075], color, root, 1, kind);
  }
}

/** Smooth seeded field, 0..1, with features `size` metres wide: meadows get patches and trees gather in groves. */
function field(seed, size) {
  const s = Math.floor(new Random(seed).next() * 2 ** 31);
  const at = (i, j) => { let n = Math.imul(i, 374761393) + Math.imul(j, 668265263) + s | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; };
  return (x, y) => {
    const gx = x / size, gy = y / size, i = Math.floor(gx), j = Math.floor(gy), u = gx - i, v = gy - j, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
    return (at(i, j) * (1 - a) + at(i + 1, j) * a) * (1 - b) + (at(i, j + 1) * (1 - a) + at(i + 1, j + 1) * a) * b;
  };
}
const tint = (slot, color, strength = 1) => LEAF[slot].map((v, i) => Math.min(2.4, color[i] / v) * strength);
const pickGrass = (weights, r) => r < weights[0] ? 0 : r < weights[0] + weights[1] ? 1 : 2;

/** Bounded landscape plants for a surface style. Roots rest on the exact rendered triangle surface. */
export function buildNatureMeshes(model, { foliageDensity, natureDensity, surface = TERRAIN_TEXTURES[0] } = {}) {
  const foliage = new Vertices(), nature = new Vertices(), shade = { foliage: new Vertices(), nature: new Vertices() }, roots = [];
  const coverage = { foliage: densityProfile(foliageDensity).coverage, nature: densityProfile(natureDensity).coverage };
  buildLandscapeLayer(model, `${model.seed}|nature-v3`, coverage, surface, foliage, nature, shade, roots);
  if (coverage.foliage > 1 || coverage.nature > 1) {
    buildLandscapeLayer(model, `${model.seed}|nature-heavy-v2`, {
      foliage: Math.max(0, coverage.foliage - 1), nature: Math.max(0, coverage.nature - 1),
    }, surface, foliage, nature, shade, roots);
  }
  return { foliage: foliage.done(), nature: nature.done(), shadows: { foliage: shade.foliage.done(), nature: shade.nature.done() }, roots };
}

function buildLandscapeLayer(model, seed, coverage, surface, foliage, nature, shade, roots) {
  const rng = new Random(seed), flora = FLORA[surface.id] || FLORA.meadow;
  // Density streams never consume placement randomness or reshuffle the other category.
  const foliageRng = new Random(`${seed}|foliage-density`), natureRng = new Random(`${seed}|nature-density`);
  // Groves and patches belong to the place, not to the density layer: Heavy fills the same woods.
  const grove = field(`${model.seed}|grove`, 210), edge = field(`${model.seed}|grove-edge`, 60), patch = field(`${model.seed}|patch`, 95);
  const axis = Math.min(56, Math.max(4, Math.floor(model.size / 18))), step = model.size / axis, relief = Math.max(1, model.max - model.min);
  const place = (x, y) => [x, surfaceElevation(model, x, y), -y];
  const near = (v) => Math.min(model.size - .01, Math.max(.01, v));
  for (let j = 0; j < axis; j++) for (let i = 0; i < axis; i++) {
    const marks = [foliage.length, nature.length, shade.foliage.length, shade.nature.length];
    const keepFoliage = foliageRng.next() < coverage.foliage, keepNature = natureRng.next() < coverage.nature;
    const x = (i + rng.range(.18, .82)) * step, y = (j + rng.range(.18, .82)) * step;
    const root = place(x, y), slope = model.getSlope(x, y), up = groundNormal(model, x, y), high = (root[1] - model.min) / relief;
    if (keepFoliage || keepNature) roots.push({ x, y, z: root[1] });
    // Woods keep to the lower, gentler ground: ridges and summits, the clues, stay bare.
    const wood = slope < 30 && high < flora.line ? grove(x, y) * .7 + edge(x, y) * .3 - (1 - flora.wood) + .1 - .25 * Math.max(0, high - flora.line * .6) : -1;
    if (flora.wood && (wood > 0 || (slope < 26 && high < flora.line && rng.chance(.012)))) {
      const count = wood > .12 ? 3 : wood > .05 ? 2 : 1;
      for (let k = 0; k < count; k++) {
        const tx = near(x + rng.range(-.5, .5) * step * (k ? 1 : .2)), ty = near(y + rng.range(-.5, .5) * step * (k ? 1 : .2)), r = place(tx, ty);
        const pine = rng.chance(flora.pine), slot = pine ? 4 : 3, h = rng.range(...flora.tree) * (pine ? 1 : .72) * (wood > 0 ? 1 : .85);
        const width = h * (pine ? rng.range(.62, .82) : rng.range(.85, 1.1)), color = tint(slot, pine ? PINE : flora.leaf, rng.range(.78, 1.16));
        plant(foliage, r, up, { width, height: h, slot, angle: rng.range(0, Math.PI), color, sway: .035, cards: 3, flip: rng.chance(.5) });
        groundShadow(shade.foliage, r, up, width * .42, h);
      }
    }
    if (slope < 34) {
      const bushes = rng.chance(flora.shrub * (.4 + 1.2 * patch(x, y))) ? rng.int(1, 3) : 0;
      for (let k = 0; k < bushes; k++) {
        const r = place(near(x + rng.range(-2.6, 2.6)), near(y + rng.range(-2.6, 2.6))), h = rng.range(.6, 1.6) * flora.tall;
        plant(foliage, r, up, { width: h * rng.range(1.1, 1.6), height: h, slot: 3, angle: rng.range(0, Math.PI), color: tint(3, flora.leaf, rng.range(.8, 1.15)), sway: .22, cards: 3, flip: rng.chance(.5) });
        groundShadow(shade.foliage, r, up, h * .6, h);
      }
      const bed = flora.flowers && rng.chance(flora.flowers * 2 * patch(x, y)) ? rng.int(4, 9) : 0, color = rng.pick(FLOWERS);
      for (let k = 0; k < bed; k++) flower(nature, place(near(x + rng.range(-3, 3)), near(y + rng.range(-3, 3))), rng, color);
      if (flora.grass[2] && rng.chance(flora.grass[2] * 1.4)) {
        const h = rng.range(.45, .85);
        plant(nature, root, up, { width: h * 1.5, height: h, slot: 2, angle: rng.range(0, Math.PI), color: tint(2, mix3(LEAF[2], groundColor(surface), .35)), sway: .65, cards: 3, fade: 140 });
      }
    }
    if (rng.chance(flora.stones)) {
      const count = rng.int(1, 3);
      for (let k = 0; k < count; k++) {
        const r = place(near(x + rng.range(-2.2, 2.2) * k), near(y + rng.range(-2.2, 2.2) * k)), radius = rng.range(.35, 1.2) * (k ? .55 : 1);
        stone(nature, r, radius, rng, surface.rock.map((v) => v * rng.range(.98, 1.06)));
        groundShadow(shade.nature, r, up, radius * 1.15, radius * .7);
      }
    }
    // Generate each original cell before filtering so Moderate stays byte-for-byte identical.
    if (!keepFoliage) { foliage.length = marks[0]; shade.foliage.length = marks[2]; }
    if (!keepNature) { nature.length = marks[1]; shade.nature.length = marks[3]; }
  }
}

/** Nearby meadow streamed by world cells, independent of playback/seek order. */
export function buildGroundCover(model, camera, radius = 100, density = 'moderate', surface = TERRAIN_TEXTURES[0]) {
  const vertices = new Vertices(), roots = [], profile = densityProfile(density);
  // Quantising the centre avoids regenerating buffers for every small camera movement.
  const cx = Math.floor(camera.x / 16) * 16 + 8, cy = Math.floor(camera.y / 16) * 16 + 8;
  const layers = [['meadow', Math.min(1, profile.coverage)]];
  if (profile.coverage > 1) layers.push(['meadow-heavy', profile.coverage - 1]);
  for (const [layer, coverage] of layers) {
    buildMeadowLayer(model, cx, cy, radius, surface, `${layer}-v2`, 2.6, [22, radius - 12], coverage, vertices, roots);
    buildMeadowLayer(model, cx, cy, Math.min(radius, 46), surface, `${layer}-near-v2`, 1.25, [7, 34], coverage, vertices, roots);
  }
  return { vertices: vertices.done(), roots, key: groundCoverKey(camera, density, surface) };
}
export const groundCoverKey = (camera, density, surface = TERRAIN_TEXTURES[0]) =>
  `${Math.floor(camera.x / 16)}:${Math.floor(camera.y / 16)}:${densityProfile(density).id}:${surface.id}`;

/** Each plant has its own fade distance (reach): many are seen close by, few far away, and none pops in. */
function buildMeadowLayer(model, cx, cy, radius, surface, layer, step, reach, coverage, vertices, roots) {
  const flora = FLORA[surface.id] || FLORA.meadow, patch = field(`${model.seed}|meadow-patch`, 17), dry = field(`${model.seed}|meadow-dry`, 41);
  const ground = [mix3(surface.low, surface.dry, surface.mix[0] * .6), mix3(surface.high, surface.dry, surface.mix[0] * .6)];
  for (let j = Math.floor((cy - radius) / step); j <= Math.ceil((cy + radius) / step); j++) {
    for (let i = Math.floor((cx - radius) / step); i <= Math.ceil((cx + radius) / step); i++) {
      const far = Math.hypot((i + .5) * step - cx, (j + .5) * step - cy);
      if (far > radius + step) continue;
      const seed = `${model.seed}|${layer}|${i}|${j}`;
      if (coverage < 1 && new Random(`${seed}|density`).next() >= coverage) continue;
      const rng = new Random(seed), x = (i + rng.range(.05, .95)) * step, y = (j + rng.range(.05, .95)) * step;
      const fade = reach[0] + (reach[1] - reach[0]) * rng.next() ** 1.7, distance = Math.hypot(x - cx, y - cy);
      // 12 m covers the camera's distance from the quantised centre, so a plant is loaded before it can be seen.
      if (distance > Math.min(radius, fade + 12) || !model.inside(x, y)) continue;
      const lush = patch(x, y);
      if (rng.next() > flora.cover * (.35 + 1.1 * lush) || model.getSlope(x, y) > 36) continue;
      const root = [x, surfaceElevation(model, x, y), -y];
      roots.push({ x, y, z: root[1] });
      const slot = pickGrass(flora.grass, Math.min(.999, Math.max(0, rng.next() * .75 + (dry(x, y) - .5) * .8 + .12)));
      const h = (slot === 2 ? rng.range(.35, .7) : rng.range(.24, .52) + .24 * lush) * flora.tall;
      const color = tint(slot, mix3(LEAF[slot], ground[0].map((v, k) => v + (ground[1][k] - v) * lush), flora.match), rng.range(.82, 1.14));
      plant(vertices, root, groundNormal(model, x, y), { width: h * rng.range(1.5, 2.3), height: h, slot, angle: rng.range(0, Math.PI), color, sway: slot === 2 ? .65 : 1, fade, flip: rng.chance(.5) });
    }
  }
}

/** Tangent of the terrain's horizon in every direction from the eye, for plants that must stay below it. */
export function terrainSkyline(model, eye) {
  const out = new Float32Array(SKYLINE_BINS), step = Math.max(6, model.cell);
  for (let k = 0; k < SKYLINE_BINS; k++) {
    const a = ((k + .5) / SKYLINE_BINS - .5) * Math.PI * 2, dx = Math.sin(a), dy = Math.cos(a);
    let best = -1;
    for (let d = 12; d < 6500; d += model.inside(eye.x + dx * d, eye.y + dy * d) ? Math.max(step, d * .012) : d * .12) {
      const t = (model.getElevation(eye.x + dx * d, eye.y + dy * d) - eye.z) / d;
      if (t > best) best = t;
    }
    out[k] = best;
  }
  return out;
}
