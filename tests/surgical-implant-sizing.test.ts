import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogNailLength, changeNailModelPose, findImNailSpec, imNailLengthMm, imNailLockStations, imNailTipAtLength, nailAxis,
} from '../src/imaging/surgical/imNails';
import { dist3, dot3 } from '../src/imaging/surgical/se3';
import type { Vec3 } from '../src/model';

const antegrade = findImNailSpec('femur-straight-antegrade');
const retrograde = findImNailSpec('femur-retrograde');
const bowed = findImNailSpec('femur-bowed-r1500');
const entry: Vec3 = [0, 0, 120];

test('a free 150 mm trajectory is custom; choosing the 240 mm implant moves the tip', () => {
  const short: Vec3 = [0, 0, -30];
  assert.equal(catalogNailLength(antegrade, imNailLengthMm(entry, short, null)), undefined);
  const full = imNailTipAtLength(entry, short, 240, null);
  assert.deepEqual(full, [0, 0, -120]);
  assert.equal(catalogNailLength(antegrade, imNailLengthMm(entry, full, null)), 240);
  assert.equal(catalogNailLength(antegrade, 239.99), undefined);
});

test('a 400 mm bowed implant follows its catalog arc length, including the locking hole positions', () => {
  const pose = changeNailModelPose(antegrade, bowed, [0, 0, 0], [0, 0, -400]);
  assert.ok(pose);
  const chord = 3000 * Math.sin(400 / 3000);
  assert.ok(Math.abs(dist3(pose.entry, pose.tip) - chord) < 1e-9);
  assert.equal(catalogNailLength(bowed, imNailLengthMm(pose.entry, pose.tip, 1500)), 400);
  const axis = nailAxis(pose.entry, pose.tip, bowed.anteriorBowRadiusMm);
  assert.ok(axis);
  assert.ok(Math.abs(axis.sample(200).point[1] + 1500 * (1 - Math.cos(200 / 1500))) < 1e-9);
  assert.ok(dist3(axis.sample(400).point, pose.tip) < 1e-9);
  const locks = imNailLockStations(bowed, pose.entry, pose.tip);
  for (const [i, expected] of [24, 44, 382, 362].entries()) {
    assert.ok(Math.abs(locks[i].sMm - expected) < 1e-9);
    assert.ok(locks[i].point[1] < -1, 'locking hole lies on the bowed shaft');
    assert.ok(Math.abs(dot3(locks[i].tangent, locks[i].tangent) - 1) < 1e-9);
  }
});

test('retrograde entry, subsequent length changes and locking offsets are measured from the knee', () => {
  const knee: Vec3 = [0, 0, -120];
  const pose = changeNailModelPose(antegrade, retrograde, entry, knee);
  assert.ok(pose);
  assert.deepEqual(pose, { entry: knee, tip: entry });
  assert.deepEqual(imNailTipAtLength(pose.entry, pose.tip, 200, null), [0, 0, 80]);
  const locks = imNailLockStations(retrograde, pose.entry, pose.tip);
  assert.deepEqual(locks.map(st => st.sMm), [18, 34, 220, 202]);
  assert.deepEqual(locks[0].point, [0, 0, -102]);
  assert.deepEqual(changeNailModelPose(retrograde, antegrade, pose.entry, pose.tip), { entry, tip: knee });
});

test('invalid bowed geometry cannot silently become a straight implant', () => {
  assert.equal(nailAxis([0, 0, 0], [0, 0, 3001], 1500), null);
  assert.equal(imNailTipAtLength(entry, entry, 300, 1500), null);
});
