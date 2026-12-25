import test from 'node:test';
import assert from 'node:assert/strict';
import { CONDITIONS, DENSITIES, normaliseEnvironment, environmentFromWeather, weatherParams, windGust, lightning, strikeTimes } from '../src/render/environment.js';
import { buildNatureMeshes, buildGroundCover, groundColor, terrainSkyline, NATURE_STRIDE, SKYLINE_BINS } from '../src/render/natureMesh.js';
import { TerrainModel } from '../src/engine/terrainModel.js';
import { surfaceElevation } from '../src/engine/terrainSurface.js';
import { bakeRelief, reliefPixels, slopePixels } from '../src/render/reliefLight.js';
import { TERRAIN_TEXTURES, terrainTexture, normaliseTextureMode } from '../src/render/terrainTextures.js';

test('environment preferences recover safely from stale or malformed storage', () => {
  for (const input of [null, false, '', { condition: 'lava', wind: 'hurricane', hd: 'true' }]) {
    assert.deepEqual(normaliseEnvironment(input), { condition: 'clear', wind: 'calm', texture: 'auto',
      foliageDensity: 'moderate', natureDensity: 'moderate', hd: false, foliage: false, nature: false });
  }
  assert.equal(environmentFromWeather(['rain', 'wind']).condition, 'rain');
  assert.equal(environmentFromWeather(['rain', 'wind']).wind, 'strong');
  assert.equal(weatherParams(['rain'], 90).rain, true);
  assert.equal(weatherParams(['rain', 'fog'], 90).fog, 1);
});

test('density preferences recover stale values and remain independent of the on/off switches', () => {
  for (const { id } of DENSITIES) {
    const env = normaliseEnvironment({ foliageDensity: id, natureDensity: 'light' });
    assert.equal(env.foliageDensity, id); assert.equal(env.natureDensity, 'light');
    assert.equal(env.foliage, false); assert.equal(env.nature, false);
    assert.deepEqual(env, normaliseEnvironment(JSON.parse(JSON.stringify(env))));
  }
  for (const value of [null, '', 'old', true, 2]) {
    const env = normaliseEnvironment({ foliage: true, nature: true, foliageDensity: value, natureDensity: value });
    assert.equal(env.foliageDensity, 'moderate'); assert.equal(env.natureDensity, 'moderate');
  }
  assert.deepEqual(weatherParams({ natureDensity: 'heavy', foliageDensity: 'light' }), weatherParams({}));
});

test('automatic textures cover every style and replay the same raw seed deterministically', () => {
  const styles = new Set();
  for (let i = 0; i < 64; i++) {
    const seed = `texture-${i}`, texture = terrainTexture(seed);
    assert.deepEqual(texture, terrainTexture(seed, 'auto'));
    assert.deepEqual(texture, terrainTexture(seed, 'obsolete-mode'));
    assert.ok(TERRAIN_TEXTURES.some(p => p.id === texture.id));
    assert.ok(texture.scale > .5 && texture.scale < 1.6);
    assert.ok(texture.offset.every(Number.isFinite));
    for (const key of ['low', 'high', 'dry', 'rock']) assert.ok(texture[key].every(c => c > 0 && c < 1));
    styles.add(texture.id);
  }
  assert.equal(styles.size, TERRAIN_TEXTURES.length);
  assert.notDeepEqual(terrainTexture('texture-0').offset, terrainTexture('texture-1').offset);
});

test('manual texture choices persist safely and keep seed-specific world patterns', () => {
  const paletteKeys = new Set();
  for (const profile of TERRAIN_TEXTURES) {
    assert.equal(normaliseTextureMode(profile.id), profile.id);
    assert.equal(normaliseEnvironment({ texture: profile.id }).texture, profile.id);
    const a = terrainTexture('stable-seed', profile.id), b = terrainTexture('next-seed', profile.id);
    assert.equal(a.id, profile.id); assert.equal(b.id, profile.id);
    assert.notDeepEqual(a.offset, b.offset);
    assert.deepEqual(a, terrainTexture('stable-seed', profile.id));
    assert.deepEqual(a.offset, terrainTexture('stable-seed').offset);
    paletteKeys.add(JSON.stringify([a.low, a.rock, a.mix]));
  }
  assert.equal(paletteKeys.size, TERRAIN_TEXTURES.length);
  for (const value of [null, undefined, '', 'old', 5]) assert.equal(normaliseTextureMode(value), 'auto');
});

test('weather presets distinguish precipitation, ground treatment, mist and golden-hour light', () => {
  for (const { id } of CONDITIONS) {
    const w = weatherParams({ condition: id }, 23);
    for (const key of ['cloud', 'wet', 'fog', 'precipitation', 'snow', 'dusk']) assert.ok(w[key] >= 0 && w[key] <= 1);
    assert.ok(w.wind.every(Number.isFinite));
    assert.deepEqual(w, weatherParams({ condition: id }, 23));
  }
  assert.ok(weatherParams({ condition: 'drizzle' }).precipitation < weatherParams({ condition: 'rain' }).precipitation);
  assert.ok(weatherParams({ condition: 'rain' }).precipitation < weatherParams({ condition: 'storm' }).precipitation);
  assert.equal(weatherParams({ condition: 'snow' }).rain, false);
  assert.equal(weatherParams({ condition: 'snow' }).snow, 1);
  assert.equal(weatherParams({ condition: 'sunset' }).dusk, 1);
  assert.ok(weatherParams({ condition: 'fog' }).fog > .8);
  assert.equal(weatherParams({ condition: 'clouds' }).wind[0], 0);
  assert.ok(Math.hypot(...weatherParams({ condition: 'clouds' }).cloudWind) > 0);
});

test('breezes have camera-relative direction and smooth deterministic, bounded gusts', () => {
  const light = weatherParams({ wind: 'breeze' }, 0), strong = weatherParams({ wind: 'strong' }, 0);
  assert.ok(Math.hypot(...strong.wind) > Math.hypot(...light.wind) * 3);
  assert.ok(Math.abs(Math.hypot(...light.wind) - 2.8) < 1e-10);
  const turned = weatherParams({ wind: 'breeze' }, 90);
  assert.ok(Math.abs(turned.wind[0] - light.wind[1]) < 1e-10);
  assert.ok(Math.abs(turned.wind[1] + light.wind[0]) < 1e-10);
  for (let t = 0; t < 30; t += .03) {
    const g = windGust(t, true);
    assert.ok(g >= .68 && g <= 1.32);
    assert.ok(Math.abs(g - windGust(t + .001, true)) < .001);
    assert.equal(g, windGust(t, true));
  }
  assert.ok(Number.isFinite(windGust(NaN)));
});

test('nature is seeded, bounded, and anchored on rendered ground without changing the terrain', () => {
  const n = 17, size = 1024;
  const heights = Float32Array.from({ length: n * n }, (_, k) => 30 + Math.sin(k % n * .5) * 8 + Math.cos(Math.floor(k / n) * .4) * 6);
  const before = heights.slice(), model = new TerrainModel({ size, n, heights, seed: 'nature-check' });
  const a = buildNatureMeshes(model), b = buildNatureMeshes(model);
  assert.deepEqual(a.foliage, b.foliage); assert.deepEqual(a.nature, b.nature);
  assert.deepEqual(heights, before);
  assert.ok(a.roots.length <= 56 * 56);
  assert.ok(a.foliage.length / NATURE_STRIDE > 10000 && a.foliage.length / NATURE_STRIDE < 150000);
  assert.ok(a.nature.length > 0 && a.nature.length / NATURE_STRIDE < 100000);
  for (const root of a.roots) {
    assert.ok(model.inside(root.x, root.y));
    assert.equal(root.z, surfaceElevation(model, root.x, root.y));
  }
  for (const mesh of [a.foliage, a.nature]) {
    assert.equal(mesh.length % (NATURE_STRIDE * 3), 0);
    for (let i = 0; i < mesh.length; i += NATURE_STRIDE) {
      const [x, z, south] = mesh.subarray(i + 9, i + 12);
      assert.ok(Math.abs(z - surfaceElevation(model, x, -south)) < .001);
      for (const value of mesh.subarray(i, i + NATURE_STRIDE)) assert.ok(Number.isFinite(value));
    }
  }
});

test('nearby meadow cells remain identical after movement, scrubbing and returning', () => {
  const n = 17, size = 1024, heights = new Float32Array(n * n).fill(30);
  const model = new TerrainModel({ size, n, heights, seed: 'meadow-check' });
  const a = buildGroundCover(model, { x: 512, y: 512 });
  assert.ok(a.roots.length > 1000 && a.vertices.length / NATURE_STRIDE < 50000);
  assert.deepEqual(a.vertices, buildGroundCover(model, { x: 520, y: 520 }).vertices);
  const moved = buildGroundCover(model, { x: 540, y: 512 });
  const shared = new Map();
  for (let i = 0; i < a.vertices.length; i += NATURE_STRIDE * 3) {
    const key = [...a.vertices.subarray(i + 9, i + 12)].join(',');
    const triangles = shared.get(key) || []; triangles.push([...a.vertices.subarray(i, i + NATURE_STRIDE * 3)]); shared.set(key, triangles);
  }
  let matched = 0;
  for (let i = 0; i < moved.vertices.length; i += NATURE_STRIDE * 3) {
    const key = [...moved.vertices.subarray(i + 9, i + 12)].join(',');
    if (shared.has(key)) {
      assert.ok(shared.get(key).some(t => t.every((v, k) => v === moved.vertices[i + k]))); matched++;
    }
  }
  assert.ok(matched > 5000);
  assert.deepEqual(a.vertices, buildGroundCover(model, { x: 512, y: 512 }).vertices);
  const edge = buildGroundCover(model, { x: 2, y: 2 });
  assert.ok(edge.roots.every(r => model.inside(r.x, r.y) && r.z === surfaceElevation(model, r.x, r.y)));
});

function triangleSet(vertices) {
  const result = new Set(), stride = NATURE_STRIDE * 3;
  for (let i = 0; i < vertices.length; i += stride) result.add([...vertices.subarray(i, i + stride)].join(','));
  return result;
}

test('landscape densities keep seeded placements, grow monotonically and do not reshuffle the other category', () => {
  const n = 17, size = 324;
  const heights = Float32Array.from({ length: n * n }, (_, k) => 30 + Math.sin(k % n * .5) * 2);
  const before = heights.slice(), model = new TerrainModel({ size, n, heights, seed: 'density-landscape' });
  const moderate = buildNatureMeshes(model);
  assert.deepEqual(moderate, buildNatureMeshes(model, { foliageDensity: 'moderate', natureDensity: 'moderate' }));
  const modes = DENSITIES.map(({ id }) => buildNatureMeshes(model, { foliageDensity: id, natureDensity: id }));
  for (const category of ['foliage', 'nature']) {
    const [light, normal, heavy] = modes.map(m => m[category]);
    assert.ok(light.length > 0 && light.length < normal.length && normal.length < heavy.length);
    const originalTriangles = triangleSet(normal);
    for (const triangle of triangleSet(light)) assert.ok(originalTriangles.has(triangle));
    assert.deepEqual(heavy.subarray(0, normal.length), normal);
    for (const { id } of DENSITIES) {
      const changed = buildNatureMeshes(model, { [`${category}Density`]: id });
      assert.deepEqual(changed[category], modes[DENSITIES.findIndex(d => d.id === id)][category]);
      const other = category === 'foliage' ? 'nature' : 'foliage';
      assert.deepEqual(changed[other], moderate[other]);
    }
  }
  for (let k = 0; k < DENSITIES.length; k++) {
    const id = DENSITIES[k].id, mesh = modes[k];
    assert.deepEqual(mesh, buildNatureMeshes(model, { foliageDensity: id, natureDensity: id }));
    assert.ok(mesh.roots.length <= 2 * 56 * 56);
    for (const root of mesh.roots) assert.equal(root.z, surfaceElevation(model, root.x, root.y));
    for (const vertices of [mesh.foliage, mesh.nature]) for (let i = 0; i < vertices.length; i += NATURE_STRIDE) {
      const [x, z, south] = vertices.subarray(i + 9, i + 12);
      assert.ok(Math.abs(z - surfaceElevation(model, x, -south)) < .001);
    }
  }
  assert.deepEqual(heights, before);
});

test('ground-cover densities preserve original plants, invalidate the cache and replay after moving', () => {
  const n = 9, size = 256, model = new TerrainModel({ size, n, heights: new Float32Array(n * n), seed: 'density-meadow' });
  const camera = { x: 128, y: 128 }, radius = 35;
  const cover = DENSITIES.map(({ id }) => buildGroundCover(model, camera, radius, id));
  assert.deepEqual(cover[1], buildGroundCover(model, camera, radius));
  assert.equal(new Set(cover.map(c => c.key)).size, 3);
  assert.ok(cover[0].vertices.length < cover[1].vertices.length && cover[1].vertices.length < cover[2].vertices.length);
  const original = triangleSet(cover[1].vertices);
  for (const triangle of triangleSet(cover[0].vertices)) assert.ok(original.has(triangle));
  assert.deepEqual(cover[2].vertices.subarray(0, cover[1].vertices.length), cover[1].vertices);
  for (let k = 0; k < DENSITIES.length; k++) {
    const id = DENSITIES[k].id, a = cover[k];
    const shared = triangleSet(a.vertices);
    const moved = buildGroundCover(model, { x: 144, y: 128 }, radius, id);
    let matched = 0;
    for (const triangle of triangleSet(moved.vertices)) if (shared.has(triangle)) matched++;
    assert.ok(matched > 100, `${id} must retain shared world-cell plants`);
    assert.deepEqual(a, buildGroundCover(model, camera, radius, id));
    assert.deepEqual(a, buildGroundCover(model, { x: 136, y: 136 }, radius, id));
    const edge = buildGroundCover(model, { x: 2, y: 2 }, radius, id);
    assert.ok(edge.roots.every(r => model.inside(r.x, r.y) && r.z === surfaceElevation(model, r.x, r.y)));
  }
});

test('relief light reads the real terrain: neutral on flat ground, shadows behind a ridge, heights untouched', () => {
  const n = 65, size = 1024, cell = size / (n - 1), low = Math.sin(10 * Math.PI / 180), flatPart = Math.cos(10 * Math.PI / 180);
  const eastSun = [flatPart, low, 0], westSun = [-flatPart, low, 0];
  const flat = reliefPixels(bakeRelief(new TerrainModel({ size, n, heights: new Float32Array(n * n).fill(20), seed: 'flat' })), eastSun);
  for (let k = 0; k < n * n; k++) assert.deepEqual([...flat.subarray(k * 4, k * 4 + 4)], [255, 255, 128, 0]);

  // A north-south ridge, 80 m high, in the middle of the map.
  const heights = Float32Array.from({ length: n * n }, (_, k) => 20 + 80 * Math.exp(-(((k % n) * cell - 512) ** 2) / 3200));
  const before = heights.slice(), relief = bakeRelief(new TerrainModel({ size, n, heights, seed: 'ridge' }));
  assert.deepEqual(heights, before);
  const at = (pixels, x, channel) => pixels[(32 * n + Math.round(x / cell)) * 4 + channel];
  const east = reliefPixels(relief, eastSun), copy = east.slice();
  assert.equal(at(east, 400, 0), 0); assert.equal(at(east, 624, 0), 255);
  assert.ok(at(east, 512, 2) > 200, 'crest'); assert.ok(at(east, 400, 1) < at(east, 512, 1), 'the crest sees more sky');
  const west = reliefPixels(relief, westSun, east);
  assert.equal(west, east, 'a moved sun reuses the pixels');
  assert.equal(at(west, 400, 0), 255); assert.equal(at(west, 624, 0), 0);
  for (let k = 0; k < copy.length; k++) if (k % 4) assert.equal(west[k], copy[k]);
  const slope = slopePixels(relief);
  assert.ok(at(slope, 480, 0) > 128 && at(slope, 544, 0) < 128, 'slope rises to the crest from both sides');
});

test('haze distance and clue visibility follow the weather and match the terrain fog curve', async () => {
  const { hazeDistance, visibilityFactor } = await import('../src/render/environment.js');
  const clear = weatherParams({ condition: 'clear' }), fog = weatherParams({ condition: 'fog' }), storm = weatherParams({ condition: 'storm' });
  assert.equal(hazeDistance(clear), 5200);
  assert.ok(hazeDistance(fog) < hazeDistance(weatherParams({ condition: 'overcast' })));
  assert.ok(hazeDistance(storm) >= 1400);
  for (const w of [clear, fog, storm]) {
    assert.equal(visibilityFactor(w, 0), 0);
    assert.ok(visibilityFactor(w, 500) < visibilityFactor(w, 2000));
    assert.ok(Math.abs(visibilityFactor(w, hazeDistance(w)) - (1 - Math.exp(-1))) < 1e-9);
  }
  // A 1.2 km skyline clue stays clearly visible on a clear day and fades more in fog (most fog is valley mist).
  assert.ok(visibilityFactor(clear, 1200) < .15);
  assert.ok(visibilityFactor(fog, 1200) > visibilityFactor(clear, 1200) * 1.5);
});

test('closed-deck conditions set a stratus deck; broken-cloud ones do not', () => {
  for (const id of ['overcast', 'drizzle', 'rain', 'storm', 'snow']) assert.ok(weatherParams({ condition: id }).deck > .5, id);
  for (const id of ['clear', 'clouds', 'sunset']) assert.equal(weatherParams({ condition: id }).deck, 0, id);
  assert.equal(weatherParams({ condition: 'fog' }).mist, 1);
  assert.ok(weatherParams({ condition: 'storm' }).deckTone < weatherParams({ condition: 'overcast' }).deckTone);
});

test('lightning is deterministic, brief, matches its thunder and stays out of the still frames', () => {
  const strikes = strikeTimes(30);
  assert.deepEqual(strikes, strikeTimes(30)); assert.ok(strikes.length >= 3);
  assert.ok(strikes.every((t, i) => !i || t - strikes[i - 1] > 3), 'far below three flashes a second');
  for (let t = 0; t < 30; t += .01) {
    const s = lightning(t), since = Math.min(...strikes.filter((x) => x <= t + 1e-9).map((x) => t - x), Infinity);
    assert.deepEqual(s, lightning(t));
    assert.ok(s.flash >= 0 && s.flash <= 1 && s.bolt >= 0 && s.bolt <= 1 && Math.abs(s.azimuth) < .45);
    if (since > 1.001) assert.equal(s.flash + s.bolt, 0, `dark at ${t.toFixed(2)} s`);
  }
  for (const t of strikes) assert.ok(lightning(t + .04).flash > .4 && lightning(t + .04).bolt > .4);
  // Stills: the opening frame, the 4 s frame, the 14 s frame; reduced motion holds the clock at 0.
  for (const t of [0, .5, 1, 4, 14, NaN]) assert.equal(lightning(t).flash, 0);
});

test('every closed deck has its own character: smooth in drizzle and fog, torn in a storm', () => {
  const form = (condition) => weatherParams({ condition }).deckForm;
  for (const { id } of CONDITIONS) assert.ok(form(id) >= 0 && form(id) <= 1, id);
  assert.ok(form('fog') < form('drizzle') && form('drizzle') < form('rain') && form('rain') < form('storm'));
});

test('plants belong to the ground: woods keep off high ground and deserts, density only adds', () => {
  const n = 33, size = 1024, heights = Float32Array.from({ length: n * n }, (_, k) => 30 + (k % n) * 3);
  const model = new TerrainModel({ size, n, heights, seed: 'flora-check' });
  const trees = (mesh) => {
    const found = [];
    for (let i = 0; i < mesh.length; i += NATURE_STRIDE) if (mesh[i + 15] >= 4 && mesh[i + 15] % 1 > .15) found.push(mesh[i + 10]);
    return found;
  };
  for (const surface of TERRAIN_TEXTURES) {
    const [light, moderate, heavy] = DENSITIES.map(({ id }) => buildNatureMeshes(model, { foliageDensity: id, natureDensity: id, surface }));
    assert.ok(light.foliage.length < moderate.foliage.length && moderate.foliage.length < heavy.foliage.length, surface.id);
    assert.ok(heavy.foliage.length / NATURE_STRIDE < 150000 && heavy.nature.length / NATURE_STRIDE < 300000, surface.id);
    assert.ok(groundColor(surface).every((v) => v > 0 && v < 1));
    const heights = trees(moderate.foliage);
    if (surface.id === 'desert') assert.equal(heights.length, 0);
    else { assert.ok(heights.length > 0, surface.id); assert.ok(Math.max(...heights) < model.min + (model.max - model.min) * .75, surface.id); }
    // Every shadow belongs to a plant or stone that is drawn with it.
    for (const key of ['foliage', 'nature']) assert.equal(moderate.shadows[key].length % (NATURE_STRIDE * 6), 0);
  }
});

test('the horizon table that keeps plants below the skyline follows the terrain', () => {
  const n = 65, size = 1024, heights = new Float32Array(n * n).fill(10);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (i > 48) heights[j * n + i] = 110; // a wall in the east
  const model = new TerrainModel({ size, n, heights, seed: 'skyline-check' }), eye = { x: 512, y: 512, z: 12 };
  const sky = terrainSkyline(model, eye), at = (deg) => sky[Math.floor(((deg > 180 ? deg - 360 : deg) / 360 + .5) * SKYLINE_BINS) % SKYLINE_BINS];
  assert.equal(sky.length, SKYLINE_BINS); assert.ok(sky.every(Number.isFinite));
  assert.ok(at(90) > .3 && at(90) < .5, `east ${at(90)}`);
  assert.ok(at(270) < .1, `west ${at(270)}`);
  assert.deepEqual(sky, terrainSkyline(model, eye));
});
