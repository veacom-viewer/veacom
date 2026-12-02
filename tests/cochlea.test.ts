import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { angleAtLength, ARRAY_LENGTHS_MM, basalTurnLength, cochleaEstimate, FIT_MAX_DEGREES, percentOfBasalTurn, READER_SPREAD_A_MM, wallLength, type Reach } from '../src/imaging/cochlea';
import { translate } from '../src/i18n';

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual}, not ${expected} ± ${tolerance}`);
const degrees = (reach: Reach) => { assert.ok('degrees' in reach, JSON.stringify(reach)); return reach; };

// (A, B), then the first turn, two turns, the electrode path's turn and the angle at 20, 24, 28 and 31.5 mm, as given
// in the brief from Schurzig et al. 2018 (OTO Open, PMC6348517), rounded to 0.001 mm and 0.1°.
const VECTORS = [
  { a: 9.08, b: 7.28, firstTurn: 23.399, twoTurns: 36.283, electrodeTurn: 21.288, angles: [335.8, 433.4, 547.5, 664.2] },
  { a: 8.16, b: 6.50, firstTurn: 20.934, twoTurns: 32.461, electrodeTurn: 18.823, angles: [398.1, 521.4, 670.2, 824.0] },
  { a: 10.22, b: 7.30, firstTurn: 24.367, twoTurns: 37.785, electrodeTurn: 22.262, angles: [316.2, 406.4, 510.6, 616.2] },
  { a: 7.91, b: 6.16, firstTurn: 19.981, twoTurns: 30.983, electrodeTurn: 17.871, angles: [428.8, 565.9, 733.1, 904.1] },
] as const;

describe('Schurzig 2018 cochlear lengths', () => {
  it('gives the published equations: the basal turn from A and B, and its share at an angle', () => {
    // Equation 1 and Equation 7, with the radical over 0.72 A B only.
    close(basalTurnLength(9.08, 7.28), 1.18 * 9.08 + 2.69 * 7.28 - Math.sqrt(0.72 * 9.08 * 7.28), 1e-12, 'BTL');
    assert.equal(percentOfBasalTurn(0), 3.7);
    close(percentOfBasalTurn(360), 98.87, 0.005, 'pBTL at 360°');
    close(percentOfBasalTurn(720), 155.064, 0.0005, 'pBTL at 720°');
    // It rises everywhere, so a length has one angle.
    for (let t = -500; t < 2000; t += 5) assert.ok(percentOfBasalTurn(t + 5) > percentOfBasalTurn(t), `rises at ${t}°`);
  });

  for (const vector of VECTORS) {
    it(`reproduces A ${vector.a}, B ${vector.b}`, () => {
      const estimate = cochleaEstimate(vector.a, vector.b);
      assert.ok(!('unavailable' in estimate));
      close(estimate.firstTurn, vector.firstTurn, 0.0005, 'first turn');
      close(estimate.twoTurns, vector.twoTurns, 0.0005, 'two turns');
      close(wallLength(estimate.firstTurn, 720), vector.twoTurns, 0.0005, 'two turns from the wall length');
      close(estimate.electrodeTurn, vector.electrodeTurn, 0.0005, 'electrode path turn');
      assert.deepEqual(estimate.reach.map(item => item.length), [...ARRAY_LENGTHS_MM]);
      estimate.reach.forEach((item, index) => {
        const reached = degrees(item.reach);
        close(reached.degrees, vector.angles[index], 0.05, `angle at ${item.length} mm`);
        assert.equal(reached.beyond, vector.angles[index] > FIT_MAX_DEGREES, `${item.length} mm is beyond 900° only past it`);
      });
    });
  }

  it('marks an angle past the fitted 900° and still gives where it would be', () => {
    const estimate = cochleaEstimate(7.91, 6.16);
    assert.ok(!('unavailable' in estimate));
    const last = degrees(estimate.reach.at(-1)?.reach ?? { unavailable: 'beforeStart' });
    assert.ok(last.beyond);
    close(last.degrees, 904.1, 0.05, 'angle at 31.5 mm');
    assert.equal(degrees(angleAtLength(20, 20 * percentOfBasalTurn(900) / 100 - 1e-6)).beyond, false);
  });

  it('solves the angle back to the length it came from', () => {
    for (const angle of [0.5, 90, 360, 540, 720, 899]) {
      const btl = 21.288, reached = degrees(angleAtLength(btl, wallLength(btl, angle)));
      close(reached.degrees, angle, 1e-6, `angle ${angle}°`);
    }
  });

  it('gives nothing for a length shorter than where the fit starts, or for sizes an electrode path does not fit in', () => {
    assert.deepEqual(angleAtLength(20, 0.5), { unavailable: 'beforeStart' });
    assert.deepEqual(angleAtLength(20, Number.NaN), { unavailable: 'beforeStart' });
    assert.deepEqual(angleAtLength(0, 20), { unavailable: 'beforeStart' });
    assert.deepEqual(angleAtLength(-20, -20), { unavailable: 'beforeStart' });
    assert.deepEqual(angleAtLength(20, Number.POSITIVE_INFINITY), { unavailable: 'beforeStart' });
    assert.deepEqual(angleAtLength(Number.MIN_VALUE, 20), { unavailable: 'beforeStart' });
    for (const [a, b] of [[0.7, 6], [9, 0.7], [0.5, 0.5], [Number.NaN, 7], [9, Number.POSITIVE_INFINITY], [-9, 7]]) {
      assert.deepEqual(cochleaEstimate(a, b), { unavailable: 'size' }, `A ${a}, B ${b}`);
    }
  });

  it('says what the reader spread in A does to the lengths', () => {
    const estimate = cochleaEstimate(9.08, 7.28);
    assert.ok(!('unavailable' in estimate));
    // d(BTL)/dA = 1.18 - sqrt(0.72 B / A) / 2 = 0.80 here: 0.9 mm in A moves the first turn 0.72 mm, two turns 1.12 mm.
    close(estimate.spread.firstTurn, 0.72, 0.005, 'first turn');
    close(estimate.spread.twoTurns, 1.117, 0.005, 'two turns');
    const shifted = cochleaEstimate(9.98, 7.28);
    assert.ok(!('unavailable' in shifted));
    close(shifted.firstTurn - estimate.firstTurn, estimate.spread.firstTurn, 0.01, 'first-order estimate against the real change');
  });

  it('gives the readers’ difference in A as an average, never as a limit', () => {
    // Iyaniwura 2017 reports mean absolute differences between readers: two readers can be further apart than 0.9 mm.
    const values = { spread: READER_SPREAD_A_MM, first: '0.7', two: '1.1' };
    const english = translate('en', 'cochlea.spread', values), turkish = translate('tr', 'cochlea.spread', values);
    assert.match(english, /\baverage\b/);
    assert.doesNotMatch(english, /up to|at most|no more than/);
    assert.match(turkish, /\bortalama\b/);
    assert.doesNotMatch(turkish, /’ye kadar|en fazla|en çok/);
    for (const sentence of [english, turkish]) assert.ok(sentence.includes('0.9 mm'), sentence);
  });
});
