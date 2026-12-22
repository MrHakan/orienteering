// gen=3: the gen=2 search with viewer-fitted rules (near hills, spread answers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generate } from '../src/engine/quiz.js';
import { cellBorderMargin } from '../src/engine/friendQuiz.js';
import { GEN3_FAR, GEN3_NEAR, GEN3_OUTER_SHARE, nearHillScore, preferredRing, ringOf } from '../src/engine/gen2.js';
import { ExportComposer, FORMATS, HOOK_SECONDS, hookText } from '../src/export/composer.js';

test('ring preference: fixed per seed, close to the wanted share, and ringOf names the border cells', () => {
  const seeds = Array.from({ length: 2000 }, (_, i) => `ring-${i}`), outer = seeds.filter((s) => preferredRing(s) === 'outer').length / seeds.length;
  assert.ok(Math.abs(outer - GEN3_OUTER_SHARE) < 0.04, String(outer));
  assert.equal(preferredRing('a'), preferredRing('a'));
  assert.deepEqual([ringOf(0, 4, 8), ringOf(4, 7, 8), ringOf(1, 6, 8), ringOf(3, 3, 8)], ['outer', 'outer', 'inner', 'inner']);
});

test('nearHillScore: full at GEN3_NEAR, nothing from GEN3_FAR on, the nearest hill counts', () => {
  assert.equal(nearHillScore([{ dist: GEN3_NEAR }, { dist: 1800 }]), 1);
  assert.equal(nearHillScore([{ dist: GEN3_FAR }]), 0);
  assert.equal(nearHillScore([]), 0);
});

test('gen=3 grid: deterministic, centred, reports its ring and nearest decisive hill', async () => {
  const opts = { seed: 'g3-1', difficulty: 'master', mode: 'grid', gridSize: 8, world: 'alpine', gen: 3 }, q = await generate(opts), again = await generate(opts);
  assert.deepEqual([q.camera, q.correctLabel, q.gen2], [again.camera, again.correctLabel, again.gen2]);
  assert.deepEqual([q.gen, q.gen2.version, q.mapRotation, q.gen2.ring], [3, 3, 0, preferredRing('g3-1')]);
  assert.ok(q.gen2.nearestPeak < GEN3_FAR);
  const whole = { x: q.terrain.size / 2, y: q.terrain.size / 2, size: q.terrain.size };
  assert.ok(Math.abs(cellBorderMargin(q.camera.x, q.camera.y, whole, 8) - 0.5) < 1e-6);
  assert.match(q.explanation.short, /^Find the .*Not [A-H][1-8]: /, 'the look-alike sentence is written for gen=3 too');
});

test('gen=3 resection and friend: no rules of their own, so they are exactly the gen=2 question', async () => {
  for (const mode of [{ mode: 'resection', resectionAnswer: 'grid' }, { mode: 'friend', friendAnswer: 'grid' }]) {
    const opts = { seed: 'g3-6', difficulty: 'master', gridSize: 8, world: 'alpine', ...mode };
    const three = await generate({ ...opts, gen: 3 }), two = await generate({ ...opts, gen: 2 });
    assert.deepEqual([three.gen, three.correctLabel, three.camera], [2, two.correctLabel, two.camera], mode.mode);
  }
});

test('opening line: grid answers only, on the clip for its first seconds, never on a still or a review frame', () => {
  assert.equal(hookText({ mode: 'grid', grid: { size: 8 } }), '64 CELLS. 1 ANSWER.');
  assert.equal(hookText({ mode: 'friend', grid: { size: 8 } }), '1 FRIEND. 64 CELLS.');
  assert.equal(hookText({ mode: 'position' }), ''); assert.equal(hookText({ mode: 'trail', grid: { size: 8 } }), '');
  const texts = [], c = Object.create(ExportComposer.prototype);
  c.quiz = { mode: 'grid', grid: { size: 8 }, camera: { heading: 0, fov: 60, pitch: 0 }, heading: { mode: 'exact', text: 'FACING 000°' }, options: [], correctLabel: 'A1' };
  c.canvas = { ...FORMATS.reels };
  c.ctx = new Proxy({ fillText: (t) => texts.push(t), measureText: () => ({ width: 20 }), createLinearGradient: () => ({ addColorStop() {} }) }, { get: (o, k) => o[k] ?? (() => {}), set: (o, k, v) => { o[k] = v; return true; } });
  c.layout = c.computeLayout(FORMATS.reels); c.options = { duration: 15, caption: true, tape: false, handle: '' }; c.weather = {};
  c.renderer = { render() {} }; c.glCanvas = {}; c.mapCanvas = {}; c.mapRevealCanvas = {};
  const shown = (t, animated, o) => { texts.length = 0; c.animated = animated; c.drawFrame(t, o); return texts.includes('64 CELLS. 1 ANSWER.'); };
  assert.deepEqual([shown(0, true), shown(1.9, true), shown(HOOK_SECONDS, true), shown(0, false), shown(0, true, { reveal: true })], [true, true, false, false, false]);
  assert.ok(texts.includes('WHERE ARE YOU?'));
});

test('reels layout: bigger map, nothing overlaps, the map ends above the apps\' caption area as before', () => {
  const L = ExportComposer.prototype.computeLayout.call(null, FORMATS.reels);
  assert.ok(L.map.s >= 860); assert.ok(L.map.x >= 40 && L.map.x + L.map.s <= 1040);
  assert.ok(L.facing.y < L.scene.y && L.scene.y + L.scene.h + 14 < L.remark.y - L.remark.size * 0.75, 'countdown bar and task line do not touch');
  assert.ok(L.map.y + L.map.s <= 1780); assert.ok(L.map.y + L.map.s < L.handle.y - L.handle.size);
});
