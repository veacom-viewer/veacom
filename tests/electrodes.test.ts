import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vectors from './fixtures/electrode-fit-vectors.json';
import { cochleaEstimate } from '../src/imaging/cochlea';
import { ARRAY_TABLE, arrayById, contactAngles, FORMULA_SD_DEG, INPUTS, OFFSET_MM, scenarioDepths, Z_RANGE, type ArrayPoint, type Inputs } from '../src/imaging/electrodes';

// fit_vectors.json from cochlea-autoresearch fit/fit.py (python3 -I fit.py --write-vectors), shipped unchanged: the
// outputs fit.py gives for 13 cases that cover every point status, the three modes with an estimate and two arrays with
// none, and the screen's tip angles for five sizes. Keys are fit.py's (snake_case).
const TOLERANCE = vectors.tolerance_degrees;
const close = (actual: number | null | undefined, expected: number | null | undefined, what: string) => {
  if (expected === null || expected === undefined) { assert.equal(actual ?? null, null, what); return; }
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= TOLERANCE, `${what}: ${actual}, not ${expected}`);
};
interface ExpectedPoint {
  status: string; degrees: number | null; path_mm: number; from_tip_mm: number;
  range: { low: number; high: number; low_clamped_at_0: boolean; high_beyond_fit: boolean } | null;
  radius_change: { tip?: number | null; base?: number | null } | null;
}
function samePoint(actual: ArrayPoint | null | undefined, expected: ExpectedPoint, what: string) {
  assert.ok(actual, `${what}: missing`);
  assert.equal(actual.status, expected.status, `${what}: status`);
  close(actual.degrees, expected.degrees, `${what}: degrees`);
  close(actual.pathMm, expected.path_mm, `${what}: path`);
  close(actual.fromTipMm, expected.from_tip_mm, `${what}: from tip`);
  if (expected.range === null) assert.equal(actual.range, null, `${what}: range`);
  else {
    assert.ok(actual.range, `${what}: range`);
    close(actual.range.low, expected.range.low, `${what}: range low`);
    close(actual.range.high, expected.range.high, `${what}: range high`);
    assert.equal(actual.range.lowClamped, expected.range.low_clamped_at_0, `${what}: low clamped`);
    assert.equal(actual.range.highBeyondFit, expected.range.high_beyond_fit, `${what}: high beyond the fit`);
  }
  if (expected.radius_change === null) assert.equal(actual.radiusChange, null, `${what}: radius change`);
  else for (const key of ['tip', 'base'] as const) close(actual.radiusChange?.[key], expected.radius_change[key], `${what}: radius change ${key}`);
}

describe('electrode contacts (fit.py port)', () => {
  it('uses fit.py’s constants', () => {
    assert.equal(OFFSET_MM, vectors.constants.OFFSET_MM);
    assert.ok(Math.abs(FORMULA_SD_DEG - vectors.constants.FORMULA_SD_DEG) < 1e-9);
    assert.equal(Z_RANGE, vectors.constants.Z_RANGE);
    for (const name of ['hand', 'model'] as const) {
      const stated = vectors.constants.INPUT_SCENARIOS[name];
      assert.ok(Math.abs(INPUTS[name].sdA - stated.sd_a_mm) < 1e-6 && Math.abs(INPUTS[name].sdB - stated.sd_b_mm) < 1e-6, name);
      assert.equal(INPUTS[name].complete, stated.complete);
    }
  });

  for (const { a, b, estimate } of vectors.screen_lengths) {
    it(`gives the screen’s lengths and tip angles for A ${a}, B ${b}`, () => {
      const ours = cochleaEstimate(a, b);
      assert.ok(!('unavailable' in ours));
      close(ours.firstTurn, estimate.firstTurn, 'first turn');
      close(ours.twoTurns, estimate.twoTurns, 'two turns');
      close(ours.electrodeTurn, estimate.electrodeTurn, 'electrode turn');
      estimate.reach.forEach((expected, index) => {
        const reach = ours.reach[index];
        assert.equal(reach.length, expected.length);
        if ('unavailable' in reach.reach) { assert.equal(expected.status, 'before_fit_start'); return; }
        assert.equal(reach.reach.beyond ? 'beyond_fit' : 'estimate', expected.status, `${expected.length} mm`);
        close(reach.reach.degrees, expected.degrees, `${expected.length} mm`);
      });
    });
  }

  for (const { input, output } of vectors.contact_cases) {
    it(`places ${input.array} at ${input.depth}, inputs ${input.inputs}, A ${input.a}, B ${input.b}`, () => {
      const array = arrayById(input.array);
      assert.ok(array, input.array);
      const result = contactAngles(input.a, input.b, array, input.depth, input.inputs as Inputs);
      assert.equal(result.status, output.status);
      if (result.status === 'no_estimate' || output.status === 'no_estimate') {
        assert.equal(result.status === 'no_estimate' && result.reason, 'reason' in output && output.reason);
        return;
      }
      assert.ok('mode' in output);
      assert.equal(result.mode, output.mode);
      assert.equal(result.scenario, output.scenario);
      close(result.depthMm, output.depth_mm, 'depth');
      close(result.btlI, output.btl_i, 'electrode turn');
      if (output.tip === null) assert.equal(result.tip, null, 'tip not placed');
      else samePoint(result.tip, output.tip as ExpectedPoint, 'tip');
      const expectedGroups: Array<[string, ExpectedPoint[] | undefined, ArrayPoint[] | undefined]> = [
        ['contacts', 'contacts' in output ? output.contacts : undefined, result.contacts],
        ['points', 'points' in output ? output.points : undefined, result.points],
        ...Object.entries('placements' in output ? output.placements as Record<string, ExpectedPoint[]> : {})
          .map(([name, rows]): [string, ExpectedPoint[], ArrayPoint[] | undefined] => [name, rows, result.placements?.[name]]),
      ];
      for (const [name, expected, actual] of expectedGroups) {
        if (!expected) { assert.equal(actual, undefined, `${name}: none`); continue; }
        assert.equal(actual?.length, expected.length, `${name}: count`);
        expected.forEach((row, index) => samePoint(actual?.[index], row, `${name} ${index + 1}`));
      }
      if ('contacts' in output) {
        assert.deepEqual(result.contacts?.map(contact => [contact.fromApex, contact.makerNumber]),
          (output.contacts as Array<{ from_apex: number; maker_number: number | null }>).map(row => [row.from_apex, row.maker_number]));
      }
      if ('reading_changes' in output) {
        for (const [name, changes] of Object.entries(output.reading_changes as Record<string, Array<number | null>>)) {
          changes.forEach((change, index) => close(result.readingChanges?.[name]?.[index], change, `${name} ${index + 1}`));
        }
      } else assert.equal(result.readingChanges, undefined);
      assert.deepEqual(result.cautions, output.cautions);
    });
  }

  it('reads every array’s positions as fit.py does: one per channel, rising, none past the marker', () => {
    assert.equal(ARRAY_TABLE.arrays.length, 20);
    for (const array of ARRAY_TABLE.arrays) {
      const channels = (array as { n_channels?: { value: number | null } }).n_channels?.value ?? null;
      const marker = array.tip_to_marker_mm?.value ?? null;
      const lists = [array.contacts_from_tip_mm?.value, ...Object.values(array.bracket_from_tip_mm?.value ?? {})].filter((list): list is readonly number[] => Boolean(list));
      for (const list of lists) {
        assert.equal(list.length, channels, `${array.id}: one position per channel`);
        list.forEach((value, index) => { if (index) assert.ok(value > list[index - 1], `${array.id}: rising`); });
        if (marker !== null) assert.ok(list.at(-1)! <= marker + 1e-9, `${array.id}: within the marker`);
      }
      if (array.estimate.available) assert.ok(scenarioDepths(array).some(([name]) => name === 'full'), `${array.id}: a full insertion`);
    }
  });

  it('fails, as fit.py raises, on a table without what an array’s mode needs, and makes up no position', () => {
    // The table shipped has all of it: every array at every depth and input.
    for (const array of ARRAY_TABLE.arrays) for (const [depth] of scenarioDepths(array)) for (const inputs of Object.keys(INPUTS) as Inputs[]) {
      assert.doesNotThrow(() => contactAngles(8.8, 6.8, array, depth, inputs), `${array.id} at ${depth}`);
    }
    const anchored = arrayById('ab_slimj')!, bracket = arrayById('medel_flex26')!;
    assert.throws(() => contactAngles(8.8, 6.8, { ...anchored, contacts_from_tip_mm: undefined }), /ab_slimj no contact positions/);
    assert.throws(() => contactAngles(8.8, 6.8, { ...anchored, contacts_from_tip_mm: { ...anchored.contacts_from_tip_mm!, value: [] } }), /no contact positions/, 'As fit.py takes an empty list.');
    assert.throws(() => contactAngles(8.8, 6.8, { ...anchored, alternative_readings: { other: { spacing_mm: 1 } } }), /no first contact for the reading other/);
    assert.throws(() => contactAngles(8.8, 6.8, { ...anchored, alternative_readings: { other: { first_from_tip_mm: 1 } } }), /no spacing for the reading other/);
    assert.throws(() => contactAngles(8.8, 6.8, { ...bracket, bracket_from_tip_mm: undefined }), /medel_flex26 no bracket placements/);
    const { first_at_tip: _first, ...others } = bracket.bracket_from_tip_mm!.value!;
    // Without the placement that puts the first channel at the tip, no depth leaves contacts outside.
    assert.equal(contactAngles(8.8, 6.8, { ...bracket, bracket_from_tip_mm: { ...bracket.bracket_from_tip_mm!, value: others } }, 'out_1').status, 'no_estimate');
  });
});

describe('electrode contacts on the screen', async () => {
  const { arraysByMaker, borrowedNote, depthName, electrodeRows, NO_ESTIMATE_REASONS, positionSources } = await import('../src/ui/electrodeReading');
  const { translate } = await import('../src/i18n');
  const ok = (id: string, depth = 'full') => {
    const result = contactAngles(9.08, 7.28, arrayById(id)!, depth, 'hand');
    assert.equal(result.status, 'ok', id);
    return result;
  };

  it('lists the arrays by maker in the table’s order', () => {
    const groups = arraysByMaker();
    assert.deepEqual(groups.map(([maker]) => maker), ['MED-EL', 'Cochlear', 'Advanced Bionics', 'Oticon Medical']);
    assert.deepEqual(groups.flatMap(([, list]) => list.map(item => item.id)), ARRAY_TABLE.arrays.map(item => item.id));
  });

  it('gives each array with no estimate its table’s reason, in English word for word and in Turkish', () => {
    for (const array of ARRAY_TABLE.arrays.filter(item => !item.estimate.available)) {
      const key = NO_ESTIMATE_REASONS[array.id];
      assert.ok(key, array.id);
      assert.equal(translate('en', key), array.estimate.reason);
      assert.notEqual(translate('tr', key), array.estimate.reason, `${array.id} in Turkish`);
    }
  });

  it('names the depths and lays out the rows of each mode: the tip first, then from the apex', () => {
    assert.deepEqual(depthName('full', 23), { key: 'electrode.depthFull', params: { mm: 23 } });
    assert.deepEqual(depthName('marker:20 mm', 20), { key: 'electrode.depthMarker', params: { label: '20 mm' } });
    assert.deepEqual(depthName('out_1', 21.7), { key: 'electrode.depthOutOne', params: {} });
    assert.deepEqual(depthName('out_3', 18), { key: 'electrode.depthOut', params: { count: 3 } });
    const slimj = ok('ab_slimj'), rows = electrodeRows(slimj);
    assert.equal(rows.length, 17);
    assert.deepEqual(rows.slice(0, 3).map(row => [row.key, row.label.key, row.label.params?.number]), [['tip', 'electrode.tip', undefined], ['contact-1', 'electrode.apex', 1], ['contact-2', 'electrode.contact', 2]]);
    const flex = ok('medel_flex26'), bracket = electrodeRows(flex)[1].value(flex);
    assert.ok(bracket && 'bracket' in bracket);
    assert.ok(bracket.bracket[0].degrees! < bracket.bracket[1].degrees!, 'Last channel at the marker lies less deep than first channel at the tip.');
    // FLEX28's first channel is placed from a clinical paper (Mertens 2020), so it is anchored, contact by contact.
    const flex28 = ok('medel_flex28');
    assert.equal(flex28.mode, 'anchored');
    assert.ok(flex28.cautions.includes('anchor_not_from_maker'));
    const outside = ok('medel_flex26', 'out_1');
    assert.deepEqual(electrodeRows(outside)[0].value(outside), { unplaced: true }, 'With contacts outside, a FLEX tip is not placed.');
    const straight = ok('cochlear_slim_straight', 'marker:20 mm'), tipOnly = electrodeRows(straight);
    assert.deepEqual(tipOnly.map(row => [row.key, row.label.key, row.label.params?.mm]), [['tip', 'electrode.tip', undefined], ['point-0', 'electrode.lastContact', 19.1]]);
  });

  it('says how far a borrowed formula’s apical contact moves, or that it cannot be computed, never 0°', () => {
    const apical = (a: number) => {
      const result = contactAngles(a, a, arrayById('medel_standard')!, 'full', 'hand');
      assert.equal(result.status, 'ok');
      return result.contacts![0].radiusChange!;
    };
    const usual = borrowedNote('Standard', apical(9));
    assert.equal(usual.key, 'electrode.borrowed');
    assert.ok(typeof usual.params.tip === 'number' && typeof usual.params.base === 'number');
    // Its 0.65 mm base radius needs A and B above 1.3 mm; the estimate itself needs them above 0.7 mm.
    const small = apical(1.2);
    assert.equal(small.base, null);
    assert.equal(typeof small.tip, 'number');
    assert.deepEqual(borrowedNote('Standard', small), { key: 'electrode.borrowedNoChange', params: { name: 'Standard' } });
  });

  it('names where each array’s contact positions come from', () => {
    assert.equal(positionSources(arrayById('medel_flex26')!), 'Mi1250 SYNCHRONY 2 Surgical Guide, AW38204_9.0 (English)');
    assert.match(positionSources(arrayById('medel_flex28')!), /^Mertens G, et al\. Prediction of the cochlear implant electrode insertion depth.*; Mi1250 SYNCHRONY 2 Surgical Guide/);
    assert.match(positionSources(arrayById('medel_standard')!), /Summary of Safety and Effectiveness Data.*; Mi1250 SYNCHRONY 2 Surgical Guide|Mi1250 SYNCHRONY 2 Surgical Guide.*; Summary of Safety/);
    assert.equal(positionSources(arrayById('cochlear_slim_straight')!), 'FUN1142 ISS12 NOV22, Cochlear implant electrode comparison (all makers\' arrays on one linear depth scale)');
  });
});
