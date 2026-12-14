import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeMonotoneSpline,
  parseActorPath,
  createActorEvaluator,
  validateHandoffProject,
  buildShotTimeline,
  locateHandoffShot,
  applyTailFitProfile,
  buildHandoffManifest,
} from './handoff.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const loadFixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'handoff', name), 'utf8'));

test('makeMonotoneSpline preserves flat holds and avoids overshoot', () => {
  const xs = [0, 3, 6, 10];
  const ys = [1.0, 1.0, 3.0, 3.0];
  const sp = makeMonotoneSpline(xs, ys);
  for (const x of [0, 0.5, 1.5, 2.5, 3]) {
    assert.ok(Math.abs(sp(x) - 1.0) < 1e-9, `expected flat 1.0 at x=${x}, got ${sp(x)}`);
  }
  let prev = 1.0;
  for (let x = 3.0; x <= 6.0; x += 0.25) {
    const y = sp(x);
    assert.ok(y >= prev - 1e-9 && y <= 3.0 + 1e-9, `overshoot/non-monotone at x=${x}: ${y}`);
    prev = y;
  }
  for (const x of [6, 7.5, 9, 10]) {
    assert.ok(Math.abs(sp(x) - 3.0) < 1e-9, `expected flat 3.0 at x=${x}, got ${sp(x)}`);
  }
});

test('validateHandoffProject accepts all three generic synthetic fixtures', () => {
  for (const file of [
    'studio-turntable-24s.json',
    'courtyard-sprint-18s.json',
    'corridor-glide-6s.json',
  ]) {
    const raw = loadFixture(file);
    const v = validateHandoffProject(raw);
    assert.equal(v.app, 'pill-previs');
    assert.equal(v.version, 2);
  }
});

test('validateHandoffProject rejects invalid inputs with explicit messages', () => {
  const base = loadFixture('studio-turntable-24s.json');

  const badDur = structuredClone(base);
  badDur.renderGuide.output.durationSec = 24.01;
  assert.throws(() => validateHandoffProject(badDur), /kelipatan 1 frame/);

  const badSum = structuredClone(base);
  badSum.scene.shots[0].dur = 4;
  assert.throws(() => validateHandoffProject(badSum), /tidak cocok/);

  const badCam = structuredClone(base);
  badCam.scene.shots[0].cam.k = [badCam.scene.shots[0].cam.k[0]];
  assert.throws(() => validateHandoffProject(badCam), /minimal 2 keyframe/);

  const badMarker = structuredClone(base);
  badMarker.renderGuide.markers.unknown_actor = {
    heightM: 1.0,
    radiusM: 0.1,
    flatColor: '#ffffff',
    stripeColor: '#000000',
  };
  assert.throws(() => validateHandoffProject(badMarker), /tidak ada: unknown_actor/);
});

test('multi-cut timeline preserves exact hard cut boundaries from project input', () => {
  const proj = validateHandoffProject(loadFixture('studio-turntable-24s.json'));
  const tl = buildShotTimeline(proj);
  const manifest = buildHandoffManifest(proj);

  assert.deepEqual(
    manifest.cuts.map((c) => c.atSec),
    [5, 11, 17]
  );
  assert.deepEqual(
    manifest.cuts.map((c) => c.atFrame),
    [150, 330, 510]
  );

  assert.equal(locateHandoffShot(tl, 149 / 30).shot.id, 'S01');
  assert.equal(locateHandoffShot(tl, 150 / 30).shot.id, 'S02');
  assert.equal(locateHandoffShot(tl, 509 / 30).shot.id, 'S03');
  assert.equal(locateHandoffShot(tl, 510 / 30).shot.id, 'S04');
});

test('applyTailFitProfile (24s -> 20s, anchor 17s) preserves 0..17s 1:1 and does not mutate master', () => {
  const master = loadFixture('studio-turntable-24s.json');
  const masterBefore = JSON.stringify(master);

  const fitted = applyTailFitProfile(master, { targetDurationSec: 20, anchorSec: 17 });
  assert.equal(JSON.stringify(master), masterBefore, 'master JSON must never be mutated');

  assert.equal(fitted.renderGuide.output.durationSec, 20);
  assert.equal(fitted.renderGuide.tailFitProfile.sourceDurationSec, 24);
  assert.equal(fitted.renderGuide.tailFitProfile.anchorSec, 17);

  const manifest = buildHandoffManifest(fitted);
  assert.equal(manifest.output.frames, 600);
  assert.deepEqual(
    manifest.cuts.map((c) => c.atSec),
    [5, 11, 17]
  );
  assert.equal(fitted.scene.shots[3].dur, 3);

  const evalMaster = createActorEvaluator(master.scene.actors[0].path);
  const evalFitted = createActorEvaluator(fitted.scene.actors[0].path);
  for (const t of [0, 5, 11, 17]) {
    assert.deepEqual(evalFitted(t), evalMaster(t), `actor mismatch at t=${t}`);
  }

  const rotTrack = fitted.renderGuide.propAndEffectTracks[0];
  const closingKey = rotTrack.keys.find((row) => row[1] === 0 && row[0] > 17);
  assert.ok(closingKey, 'closing rotation payoff key must be preserved');
  assert.ok(closingKey[0] > 17 && closingKey[0] < 20, `expected closing key in (17,20), got ${closingKey[0]}`);
  assert.equal(rotTrack.keys.at(-1)[0], 20);
});

test('applyTailFitProfile (one-take 18s -> 15s, anchor 12s) preserves 0..12s and compresses finish crossing', () => {
  const master = loadFixture('courtyard-sprint-18s.json');
  const fitted = applyTailFitProfile(master, { targetDurationSec: 15, anchorSec: 12 });

  assert.equal(fitted.renderGuide.output.durationSec, 15);
  assert.equal(fitted.scene.shots.length, 1);
  assert.equal(fitted.scene.shots[0].dur, 15);

  const pts = parseActorPath(fitted.scene.actors[0].path);
  const crossPt = pts.find((p) => p.z >= 3.0);
  assert.ok(crossPt && crossPt.t < 15, `finish crossing should happen before 15s, got ${crossPt?.t}`);

  const fx = fitted.renderGuide.propAndEffectTracks[0];
  assert.deepEqual(fx.fadeInSec, [2.5, 4.5]);
  assert.ok(fx.fadeOutSec[1] <= 15, `fadeOutSec end must be <= 15s, got ${fx.fadeOutSec[1]}`);
});

test('applyTailFitProfile rejects invalid anchor or target durations explicitly', () => {
  const master = loadFixture('studio-turntable-24s.json');
  assert.throws(() => applyTailFitProfile(master, { targetDurationSec: 24, anchorSec: 17 }), /lebih kecil/);
  assert.throws(() => applyTailFitProfile(master, { targetDurationSec: 20, anchorSec: 10 }), /shot terakhir/);
  assert.throws(() => applyTailFitProfile(master, { targetDurationSec: 20, anchorSec: 20 }), /harus < targetDurationSec/);
});

test('corridor glide 6s 16:9 fixture builds accurate 24fps manifest', () => {
  const proj = validateHandoffProject(loadFixture('corridor-glide-6s.json'));
  const manifest = buildHandoffManifest(proj);
  assert.equal(manifest.output.aspect, '16:9');
  assert.equal(manifest.output.width, 1280);
  assert.equal(manifest.output.height, 720);
  assert.equal(manifest.output.fps, 24);
  assert.equal(manifest.output.durationSec, 6);
  assert.equal(manifest.output.frames, 144);
  assert.equal(manifest.cuts.length, 0);
});
