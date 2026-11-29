import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertClose } from './support';
import {
  POSE_V3,
  cabinFromRayDeg,
  lateralOffsetFromImageMm,
  ordinaryFilmObliquityDeg,
  rayObliquityDeg,
  resolveKneePoseV3,
  samplePoseKneeCrop,
} from '../src/imaging/deformity/poseV3';

describe('Pose v3 ray-to-cabin geometry (film_geometry parity)', () => {
  it('matches ray_obliquity_deg and EOS 987 mm frontal geometry', () => {
    // EOS cohort average: 84.5 mm lateral offset at 987 mm source-to-isocentre -> 4.89 deg.
    assertClose(rayObliquityDeg(84.5, POSE_V3.eosSourceToIsocentreMm), Math.atan2(84.5, 987) * 180 / Math.PI, 9);
    assertClose(rayObliquityDeg(84.5, 987), 4.8935, 3);
    assert.throws(() => rayObliquityDeg(80, 0), /positive/);
  });

  it('matches ordinary_film_obliquity_deg with and without DICOM SID', () => {
    const withSid = ordinaryFilmObliquityDeg(82, 2200);
    assertClose(withSid.phiDeg, Math.atan2(82, 2200) * 180 / Math.PI, 9);
    assert.equal(withSid.halfSpreadDeg, 0);
    assert.equal(withSid.assumedSid, false);
    assert.equal(withSid.sourceDistanceMm, 2200);

    // Without SID: default 2,400 mm, half-spread across 1,800..3,000 mm (~0.5 deg at 82 mm).
    const noSid = ordinaryFilmObliquityDeg(82, undefined);
    assertClose(noSid.phiDeg, Math.atan2(82, 2400) * 180 / Math.PI, 9);
    const expectedHalf = 0.5 * Math.abs(Math.atan2(82, 1800) - Math.atan2(82, 3000)) * 180 / Math.PI;
    assertClose(noSid.halfSpreadDeg, expectedHalf, 9);
    assert.ok(noSid.halfSpreadDeg > 0.45 && noSid.halfSpreadDeg < 0.6);
    assert.equal(noSid.assumedSid, true);
  });

  it('computes signed lateral offset and cabin_from_ray_deg for both legs and source sides', () => {
    // Standard AP display: image 'left' is patient R (lateral towards smaller x); image 'right' is patient L (larger x).
    assertClose(lateralOffsetFromImageMm(600, 1000, 0.2, 'left'), 80, 9);
    assertClose(lateralOffsetFromImageMm(1400, 1000, 0.2, 'right'), 80, 9);
    assertClose(cabinFromRayDeg(8.0, 4.9, 'anterior'), 3.1, 9);
    assertClose(cabinFromRayDeg(8.0, 4.9, 'posterior'), 12.9, 9);
  });

  it('resolves EOS vs ordinary films, uncertainty bands, and caution thresholds', () => {
    const eos = resolveKneePoseV3(
      { yawRayDeg: 7.5, flexDeg: 1.2, sigmaYawDeg: 2.1, kneeXpx: 580 },
      { kneeXpx: 580, imageColumns: 2000, pixelMmX: 0.2, leg: 'left', manufacturer: 'EOS imaging' },
    );
    assert.equal(eos.geometryKind, 'eos');
    assert.equal(eos.sourceDistanceMm, 987);
    assert.equal(eos.halfSpreadDeg, 0);
    assert.equal(eos.bandDeg, 5.0);
    assertClose(eos.yawCabinDeg, 7.5 - rayObliquityDeg(84, 987), 9);
    assert.equal(eos.caution, false);

    const ordinaryNoSid = resolveKneePoseV3(
      { yawRayDeg: 13.5, flexDeg: -0.4, sigmaYawDeg: 2.4, kneeXpx: 1410 },
      { kneeXpx: 1410, imageColumns: 2000, pixelMmX: 0.2, leg: 'right', manufacturer: 'Siemens' },
    );
    assert.equal(ordinaryNoSid.geometryKind, 'ordinary');
    assert.equal(ordinaryNoSid.assumedSid, true);
    assert.ok(ordinaryNoSid.bandDeg > 5.4 && ordinaryNoSid.bandDeg < 5.7);
    assert.equal(ordinaryNoSid.caution, true);
  });
});

describe('Pose v3 256 x 256 knee crop sampling', () => {
  it('produces a [0, 1] windowed 256 x 256 crop, mirrored for the image right leg', () => {
    const w = 400, h = 600;
    const film = new Float32Array(w * h);
    // Horizontal ramp + bright distal marker at knee + 15 mm (30 px at 0.5 mm/px) on the lateral side.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        film[y * w + x] = 0.1 + 0.7 * (x / (w - 1));
      }
    }
    const unmirrored = samplePoseKneeCrop(film, w, h, [200, 280], [0.5, 0.5], false);
    const mirrored = samplePoseKneeCrop(film, w, h, [200, 280], [0.5, 0.5], true);
    assert.equal(unmirrored.length, 256 * 256);
    assert.equal(mirrored.length, 256 * 256);
    // Unmirrored ramp increases left to right; mirrored decreases left to right symmetrically.
    assert.ok(unmirrored[128 * 256 + 240] > unmirrored[128 * 256 + 15]);
    assert.ok(mirrored[128 * 256 + 15] > mirrored[128 * 256 + 240]);
    for (let c = 0; c < 256; c += 17) {
      assertClose(unmirrored[128 * 256 + c], mirrored[128 * 256 + (255 - c)], 6);
    }
  });
});
