import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertClose } from './support';
import { coras } from '../src/imaging/deformity/analysis';
import { autoPlanOsteotomy } from '../src/imaging/deformity/autoplan';
import { CORTEX_SNAP, snapEdge, snapLateralTibialCortex, snapTibialCutCortices } from '../src/imaging/deformity/cortexSnap';
import { measureLeg, type LegInput } from '../src/imaging/deformity/measure';
import type { Point } from '../src/imaging/deformity/plane';
import { acceptSuggestions, clearSuggestions, fromUnchecked, place, setKneeCentreConvention, withSuggestions } from '../src/ui/deformityPlan';
import { planFile, parsePlanFile } from '../src/ui/deformityFile';
import { activePlan, newPlan, type FilmPlans } from '../src/ui/deformityStore';
import { MODEL } from '../src/ui/landmarkSuggestions';
import type { Series } from '../src/model';

const require = createRequire(import.meta.url);
const { encodePng } = require('../tools/lib/png.cjs') as {
  encodePng: (img: { width: number; height: number; data: Buffer }) => Buffer;
};

/**
 * Builds a synthetic greyscale radiograph of a right tibia (lateral toward -x, axis +y) where bone brightness is high
 * between `xMedMm` (medial, >0) and `xLatMm` (lateral, <0) relative to `midXpx`, with optional outer skin edge.
 */
function makeSyntheticTibiaFilm(opts: {
  columns: number;
  rows: number;
  mm: readonly [number, number];
  midImg: Point;
  medialCortexMm: number; // positive distance medial of midImg (i.e. +x for right leg)
  lateralCortexMm: number; // positive distance lateral of midImg (i.e. -x for right leg)
  boneLevel?: number;
  softLevel?: number;
  skinOffsetMm?: number;
  skinLevel?: number;
  invert?: boolean;
}): Uint16Array {
  const {
    columns, rows, mm, midImg, medialCortexMm, lateralCortexMm,
    boneLevel = 220, softLevel = 60, skinOffsetMm, skinLevel = 15, invert = false,
  } = opts;
  const pixels = new Uint16Array(columns * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      // Right leg: lateral is -x, so signed xLatMm = -(x - midImg[0]) * mm[0].
      const xLatMm = -(x - midImg[0]) * mm[0];
      let val = softLevel;
      if (xLatMm >= -medialCortexMm && xLatMm <= lateralCortexMm) {
        val = boneLevel;
      } else if (skinOffsetMm !== undefined && (xLatMm > lateralCortexMm + skinOffsetMm || xLatMm < -(medialCortexMm + skinOffsetMm))) {
        val = skinLevel;
      }
      pixels[y * columns + x] = invert ? 255 - val : val;
    }
  }
  return pixels;
}

describe('tibial cortex snap', () => {
  it('locates bone edges accurately with snapEdge, including inverted MONOCHROME1 and anisotropic pixels', () => {
    const mm: [number, number] = [0.25, 0.5];
    const mid: Point = [200, 100];
    const pixels = makeSyntheticTibiaFilm({
      columns: 400, rows: 300, mm, midImg: mid, medialCortexMm: 22, lateralCortexMm: 34,
    });
    const med = snapEdge(pixels, 400, 300, mid, [0, 1], [-1, 0], mm, 36, -12, -1, 24);
    const lat = snapEdge(pixels, 400, 300, mid, [0, 1], [-1, 0], mm, 15, 22, 1, 22);
    assert.ok(med !== null && Math.abs(med - (-22)) < 0.35, `Expected medial edge near -22 mm, got ${med}`);
    assert.ok(lat !== null && Math.abs(lat - 34) < 0.35, `Expected lateral edge near +34 mm, got ${lat}`);

    // MONOCHROME1 (inverted brightness): inverting during sampling recovers the exact same edge.
    const invPixels = makeSyntheticTibiaFilm({
      columns: 400, rows: 300, mm, midImg: mid, medialCortexMm: 22, lateralCortexMm: 34, invert: true,
    });
    const latInv = snapEdge(invPixels, 400, 300, mid, [0, 1], [-1, 0], mm, 15, 22, 1, 22, true);
    assertClose(latInv, lat, 9);

    // Uniform flat image has no brightness fall -> returns null.
    const flat = new Float32Array(400 * 300).fill(100);
    assert.equal(snapEdge(flat, 400, 300, mid, [0, 1], [-1, 0], mm, 15, 22, 1, 22), null);
    // Out-of-bounds search returns null cleanly without throwing.
    assert.equal(snapEdge(pixels, 400, 300, [10_000, 10_000], [0, 1], [-1, 0], mm, 15, 22, 1, 22), null);
  });

  it('snaps within guards and falls back to ratio defaults when a candidate edge exceeds the guard', () => {
    const mm: [number, number] = [0.25, 0.25];
    const mid: Point = [300, 120];
    // Plateau span = 44 mm -> ratio defaults: medial = 0.48 * 44 = 21.12 mm, lateral outer = 0.80 * 44 = 35.20 mm.
    const pm: Point = [mid[0] + 22 / mm[0], mid[1]];
    const pl: Point = [mid[0] - 22 / mm[0], mid[1]];
    const ankle: Point = [mid[0], mid[1] + 380 / mm[1]];

    // True cortices inside guards: medial 25 mm (+3.88 mm <= 10), lateral 39 mm (+3.80 mm <= 8).
    const within = makeSyntheticTibiaFilm({
      columns: 600, rows: 600, mm, midImg: mid, medialCortexMm: 25, lateralCortexMm: 39,
    });
    const snapped = snapTibialCutCortices({
      pixels: within, columns: 600, rows: 600, mmPerPixel: mm,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(snapped);
    assert.equal(snapped.snappedMedial, true);
    assert.equal(snapped.snappedLateral, true);
    assert.ok(Math.abs((snapped.medial[0] - mid[0]) * mm[0] - 25) < 0.35);
    assert.ok(Math.abs((mid[0] - snapped.lateral[0]) * mm[0] - 39) < 0.35);

    // Distant lateral edge 16.8 mm outside the lateral ratio default (> 14 mm guard):
    // hinge-side snap must be refused so the ratio default (35.2 mm) stands.
    const distantEdge = makeSyntheticTibiaFilm({
      columns: 600, rows: 600, mm, midImg: mid,
      medialCortexMm: 25, lateralCortexMm: 52, // 52 - 35.2 = 16.8 mm > 14 mm guard
      boneLevel: 200, softLevel: 60,
    });
    const guarded = snapTibialCutCortices({
      pixels: distantEdge, columns: 600, rows: 600, mmPerPixel: mm,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(guarded);
    assert.equal(guarded.snappedMedial, true);
    assert.equal(guarded.snappedLateral, false);
    assertClose((mid[0] - guarded.lateral[0]) * mm[0], 44 * 0.8, 4);
    assert.equal(CORTEX_SNAP.hingeGuardMm, 14);
    assert.equal(CORTEX_SNAP.openGuardMm, 10);
  });

  it('tracks the lateral tibial cortex past a fibular head, internal bone ridge and skin cliff, invariant to MONOCHROME1 and anisotropic spacing', () => {
    const columns = 600;
    const rows = 360;
    const mm: [number, number] = [0.25, 0.5];
    const mid: Point = [300, 60];
    const pm: Point = [mid[0] + 22 / mm[0], mid[1]];
    const pl: Point = [mid[0] - 22 / mm[0], mid[1]];
    const ankle: Point = [mid[0], mid[1] + 380 / mm[1]];

    const pixels = new Float32Array(columns * rows);
    const invPixels = new Float32Array(columns * rows);
    for (let y = 0; y < rows; y++) {
      const yMm = (y - mid[1]) * mm[1];
      const latEdge = Math.max(20, 39 - Math.max(0, yMm - 12) * 0.55);
      for (let x = 0; x < columns; x++) {
        const xLatMm = -(x - mid[0]) * mm[0];
        let val = 65; // soft tissue
        if (xLatMm >= -25 && xLatMm <= latEdge) {
          // Bright tibial core with an internal trabecular step at xLatMm = 23 mm.
          val = xLatMm <= 23 ? 235 : 205;
        } else if (yMm >= 14 && yMm <= 48 && xLatMm >= latEdge + 2.5 && xLatMm <= 48) {
          // Lateral fibular head protruding ~11 mm outside the tapering tibia.
          val = 210;
        } else if (xLatMm > 54 || xLatMm < -42) {
          // Air outside the lateral skin edge.
          val = 10;
        }
        pixels[y * columns + x] = val;
        invPixels[y * columns + x] = 4095 - 12 * val;
      }
    }

    const snapped = snapTibialCutCortices({
      pixels, columns, rows, mmPerPixel: mm,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(snapped);
    assert.equal(snapped.snappedMedial, true);
    assert.equal(snapped.snappedLateral, true);
    // True lateral tibia at yH = 15 mm is 39 - 3 * 0.55 = 37.35 mm (not internal ridge 23 mm, fibula 48 mm, or skin 54 mm).
    const latMm = (mid[0] - snapped.lateral[0]) * mm[0];
    assert.ok(Math.abs(latMm - 37.35) < 0.5, `Expected lateral tibia near 37.35 mm, got ${latMm}`);

    // Affine + MONOCHROME1 brightness inversion must match bit-for-bit to float tolerance.
    const snappedInv = snapTibialCutCortices({
      pixels: invPixels, columns, rows, mmPerPixel: mm, invert: true,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(snappedInv);
    assert.equal(snappedInv.snappedLateral, true);
    assertClose(snappedInv.lateral[0], snapped.lateral[0], 9);
    assertClose(snappedInv.lateral[1], snapped.lateral[1], 9);

    // Flat image, sub-floor contrast, overflowed/oversized grids, and out-of-bounds anchors abstain cleanly without throwing.
    const flat = new Float32Array(columns * rows).fill(120);
    assert.equal(snapLateralTibialCortex(flat, columns, rows, mid, [0, 1], [-1, 0], mm, 0, 15, 44, 380, 35.2), null);
    assert.equal(snapLateralTibialCortex(pixels, columns, rows, [10_000, 10_000], [0, 1], [-1, 0], mm, 0, 15, 44, 380, 35.2), null);
    assert.equal(snapLateralTibialCortex(pixels, columns, rows, mid, [0, 1], [-1, 0], mm, 0, 15, Number.MAX_VALUE, 380, 35.2), null);
    assert.equal(snapLateralTibialCortex(pixels, columns, rows, mid, [0, 1], [-1, 0], mm, 0, 15, 50_000, 380, 35.2), null);
    assert.equal(snapLateralTibialCortex(pixels, columns, rows, mid, [0, 1], [-1, 0], mm, -5000, 15, 44, 380, 35.2), null);
    const tinyContrast = Float32Array.from(pixels, v => v * 2 ** -30);
    assert.equal(snapLateralTibialCortex(tinyContrast, columns, rows, mid, [0, 1], [-1, 0], mm, 0, 15, 44, 380, 35.2), null);

    // Film cropped vertically at y = 14.5 mm (just above yHinge = 15 mm): band sample at 14.25 mm still touches the
    // film, but the reconstructed hinge pixel sits off-image and must abstain so the ratio default applies.
    const croppedRows = mid[1] + Math.floor(14.5 / mm[1]) + 1;
    const croppedPixels = pixels.subarray(0, columns * croppedRows);
    assert.equal(snapLateralTibialCortex(croppedPixels, columns, croppedRows, mid, [0, 1], [-1, 0], mm, 0, 15, 44, 380, 35.2), null);
    const croppedSnap = snapTibialCutCortices({
      pixels: croppedPixels, columns, rows: croppedRows, mmPerPixel: mm,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(croppedSnap);
    assert.equal(croppedSnap.snappedLateral, false);

    // Localised inward skin-to-air cliff right on the hinge band: masked skin cells are unreachable in the DP,
    // so the contour cannot bridge across the masked region at y = 15 mm.
    const pinched = new Float32Array(pixels);
    for (let y = 0; y < rows; y++) {
      const yMm = (y - mid[1]) * mm[1];
      if (yMm < 13.5 || yMm > 16.5) continue;
      for (let x = 0; x < columns; x++) {
        const xLatMm = -(x - mid[0]) * mm[0];
        if (xLatMm > 32) pinched[y * columns + x] = 10;
        else if (xLatMm > 26) pinched[y * columns + x] = 65;
      }
    }
    const pinchedLat = snapLateralTibialCortex(pinched, columns, rows, mid, [0, 1], [-1, 0], mm, 0, 15, 44, 380, 35.2);
    assert.ok(pinchedLat === null || pinchedLat <= 29, `Expected hinge not to land behind the masked skin cliff at 32 mm, got ${pinchedLat}`);

    const flatSnap = snapTibialCutCortices({
      pixels: flat, columns, rows, mmPerPixel: mm,
      plateauMedial: pm, plateauLateral: pl, ankle, lateral: [-1, 0],
    });
    assert.ok(flatSnap);
    assert.equal(flatSnap.snappedLateral, false);
  });

  it('wires snapped cortices into autoPlanOsteotomy (keeping wedgeApproximate true) and CLI --film / --no-cortex-snap', () => {
    const mm: [number, number] = [0.5, 0.5];
    const mid: Point = [200, 100];
    // Right leg in varus: hip at (200, 20), notch at (200, 96), plateau mid at (200, 100) with 44 mm span, ankle medial (+x).
    const input: LegInput = {
      side: 'R', mmPerPixel: mm, lateral: [-1, 0],
      points: {
        femoralHeadContour: [[180, 20], [200, 0], [220, 20]],
        greaterTrochanterTip: [[120, 20]],
        kneeCentre: [[200, 96]],
        femoralCondyleMedial: [[244, 98]],
        femoralCondyleLateral: [[156, 98]],
        tibialPlateauMedial: [[244, 100]],
        tibialPlateauLateral: [[156, 100]],
        plafondMedial: [[274, 860]],
        plafondLateral: [[214, 860]],
        ankleCentre: [[244, 860]],
      },
    };
    const leg = measureLeg(input);
    const legCora = coras(leg, mm, input.lateral);
    const basePlan = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5 });
    const baseHto = basePlan.candidates.find(c => c.id === 'hto')!;

    // Synthetic film where bone is wider than ratio default: medial 27 mm, lateral 41 mm (both within guards).
    const cols = 400, rows = 300;
    const pixels = makeSyntheticTibiaFilm({
      columns: cols, rows, mm, midImg: mid, medialCortexMm: 27, lateralCortexMm: 41,
    });
    const snapped = snapTibialCutCortices({
      pixels, columns: cols, rows, mmPerPixel: mm,
      plateauMedial: input.points.tibialPlateauMedial![0],
      plateauLateral: input.points.tibialPlateauLateral![0],
      ankle: input.points.ankleCentre![0],
      lateral: [-1, 0],
    })!;
    assert.equal(snapped.snappedMedial, true);
    assert.equal(snapped.snappedLateral, true);

    const snappedPlan = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5, tibialCortices: snapped });
    const snappedHto = snappedPlan.candidates.find(c => c.id === 'hto')!;
    assert.equal(snappedHto.wedgeApproximate, true, 'Height stays marked approximate even when snapped.');
    assert.equal(snappedHto.cuts[0].wedgeApproximate, true);
    assert.ok(snappedHto.simulation.cuts[0].boneWidth > baseHto.simulation.cuts[0].boneWidth + 6);
    assert.ok(snappedPlan.why.some(step => step.rule === 'tibial_cortex_snap'));

    // Round-trip via tools/autoplan-cli.ts with --film PNG, --no-cortex-snap, and --knee-centre.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veacom-snap-cli-'));
    try {
      const rgba = Buffer.alloc(cols * rows * 4);
      for (let i = 0; i < cols * rows; i++) {
        const v = Math.min(255, Math.max(0, pixels[i]));
        rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
      }
      const pngPath = path.join(tmpDir, 'tibia.png');
      fs.writeFileSync(pngPath, encodePng({ width: cols, height: rows, data: rgba }));
      const cli = path.resolve('tools/autoplan-cli.ts');
      const payload = JSON.stringify({
        side: input.side, mmPerPixel: input.mmPerPixel, lateral: input.lateral,
        points: input.points, options: { targetWblPercent: 62.5 },
      });

      const withFilm = JSON.parse(execFileSync(process.execPath, [cli, '-', '--film', pngPath], { input: payload, encoding: 'utf8' }));
      const withFilmOff = JSON.parse(execFileSync(process.execPath, [cli, '-', '--film', pngPath, '--no-cortex-snap'], { input: payload, encoding: 'utf8' }));
      const withPlateau = JSON.parse(execFileSync(process.execPath, [cli, '-', '--knee-centre', 'plateau_midpoint'], { input: payload, encoding: 'utf8' }));

      assert.equal(withFilm.autoplan.tibialCortexSnap.snappedMedial, true);
      assert.equal(withFilm.autoplan.tibialCortexSnap.snappedLateral, true);
      const cliSnappedHto = withFilm.autoplan.candidates.find((c: { id: string }) => c.id === 'hto');
      const cliOffHto = withFilmOff.autoplan.candidates.find((c: { id: string }) => c.id === 'hto');
      assert.equal(cliSnappedHto.cuts[0].wedgeHeightApproximate, true);
      assert.deepEqual(cliSnappedHto.cuts[0].cortexSnapped, { medial: true, lateral: true });
      assert.equal(withFilmOff.autoplan.tibialCortexSnap, null);
      assert.ok(cliSnappedHto.cuts[0].boneWidth > cliOffHto.cuts[0].boneWidth + 6);
      assert.equal(withPlateau.autoplan.kneeCentreConvention.convention, 'plateau_midpoint');

      // An all-false cortex snapshot must preserve Monte Carlo uncertainty identical to no snapshot.
      const sigma = { tibialPlateauMedial: [1.5, 1.5] as const, tibialPlateauLateral: [1.5, 1.5] as const, ankleCentre: [1.5, 1.5] as const };
      const mcNoSnap = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5, sigmaMm: sigma });
      const mcAllFalse = autoPlanOsteotomy(input, leg, legCora, {
        targetWblPercent: 62.5,
        sigmaMm: sigma,
        tibialCortices: { medial: [220, 170], lateral: [160, 130], snappedMedial: false, snappedLateral: false },
      });
      assert.deepEqual(mcAllFalse.candidates.find(c => c.id === 'hto')!.postSigma, mcNoSnap.candidates.find(c => c.id === 'hto')!.postSigma);
      assert.equal(mcAllFalse.why.some(step => step.rule === 'tibial_cortex_snap'), false);

      // Trailing --knee-centre or --film without a value must fail loudly rather than falling back silently.
      assert.throws(() => execFileSync(process.execPath, [cli, '-', '--knee-centre'], { input: payload, stdio: 'pipe' }));
      assert.throws(() => execFileSync(process.execPath, [cli, '-', '--film'], { input: payload, stdio: 'pipe' }));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stores tibialCortices only when snap landmarks are unplaced, clears on manual edits, round-trips plan files, and handles coincident plateaus', async () => {
    const plan = newPlan('R');
    const film: FilmPlans = {
      seriesId: 's1', frame: 0, sopInstanceUid: '1.2.3', frameNumber: 1,
      plans: [plan], active: plan.id, marker: null,
    };
    const snap = { medial: [220, 170] as Point, lateral: [160, 130] as Point, snappedMedial: true, snappedLateral: true };
    const snapPts = {
      tibialPlateauMedial: [[220, 100]] as Point[],
      tibialPlateauLateral: [[180, 100]] as Point[],
      ankleCentre: [[200, 800]] as Point[],
    };
    const suggested = withSuggestions(film, snapPts, MODEL, [], undefined, undefined, snap);
    assert.deepEqual(activePlan(suggested).tibialCortices, snap);

    const switched = setKneeCentreConvention(suggested, 'plateau_midpoint');
    assert.equal(activePlan(switched).kneeCentreConvention, 'plateau_midpoint');

    // Plan file round-trip persists both kneeCentreConvention and tibialCortices per plan, and CLI Format 1 reads them.
    const fakeFrame = {
      id: 's1', uid: '1.2.3', modality: 'DX', dimensions: [400, 900, 1] as [number, number, number],
      spacing: [0.5, 0.5, 1] as [number, number, number], measurementScale: 1,
      projection: { patientOrientation: ['L', 'F'] as [string, string], imagerPixelSpacing: [0.5, 0.5] as [number, number] },
    } as unknown as Series;
    const saved = await planFile(switched, fakeFrame, new Date('2026-11-29T00:00:00Z'));
    assert.equal(saved.plans[0].kneeCentreConvention, 'plateau_midpoint');
    assert.deepEqual(saved.plans[0].tibialCortices, snap);
    const parsed = await parsePlanFile(JSON.stringify(saved), switched, fakeFrame);
    assert.ok(!('error' in parsed));
    assert.equal(parsed.plans[0].kneeCentreConvention, 'plateau_midpoint');
    assert.deepEqual(parsed.plans[0].tibialCortices, snap);

    const backDefault = setKneeCentreConvention(switched, 'two_point');
    assert.equal(activePlan(backDefault).kneeCentreConvention, undefined);

    // Partial acceptance (plateau accepted, ankle still unplaced) followed by another suggestion run clears stale snap.
    const partial = acceptSuggestions(suggested, ['tibialPlateauMedial', 'tibialPlateauLateral']);
    assert.deepEqual(activePlan(partial).tibialCortices, snap);
    const partialResuggested = withSuggestions(partial, { ...snapPts, ankleCentre: [[204, 800]] }, MODEL, [], undefined, undefined, snap);
    assert.equal(activePlan(partialResuggested).tibialCortices, undefined);

    // Clearing unaccepted suggestions also drops the unaccepted snap; once all three sources are accepted it stays.
    assert.equal(activePlan(clearSuggestions(suggested)).tibialCortices, undefined);
    const allAccepted = acceptSuggestions(suggested, ['tibialPlateauMedial', 'tibialPlateauLateral', 'ankleCentre']);
    assert.deepEqual(activePlan(clearSuggestions(allAccepted)).tibialCortices, snap);

    // Manually placing ankleCentre clears stale snapped cortices, and re-suggesting does not overwrite with model snaps.
    const edited = place(backDefault, { film: 'k', kind: 'landmark', name: 'ankleCentre' }, [205, 805], fakeFrame).film;
    assert.equal(activePlan(edited).tibialCortices, undefined);
    const resuggested = withSuggestions(edited, snapPts, MODEL, [], undefined, undefined, snap);
    assert.equal(activePlan(resuggested).tibialCortices, undefined);

    // Near-coincident plateau points test the same plane-distance usability check as measureLeg, including anisotropic
    // pixel spacing: 0.3 px horizontal separation is < 0.5 px when mm is omitted (falls back to unchecked kneeCentre),
    // but 0.3 * 2.0 = 0.6 mm >= 0.5 * 0.5 mm under [2.0, 0.5] mm/px (usable plateau midpoint, kneeCentre not used).
    const coincidentPlan = {
      ...newPlan('R'),
      points: {
        femoralHeadContour: [[180, 20], [200, 0], [220, 20]] as Point[],
        kneeCentre: [[200, 100]] as Point[],
        tibialPlateauMedial: [[200, 110]] as Point[],
        tibialPlateauLateral: [[200.3, 110]] as Point[],
        ankleCentre: [[200, 800]] as Point[],
      },
      provenance: { kneeCentre: ['accepted' as const] },
      origin: { kneeCentre: { shown: true as const, model: MODEL, unchecked: true as const } },
    };
    const isotropic = fromUnchecked(coincidentPlan, [1.0, 1.0]);
    assert.equal(isotropic.has('tibiaLength'), true);
    assert.equal(isotropic.has('MAD'), true);
    const anisotropic = fromUnchecked(coincidentPlan, [2.0, 0.5]);
    assert.equal(anisotropic.has('tibiaLength'), false);
    assert.equal(anisotropic.has('MAD'), false);
  });

  it('omits tibial_cortex_snap from why when no tibial cut candidate is returned', () => {
    // Mild varus whose WBL is already at the requested target (within target bounds) so every candidate cut falls
    // below minSingleCutAngle and no tibial cut candidate is returned.
    const mm: [number, number] = [1, 1];
    const input: LegInput = {
      side: 'R',
      lateral: [-1, 0],
      mmPerPixel: mm,
      points: {
        femoralHeadContour: [[-20, 0], [0, -20], [20, 0]],
        kneeCentre: [[0, 400]],
        femoralCondyleMedial: [[35, 400]],
        femoralCondyleLateral: [[-35, 400]],
        tibialPlateauMedial: [[35, 406]],
        tibialPlateauLateral: [[-35, 404]],
        ankleCentre: [[18, 800]],
        plafondMedial: [[38, 800]],
        plafondLateral: [[-2, 800]],
      },
    };
    const measured = measureLeg(input);
    assert.ok(measured.values.WBL.value !== null);
    const plan = autoPlanOsteotomy(input, measured, coras(measured, mm, input.lateral), {
      targetWblPercent: measured.values.WBL.value,
      rules: { plateauRimExtensionSpanRatio: 0 },
      tibialCortices: { medial: [38, 455], lateral: [-34, 430], snappedMedial: true, snappedLateral: true },
    });
    assert.equal(plan.status, 'at_target');
    assert.equal(plan.candidates.length, 0);
    assert.equal(plan.why.some(entry => entry.rule === 'tibial_cortex_snap'), false);
  });
});
