// Desktop check of the cochlear view (research) on the synthetic temporal-bone CT of
// tools/fixtures/make-temporal-study.mjs. The display panel's Research switch is off by default, and while it is off the
// temporal-bone checklist has no cochlea rows and the slab menu no 1 mm. Ticked, it says once that the feature is not for
// clinical use, shows the rows at once, and stays on after a restart. Then the three-plane MPR opens on the cochlea's
// axis; two Shift-snapped handle drags turn the coronal plane into the plane of the basal turn; the slab menu gives it a
// 1 mm MinIP; A and B are measured from the checklist by clicking the outer wall where the fixture's manifest puts it;
// and the readout under them gives the estimates the manifest computed independently. Screenshots in English and Turkish.
// Then: a line whose two points are moved onto each other says Unavailable in its cell and does not count as measured.
// "Copied" holds only while Copy would give the copied text, so it goes with the language and with the switch.
// Turning the feature off ends a caliper under way for one of its rows.
// Then the 3D view offers the research inner-ear model only with the switch on. The check keeps the model's download
// from arriving, so it never fetches or runs the model: Cancel must stop the first download in the main process, and the
// panel must then say, in English and Turkish, that the download failed and why. The CT holds one
// temporal bone, so the ear finder, which looks for both ears on wider CTs, is never asked for. The Research
// section offers the example ears, and their pane says their files are not on this computer. A synthetic ear file
// written into the profile is read, its pane naming its values, structures and overlap scores, and one with a value out of range is
// refused with the reason, in English and Turkish. At six window sizes a laptop really gives the app, in English and Turkish, nothing
// in the 3D view or the example ears' pane runs past its pane or the window, the status bar shows, the inner-ear panel
// sits beside the scene where the two share 660 px (under it with the region editor open), and the scene keeps its
// least size. The model's run and the real ears' anatomy are not checked here. The panel holds only the failed download, so
// what it holds with a result (A, B, the wall and the switches in view, the five angle marks in the scene) is checked by
// hand with the model (docs/cochlear-view.md).
// Last, with the feature on again, the checklist opens at the cochlea rows, the last of its list, also in a view too low
// to show the whole list, and the bar under the list shows Cochlea A. A CT whose descriptions name no checklist (the
// smoke CT of tools/fixtures/make-smoke-study.mjs) starts on the temporal-bone list; ticking the switch turns it there
// and ends a caliper under way for a sinus row.
// usage: node tools/check-cochlear-view.cjs TEMPORAL_STUDY [OUTPUT_DIR]
const { _electron: electron } = require('playwright');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const os = require('node:os');
const { ignoreOutsideInput } = require('./lib/outside-input.cjs');
const { closeDesktop } = require('./lib/close-desktop.cjs');
const { toggleMpr } = require('./lib/mpr.cjs');
const { layoutProblems, scenePanelProblems } = require('./lib/layout-edges.cjs');
const privileged = require('./privileged-imaging.cjs');

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => a.map((value, i) => value - b[i]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => { const size = Math.hypot(...a); return a.map(value => value / size); };
/** Degrees between two plane normals, whichever way each points. */
const tilt = (a, b) => Math.acos(Math.min(1, Math.abs(dot(unit(a), unit(b))))) * 180 / Math.PI;
/** The window sizes the layout is checked at, the ones a window really has on a laptop (the screen less the menu bar and
 * Dock: 1280 × 800, 1352 × 878, 1440 × 900 and 1512 × 982 screens, a 1680 × 1050 one as the window opens and filled),
 * each with the least the scene's shorter side may be there, in px. */
const LAYOUT_SIZES = [[1280, 686, 340], [1352, 764, 400], [1440, 786, 440], [1500, 868, 480], [1500, 936, 480], [1680, 936, 480]];
/** A synthetic ear in the example ears' format (the ear of tests/exampleEar.test.ts): two tetrahedra for nerves and a
 * recess line, no real ear's mesh. */
function syntheticEar(change = {}) {
  const tetra = x => ({ vertices_mm: [x, 0, 0, x + 1, 0, 0, x, 1, 0, x, 0, 1], triangles: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3] });
  return {
    format: 'veacom-cochlea-anatomy-example/1', ear: 'GAMMA', side: 'L', cochlea: { A_mm: 8.8, B_mm: 7.4, first_turn_length_mm: 23.2 },
    facial_recess_line: { target_mm: [0, 0, 0], entry_mm: [0, 0, -18], drill_diameter_mm: 1.8, centre_line_distance_mm: { facial_nerve: 1.47, chorda_tympani: 1.4 },
      closest_points_mm: { facial_nerve: { on_line: [0, 0, -5], on_structure: [1.47, 0, -5] } } },
    structures: [
      { id: 'facial_nerve', label: 'Facial nerve', group: 'nerve', shown_at_start: true, certainty: 'solid', dice_this_ear: 0.66, dice_median_7_bones: 0.68, solid_triangle_count: 3, has_gaps: true, ...tetra(2) },
      { id: 'chorda_tympani', label: 'Chorda tympani', group: 'nerve', shown_at_start: true, certainty: 'less_certain', dice_this_ear: 0.53, dice_median_7_bones: 0.4, ...tetra(-3) },
    ],
    ...change,
  };
}
/** A line's screen angle folded to (-90°, 90°]: a line has no direction. */
const fold = degrees => { const turned = ((degrees + 90) % 180 + 180) % 180 - 90; return turned === -90 ? 90 : turned; };

async function main() {
  const study = path.resolve(process.argv[2]);
  const output = path.resolve(process.argv[3] || 'test-results/cochlear-view');
  const manifest = JSON.parse(await fs.readFile(path.join(study, 'manifest.json'), 'utf8'));
  assert.equal(manifest.generator, 'veacom-temporal-v1', 'Run on the study made by tools/fixtures/make-temporal-study.mjs.');
  const { cochlea, expected } = manifest;
  await fs.mkdir(output, { recursive: true });
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'veacom-cochlear-view-'));
  const errors = [], checks = [];
  let desktop, page;
  const check = (name, detail) => { checks.push({ name, detail }); console.log(`PASS ${name}`); };
  /** Starts VEAcom on this check's own profile, which keeps its settings from one start to the next. */
  const launch = async () => {
    desktop = await electron.launch({ args: [path.resolve(__dirname, '..')], timeout: 90_000,
      env: { ...process.env, VEACOM_USER_DATA: userData, VEACOM_LOCALE: 'en', VEACOM_TELEMETRY_CONSENT: 'denied', VEACOM_USAGE_CHECK_LOCAL: '1', VEACOM_TEST_MODE: '1', VEACOM_COCHLEA_MODEL_DIR: '', VEACOM_EXAMPLE_EAR_DIR: '' } });
    page = await desktop.firstWindow();
    await ignoreOutsideInput(desktop);
    // The copy goes to a clipboard in memory, so the check neither reads nor changes the machine's own.
    await desktop.evaluate(({ clipboard }) => {
      const memory = { text: '' };
      clipboard.writeText = text => { memory.text = String(text); };
      clipboard.readText = () => memory.text;
    });
    // The models' downloads never arrive (electron/model-files.cjs looks fetch up when it downloads): while holdModels is
    // set each waits, as a slow one would, until the app stops it, and after that each fails as it would offline. The
    // check fetches no model and runs none.
    await desktop.evaluate(() => {
      const real = globalThis.fetch;
      globalThis.askedModels = []; globalThis.stoppedModels = 0; globalThis.holdModels = true;
      globalThis.fetch = (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith('https://viewer.veacom.app/models/')) return real(input, init);
        globalThis.askedModels.push(url);
        if (!globalThis.holdModels) return Promise.reject(new Error('offline in this check'));
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => { globalThis.stoppedModels++; reject(init.signal.reason); }, { once: true }));
      };
    });
    // The page's own size, not the window's: a window larger than the screen would run past it.
    await page.setViewportSize({ width: 1680, height: 1000 });
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  };
  try {
    await launch();
    const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const state = () => page.evaluate(() => window.__VEACOM_TEST__.state());
    const open = async () => {
      await page.waitForFunction(() => window.__VEACOM_TEST__);
      await privileged.importPaths(desktop, page, [study]);
      await page.waitForFunction(() => window.__VEACOM_TEST__?.state().fullVolumeLoaded && window.__VEACOM_TEST__.state().pendingLoads === 0, undefined, { timeout: 120_000 });
      await settled();
    };
    const checklist = () => page.getByTestId('preop-checklist');
    const cochleaRows = () => checklist().locator('[data-item="cochlea-a"], [data-item="cochlea-b"]');
    /** The list shown: named beside the title for a CT whose descriptions name it, else by the marked list button. */
    const listName = () => checklist().locator('.preop-kind-name, [data-action="checklist-kind"][aria-checked="true"]').textContent();
    const slabItems = async () => {
      await page.getByTestId('tool-slab').click();
      const items = await page.locator('[role="menu"] [role="menuitemradio"]').allTextContents();
      await page.keyboard.press('Escape');
      return items.map(text => text.trim());
    };
    /** The display panel, where the Research section's switch is. */
    const displayPanel = async () => {
      if (!await page.getByTestId('inspector-tab-display').count()) await page.getByTestId('tool-inspector').click();
      await page.getByTestId('inspector-tab-display').click();
      await page.locator('#inspector-panel-display').waitFor();
    };
    const researchSwitch = label => page.locator('#inspector-panel-display').getByLabel(label);
    const notice = () => page.getByTestId('notice');

    // Off by default: no cochlea rows in the temporal-bone checklist, no 1 mm slab, the switch unticked.
    await open();
    await page.getByTestId('tool-assessment').click();
    await checklist().waitFor();
    assert.equal(await checklist().locator('[data-action="checklist-kind"][aria-checked="true"]').textContent(), 'Temporal bone CT · before surgery');
    assert.equal(await cochleaRows().count(), 0);
    assert.equal(await page.locator('.cochlea-readout').count(), 0);
    await toggleMpr(page);
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().panes.length === 3);
    assert.ok(!(await slabItems()).includes('1 mm'), 'No 1 mm slab with the feature off.');
    await toggleMpr(page);
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().panes.length === 1);
    await displayPanel();
    const cochleaSwitch = researchSwitch('Cochlea measurement');
    assert.equal(await cochleaSwitch.isChecked(), false);
    assert.match(await page.locator('#inspector-panel-display').textContent(), /RESEARCH.*Research feature, not for clinical use\./s);
    await cochleaSwitch.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'research-switch-off-en.png') });
    check('Off by default: the Research switch unticked, no cochlea rows, no readout and no 1 mm slab');

    // Ticked, the rows join the open checklist at once, and VEAcom says once that it is not for clinical use.
    await cochleaSwitch.check();
    await cochleaRows().first().waitFor();
    assert.equal(await cochleaRows().count(), 2);
    assert.equal(await notice().textContent(), 'Cochlea measurement is on: a research feature, not for clinical use.');
    await cochleaRows().first().scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'research-switch-on-en.png') });
    await cochleaSwitch.uncheck();
    await cochleaRows().first().waitFor({ state: 'detached' });
    assert.equal(await cochleaRows().count(), 0, 'Unticked, the rows go.');
    await page.getByTestId('notice-dismiss').click();
    await cochleaSwitch.check();
    await cochleaRows().first().waitFor();
    assert.equal(await notice().count(), 1, 'Ticked again, it says so again.');
    check('The switch shows and hides the cochlea rows without a restart, and turning it on says it is not for clinical use');

    // It survives a restart, as the other workspace settings do.
    await closeDesktop(desktop);
    await launch();
    await open();
    await displayPanel();
    assert.equal(await researchSwitch('Cochlea measurement').isChecked(), true);
    assert.equal(await notice().count(), 0, 'Kept on, it does not say so again at the next start.');
    await page.getByTestId('tool-inspector').click();
    check('The switch is kept on from one start to the next');

    // The three-plane MPR opens through the grid's centre, which is on the cochlea's axis.
    await toggleMpr(page);
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().panes.length === 3);
    let now = await state();
    assert.deepEqual(now.panes.map(pane => pane.plane), ['axial', 'coronal', 'sagittal']);
    now.crosshair.forEach((value, axis) => assert.ok(Math.abs(value - cochlea.view.centre[axis]) < 1e-6, `crosshair on the axis: ${now.crosshair}`));
    const paneIndex = plane => now.panes.findIndex(pane => pane.plane === plane);
    const coronalId = now.panes[paneIndex('coronal')].id;
    const cell = index => page.locator('.viewport-cell').nth(index).locator('[data-testid="dicom-viewport"]');
    /** Where a patient point (mm) lies on screen in pane `index`, from the plane it shows (unturned, unflipped). */
    const screenOf = async (index, point) => {
      const pane = now.panes[index], frame = pane.frame, box = await cell(index).boundingBox();
      const pixels = Math.min(box.width / frame.widthMm, box.height / frame.heightMm) * pane.zoom, offset = sub(point, frame.center);
      return [box.x + box.width / 2 + pane.pan[0] + dot(offset, frame.u) * pixels, box.y + box.height / 2 + pane.pan[1] + dot(offset, frame.v) * pixels];
    };
    /** Turns the coronal plane's line in pane `index` with its handle, Shift held for 5° steps, until it runs along
     * `along` (a patient direction in that pane's plane). */
    const turnCoronal = async (index, along) => {
      now = await state();
      const pivot = await screenOf(index, now.crosshair), frame = now.panes[index].frame;
      const handles = cell(index).locator(`[data-reference-handle="${coronalId}"]`);
      const box = await handles.first().boundingBox(), start = [box.x + box.width / 2, box.y + box.height / 2];
      const wanted = Math.atan2(dot(along, frame.v), dot(along, frame.u)) * 180 / Math.PI;
      const current = Math.atan2(start[1] - pivot[1], start[0] - pivot[0]) * 180 / Math.PI;
      const turn = fold(wanted - current), reach = Math.hypot(start[0] - pivot[0], start[1] - pivot[1]);
      await page.mouse.move(...start);
      await page.keyboard.down('Shift');
      await page.mouse.down();
      for (let step = 1; step <= 15; step++) {
        const angle = (current + turn * step / 15) * Math.PI / 180;
        await page.mouse.move(pivot[0] + Math.cos(angle) * reach, pivot[1] + Math.sin(angle) * reach);
      }
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await settled();
      now = await state();
    };
    // First round the long axis, in the axial pane: the coronal plane's normal goes to the view normal's level part.
    const level = unit([cochlea.view.normal[0], cochlea.view.normal[1], 0]);
    await turnCoronal(paneIndex('axial'), cross([0, 0, 1], level));
    assert.ok(tilt(now.panes[paneIndex('coronal')].frame.normal, level) < 0.2, `coronal turned round: ${now.panes[paneIndex('coronal')].frame.normal}`);
    // Then out of the axial plane, in the sagittal pane, which now holds the axis.
    await turnCoronal(paneIndex('sagittal'), cross(now.panes[paneIndex('sagittal')].frame.normal, cochlea.view.normal));
    const coronal = now.panes[paneIndex('coronal')];
    assert.ok(tilt(coronal.frame.normal, cochlea.view.normal) < 0.2, `coronal in the basal turn: ${coronal.frame.normal}`);
    // The plane goes through the axis point, to within half a slice.
    assert.ok(Math.abs(dot(sub(cochlea.view.centre, coronal.frame.center), unit(coronal.frame.normal))) < 0.25, 'The cochlear view passes through the crosshair.');
    for (const plane of ['axial', 'sagittal']) assert.ok(Math.abs(dot(unit(now.panes[paneIndex(plane)].frame.normal), cochlea.view.normal)) < 0.01, `${plane} section square to the cochlear view`);
    check('Two Shift-snapped handle drags turn the coronal plane into the basal turn; the two sections stay square to it, through the axis',
      { coronal: coronal.oblique, axial: now.panes[paneIndex('axial')].oblique, sagittal: now.panes[paneIndex('sagittal')].oblique });

    // A 1 mm MinIP on the cochlear view, from the slab menu, and closer. A click away from the other planes' lines (a
    // press on one moves its plane), the plane's name (bottom left) and the paging edge (right) makes the pane active.
    const pane = await cell(paneIndex('coronal')).boundingBox(), pivot = await screenOf(paneIndex('coronal'), now.crosshair);
    const lines = ['axial', 'sagittal'].map(plane => {
      const along = cross(coronal.frame.normal, now.panes[paneIndex(plane)].frame.normal);
      return unit([dot(along, coronal.frame.u), dot(along, coronal.frame.v)]);
    });
    const away = ([x, y]) => Math.min(...lines.map(([dx, dy]) => Math.abs((x - pivot[0]) * dy - (y - pivot[1]) * dx)));
    const spot = [[0.15, 0.2], [0.5, 0.2], [0.7, 0.2], [0.15, 0.55], [0.7, 0.55], [0.5, 0.8], [0.7, 0.8]]
      .map(([x, y]) => [pane.x + pane.width * x, pane.y + pane.height * y]).sort((p, q) => away(q) - away(p))[0];
    await page.mouse.click(...spot);
    await page.waitForFunction(() => document.querySelector('.viewport-cell.is-active') === document.querySelectorAll('.viewport-cell')[1]);
    assert.deepEqual((await state()).view.oblique, coronal.oblique, 'The click made the cochlear view active and left it as it was.');
    assert.deepEqual((await slabItems()).filter(text => text.endsWith(' mm')).slice(0, 2), ['1 mm', '5 mm'], 'The slab menu offers 1 mm first.');
    await page.getByTestId('tool-slab').click();
    await page.locator('[role="menu"] [role="menuitemradio"]').filter({ hasText: /^MinIP$/ }).click();
    await page.getByTestId('tool-slab').click();
    await page.locator('[role="menu"] [role="menuitemradio"]').filter({ hasText: /^1 mm$/ }).click();
    await page.evaluate(() => window.__VEACOM_TEST__.setView({ zoom: 2.2 }));
    await settled();
    now = await state();
    assert.deepEqual((await state()).view.slab, { mode: 'minip', thickness: 1 });
    assert.match(await cell(paneIndex('coronal')).textContent(), /MinIP 1 mm/);
    check('The slab menu gives the cochlear view a 1 mm MinIP, named in its corner');

    // The checklist: the temporal-bone list with A and B, measured per side from their rows.
    if (!await checklist().count()) await page.getByTestId('tool-assessment').click();
    await checklist().waitFor();
    assert.equal(await checklist().locator('[data-item="cochlea-a"] .preop-choice').count(), 2, 'A has a side each, and no answers.');
    assert.equal(await checklist().locator('[data-item="cochlea-a"] [data-action="checklist-answer"]').count(), 0);
    const bar = checklist().getByTestId('checklist-detail');
    /** Where a point of the cochlear view lies on screen, to the whole pixel: a point put there twice is one point. */
    const pixelOf = async point => (await screenOf(paneIndex('coronal'), point)).map(Math.round);
    /** Measures an item's side by clicking its two points; `whole`: at whole pixels (pixelOf). */
    const measure = async (item, which, points, whole = false) => {
      await checklist().locator(`[data-item="${item}"] [data-action="checklist-select"]`).click();
      await checklist().locator(`[data-testid="checklist-detail"][data-detail-item="${item}"]`).waitFor();
      await bar.locator(`[data-detail-side="${which}"] [data-action="checklist-caliper"]`).click();
      const hint = page.getByTestId('caliper-hint');
      await hint.waitFor();
      now = await state();
      for (const [index, point] of points.entries()) {
        assert.match(await hint.textContent(), new RegExp(`\\(${index + 1}/2\\)`));
        await page.mouse.click(...await (whole ? pixelOf(point) : screenOf(paneIndex('coronal'), point)));
        await page.waitForTimeout(150);
      }
      await hint.waitFor({ state: 'detached' });
      const value = checklist().locator(`[data-item="${item}"] [data-side="${which}"] .preop-measured span`);
      await page.waitForFunction(element => element && element.textContent !== '–', await value.elementHandle());
      return Number.parseFloat(await value.textContent());
    };
    const a = await measure('cochlea-a', 'right', cochlea.a), b = await measure('cochlea-b', 'right', cochlea.b);
    assert.ok(Math.abs(a - expected.a) <= 0.05, `A ${a}, not ${expected.a}`);
    assert.ok(Math.abs(b - expected.b) <= 0.05, `B ${b}, not ${expected.b}`);
    const labels = await page.locator('[data-annotation-id] .annotation-label').allTextContents();
    assert.ok(labels.some(label => /^Cochlea A right \d+\.\d\d mm$/.test(label)) && labels.some(label => /^Cochlea B right \d+\.\d\d mm$/.test(label)), labels.join(' | '));
    check('A and B measured from their rows in the cochlear view, drawn and named on the image', { a, b, expected: { a: expected.a, b: expected.b } });

    // The readout under them: the right side estimated, the left not measured.
    const readout = page.locator('.cochlea-readout');
    const value = async (row, which) => (await readout.locator(`[data-row="${row}"] [data-side="${which}"]`).textContent()).trim();
    assert.equal(await value('angle', 'right'), '90°');
    const number = text => Number.parseFloat(text.replace('≈', ''));
    assert.ok(Math.abs(number(await value('first-turn', 'right')) - expected.firstTurn) <= 0.15, await value('first-turn', 'right'));
    assert.ok(Math.abs(number(await value('two-turns', 'right')) - expected.twoTurns) <= 0.2, await value('two-turns', 'right'));
    for (const [length, degrees] of Object.entries(expected.reach)) {
      const shown = await value(`reach-${length}`, 'right');
      assert.ok(Math.abs(number(shown) - degrees) <= 2, `${length} mm: ${shown}, not ${degrees}°`);
    }
    assert.match(await value('first-turn', 'right'), /^≈\d+\.\d mm$/, 'Each estimate is marked so, with its unit.');
    assert.equal(await value('first-turn', 'left'), '–');
    assert.match(await readout.locator('[data-row="first-turn"] th small').textContent(), /^mean absolute error 0\.12 mm$/);
    const box = page.locator('.cochlea-cautions');
    assert.match(await box.textContent(), /Schurzig 2018/);
    assert.match(await box.textContent(), /Iyaniwura 2017/);
    assert.equal(await box.locator('[data-action="warning-dismiss"]').count(), 1);
    check('The readout gives each estimate with its unit, marked as one, with its published error, and the caution box with its sources',
      { firstTurn: await value('first-turn', 'right'), twoTurns: await value('two-turns', 'right') });
    // The list's own header names the columns for the eye only. The table names them itself for a screen reader.
    for (const name of ['Right', 'Left']) assert.equal(await readout.getByRole('columnheader', { name, exact: true }).count(), 1, `The ${name} column has its name.`);
    assert.ok(await readout.locator('thead tr').evaluate(row => row.getBoundingClientRect().height) < 1, 'The header row takes no room.');
    check('The readout names its Right and Left columns for a screen reader, in a header row that takes no room');

    // A maker's array: where each contact lands on the right side, from the same A and B; the left is not measured yet.
    const arraySelect = readout.locator('.electrode-choice select').first(), depthSelect = readout.locator('.electrode-choice select').nth(1);
    const contactCell = (row, which) => readout.locator(`.electrode-contacts [data-row="${row}"] [data-side="${which}"]`);
    await arraySelect.selectOption('ab_slimj');
    await readout.locator('.electrode-contacts').waitFor();
    assert.equal(await readout.locator('.electrode-contacts tbody tr[data-row]').count(), 17, 'SlimJ: the tip and 16 contacts.');
    assert.equal(await readout.locator('.electrode-contacts [data-row="contact-1"] th').textContent(), '1 (apex)');
    for (const row of ['tip', 'contact-1', 'contact-16']) assert.match((await contactCell(row, 'right').textContent()).trim(), /^≈\d+°\d+–\d+°$/, `${row}: an estimate with its range`);
    assert.equal((await contactCell('contact-1', 'left').textContent()).trim(), '–');
    assert.match(await box.textContent(), /Contact angles: Schurzig 2018.*HiFocus SlimJ Electrode/s);
    assert.match(await box.textContent(), /the range is a lower bound/);
    assert.match(await box.textContent(), /HiFocus SlimJ: the formula was built with a MED-EL FLEX array’s radius/);
    await readout.locator('.electrode-choice').scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'electrode-slimj-en.png') });
    await depthSelect.selectOption('out_3');
    assert.match((await contactCell('contact-16', 'right').textContent()).trim(), /^(Outside the cochlea|At the round window)$/, 'Three contacts outside: the last ones read so.');
    await arraySelect.selectOption('medel_flex26');
    assert.equal(await depthSelect.inputValue(), 'full', 'A new array starts at the marker.');
    assert.match(await readout.locator('.electrode-contacts .cochlea-group th').textContent(), /MED-EL does not publish where the first channel sits behind the tip/);
    assert.match((await contactCell('channel-1', 'right').textContent()).trim(), /^≈\d+°–\d+°$/, 'FLEX: each channel at its two extremes.');
    await readout.locator('.electrode-contacts').scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'electrode-flex26-en.png') });
    await depthSelect.selectOption('out_1');
    assert.equal((await contactCell('tip', 'right').textContent()).trim(), 'Not placed', 'With a contact outside, the FLEX tip is not placed.');
    await arraySelect.selectOption('cochlear_slim_modiolar');
    assert.equal(await readout.locator('.electrode-contacts').count(), 0);
    assert.match(await readout.locator('.electrode-none').textContent(), /^No estimate for Slim Modiolar \(CI632\): pre-curved array/);
    await arraySelect.selectOption('');
    check('A maker’s array: every SlimJ contact with its range, FLEX channels at two extremes, an untipped FLEX, and no estimate for a pre-curved array');

    // The left side: A and B turned 45° in the plane, off the right side's lines, and scaled in about the axis to a
    // cochlea smaller than any normal one, so that 28 and 31.5 mm reach past the fitted 900°.
    const normal = unit(coronal.frame.normal), centre = cochlea.view.centre;
    const moved = (points, factor, degrees) => points.map(point => {
      const offset = sub(point, centre), across = cross(normal, offset), radians = degrees * Math.PI / 180;
      return centre.map((value, i) => value + factor * (offset[i] * Math.cos(radians) + across[i] * Math.sin(radians)));
    });
    await measure('cochlea-a', 'left', moved(cochlea.a, 0.68, 45));
    await measure('cochlea-b', 'left', moved(cochlea.b, 0.68, 45));
    assert.equal(await value('angle', 'left'), '90°');
    for (const length of [28, 31.5]) assert.equal(await value(`reach-${length}`, 'left'), 'Over 900°, beyond the fitted range', `${length} mm: no estimate mark past 900°`);
    for (const length of [20, 24]) assert.match(await value(`reach-${length}`, 'left'), /^≈\d+°$/);
    check('Past the fitted 900°, the readout says so in words, without the estimate mark', { left: await value('reach-24', 'left') });

    // Nothing covers the image: the checklist sits beside the panes.
    const panel = await checklist().boundingBox(), panes = await page.locator('.viewport-grid, .imaging-workspace').first().boundingBox();
    assert.ok(panel.x >= panes.x + panes.width - 1 || panel.x + panel.width <= panes.x + 1, 'The checklist lies beside the panes.');
    await checklist().locator('[data-item="cochlea-b"] [data-action="checklist-select"]').click();
    await readout.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'cochlear-view-en.png') });

    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-tr').press('Enter');
    await checklist().getByText('Ameliyat öncesi kontrol').waitFor();
    assert.match(await readout.locator('[data-row="first-turn"] th small').textContent(), /^ort\. mutlak hata 0\.12 mm$/);
    for (const name of ['Sağ', 'Sol']) assert.equal(await readout.getByRole('columnheader', { name, exact: true }).count(), 1, `The ${name} column has its name.`);
    await readout.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'cochlear-view-tr.png') });
    await displayPanel();
    const turkishSwitch = researchSwitch('Koklea ölçümü');
    assert.match(await page.locator('#inspector-panel-display').textContent(), /ARAŞTIRMA.*Araştırma özelliğidir, klinik kullanım için değildir\./s);
    await turkishSwitch.uncheck();
    await turkishSwitch.check();
    assert.equal(await notice().textContent(), 'Koklea ölçümü açık: araştırma özelliğidir, klinik kullanım için değildir.');
    await turkishSwitch.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'research-switch-on-tr.png') });
    await readout.locator('.electrode-choice select').first().selectOption('ab_slimj');
    await readout.locator('.electrode-contacts').waitFor();
    assert.equal(await readout.locator('.electrode-contacts [data-row="contact-1"] th').textContent(), '1 (apeks)');
    await readout.locator('.electrode-choice').scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'electrode-slimj-tr.png') });
    await readout.locator('.electrode-choice select').first().selectOption('');
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    await readout.waitFor();
    check('In Turkish: the rows, the readout and its caution box, the Research switch and its notice');
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-en').press('Enter');
    await checklist().getByText('Pre-operative check').waitFor();

    // A B slanted 25° from right angles to A is said beside the angle and in the box.
    await measure('cochlea-b', 'left', moved(cochlea.b, 0.68, 70));
    assert.equal(await value('angle', 'left'), '65°not square');
    assert.match(await box.textContent(), /Left: B is 65° to A, not at right angles\./);
    await readout.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'cochlear-view-not-square-en.png') });
    // A B measured three slices (about 1 mm) off A's plane gives that side no estimate, and says why.
    const slice = (await state()).view.slice;
    await page.evaluate(next => window.__VEACOM_TEST__.setView({ slice: next }), slice + 3);
    await page.waitForFunction(next => window.__VEACOM_TEST__.state().view.slice === next, slice + 3);
    await measure('cochlea-b', 'left', moved(cochlea.b, 0.68, 45));
    assert.equal(await value('angle', 'left'), '–');
    assert.equal(await value('first-turn', 'left'), 'Unavailable');
    assert.equal(await value('reach-31.5', 'left'), 'Unavailable');
    assert.match(await box.textContent(), /Left: B is not on A’s plane\. Measure both in one cochlear view\./);
    assert.match(await value('first-turn', 'right'), /^≈/, 'The right side keeps its estimate.');
    await readout.scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'cochlear-view-off-plane-en.png') });
    // Dismissed, the box goes; the words beside the values stay.
    await box.locator('[data-action="warning-dismiss"]').click();
    assert.equal(await box.count(), 0);
    assert.equal(await value('first-turn', 'left'), 'Unavailable');
    check('B slanted from A, or off its plane, is said beside the values and in the box; dismissing the box keeps the words beside them');

    // A line whose two points are moved onto each other cannot be measured. Its cell says so in a word, the count
    // leaves it out, and its label on the image says why.
    const cellOf = (item, which) => checklist().locator(`[data-item="${item}"] [data-side="${which}"] .preop-measured span`);
    const counted = async () => Number((await checklist().locator('.preop-count').textContent()).split('/')[0]);
    const leftA = moved(cochlea.a, 0.68, 45);
    await measure('cochlea-a', 'left', leftA, true);
    assert.equal(await cellOf('cochlea-a', 'left').getAttribute('class'), null, 'A measured side has no caution.');
    const measuredSides = await counted();
    const from = await pixelOf(leftA[1]), onto = await pixelOf(leftA[0]);
    await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...onto, { steps: 6 }); await page.mouse.up();
    await page.waitForFunction(element => element.textContent === 'Unavailable', await cellOf('cochlea-a', 'left').elementHandle());
    assert.equal(await cellOf('cochlea-a', 'left').getAttribute('class'), 'is-caution', 'In the caution colour, not as a side nothing was drawn on.');
    assert.equal(await counted(), measuredSides - 1, 'It does not count as measured.');
    // The label puts the name and the reason on a line each, so its words are compared without what joins them.
    const spoken = (await page.locator('[data-annotation-id] .annotation-label').allTextContents()).map(label => label.replace(/[\s·]/g, ''));
    assert.ok(spoken.includes('CochleaAUnavailable:bothpointsarethesame'), `Its label on the image says why: ${spoken.join(' | ')}`);
    assert.equal(await value('first-turn', 'left'), '–', 'The readout has nothing to estimate that side from.');
    await checklist().locator('[data-item="cochlea-a"]').scrollIntoViewIfNeeded();
    await settled();
    await page.screenshot({ path: path.join(output, 'cochlear-view-unavailable-en.png') });
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-tr').press('Enter');
    await checklist().getByText('Ameliyat öncesi kontrol').waitFor();
    assert.equal(await cellOf('cochlea-a', 'left').textContent(), 'Ölçülemedi');
    await page.screenshot({ path: path.join(output, 'cochlear-view-unavailable-tr.png') });
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-en').press('Enter');
    await checklist().getByText('Pre-operative check').waitFor();
    check('A line whose points are moved onto each other says Unavailable in its cell and does not count as measured');

    // "Copied" holds only while Copy would give the copied text: another language gives another text, and the switch
    // takes the cochlea rows out of the copy.
    const copyButton = checklist().locator('[data-action="checklist-copy"]');
    const copyLabel = async () => (await copyButton.textContent()).trim();
    const clipboardText = () => desktop.evaluate(({ clipboard }) => clipboard.readText());
    await copyButton.click();
    await copyButton.filter({ hasText: 'Copied' }).waitFor();
    assert.match(await clipboardText(), /Cochlea A: Right \d+\.\d\d mm \(.+\), Left Unavailable: both points are the same \(.+\)/, 'The copy says why a side has no value.');
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-tr').press('Enter');
    await checklist().getByText('Ameliyat öncesi kontrol').waitFor();
    assert.equal(await copyLabel(), 'Rapor için kopyala', 'In Turkish, Copy would give a Turkish text, which was not copied.');
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-en').press('Enter');
    await checklist().getByText('Pre-operative check').waitFor();
    assert.equal(await copyLabel(), 'Copied', 'In English again, Copy gives what was copied.');
    await displayPanel();
    const lateSwitch = researchSwitch('Cochlea measurement');
    await lateSwitch.uncheck();
    await cochleaRows().first().waitFor({ state: 'detached' });
    assert.equal(await copyLabel(), 'Copy for the report', 'With the cochlea rows gone, what was copied is no longer what Copy gives.');
    await copyButton.click();
    await copyButton.filter({ hasText: 'Copied' }).waitFor();
    assert.ok(!(await clipboardText()).includes('Cochlea'), 'Off, the cochlea rows are not copied.');
    await lateSwitch.check();
    await cochleaRows().first().waitFor();
    assert.equal(await copyLabel(), 'Copy for the report', 'With the rows back, neither.');
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    check('"Copied" goes when the language or the switch changes what Copy gives');

    // Turning the feature off ends a caliper under way for one of its rows: its hint goes with the rows, and the left
    // button has its tool back.
    await displayPanel();
    await checklist().locator('[data-item="cochlea-a"] [data-action="checklist-select"]').click();
    const armed = bar.locator('[data-detail-side="right"] [data-action="checklist-caliper"]');
    await armed.click();
    await page.getByTestId('caliper-hint').waitFor();
    assert.equal(await armed.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByTestId('tool-quick-window').getAttribute('aria-pressed'), 'false', 'The caliper has the left button.');
    await researchSwitch('Cochlea measurement').uncheck();
    await cochleaRows().first().waitFor({ state: 'detached' });
    await page.getByTestId('caliper-hint').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await page.getByTestId('tool-quick-window').getAttribute('aria-pressed'), 'true', 'The left button has its window tool back.');
    await researchSwitch('Cochlea measurement').check();
    await cochleaRows().first().waitFor();
    assert.equal(await armed.getAttribute('aria-pressed'), 'false', 'Turned on again, no caliper is under way.');
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    check('Turning the feature off ends a caliper under way for one of its rows');

    // The 3D view offers the research inner-ear model with the switch on. Cancel during its first download stops the
    // download in the main process and leaves no failure behind.
    const innerEarButton = page.locator('.v3d-toolbar button', { hasText: 'Inner ear' }), innerEarPanel = page.getByTestId('volume-view').locator('.anatomy-panel');
    const mainProcessHas = async (read, wanted, what) => {
      for (let tries = 0; tries < 100 && await desktop.evaluate(read) !== wanted; tries++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(await desktop.evaluate(read), wanted, what);
    };
    await page.getByTestId('tool-3d').click();
    await page.getByTestId('volume-view').waitFor();
    await innerEarButton.click();
    await mainProcessHas(() => globalThis.askedModels.length, 2, 'The first press asks for the model\'s two files.');
    assert.equal(await innerEarPanel.locator('[role="status"]').textContent(), 'Loading the research model…Cancel');
    await innerEarPanel.getByRole('button', { name: 'Cancel' }).click();
    await innerEarPanel.waitFor({ state: 'detached' });
    await mainProcessHas(() => globalThis.stoppedModels, 2, 'Cancel stops both downloads in the main process.');
    check('Cancel during the inner-ear model\'s first download stops it in the main process and shows no failure');
    // When the download fails the panel says so and why, under the research notice, and does not suggest a crop: the
    // model never ran.
    await desktop.evaluate(() => { globalThis.holdModels = false; });
    await innerEarButton.click();
    await innerEarPanel.locator('[role="alert"]').waitFor();
    assert.equal(await innerEarPanel.locator('.anatomy-notice').textContent(), 'Research only, not for clinical use');
    assert.equal(await innerEarPanel.locator('[role="alert"]').textContent(), 'The research inner-ear model could not be downloaded from viewer.veacom.app: no answer came. Check the connection and try again.');
    // This CT holds one temporal bone, 30 mm across: it goes straight to the model's own locator, without the ear finder.
    const asked = await desktop.evaluate(() => globalThis.askedModels);
    assert.ok(asked.length === 4 && asked.every(url => /\/models\/f0s0_(loc|fine)\.onnx$/.test(url)), `The check asked for ${asked.join(', ')}.`);
    await settled();
    await page.screenshot({ path: path.join(output, 'inner-ear-no-model-en.png') });
    // At each size nothing runs past its pane or the window, the status bar stays in it, the panel sits beside the scene
    // where the two share 660 px (tools/lib/layout-edges.cjs), and the scene's shorter side keeps its least size. The
    // viewport is emulated, so each size is exact on any screen; the 3D view takes 55% of it, beside the series list and
    // the panes.
    const layoutAt = async (panes, name) => {
      for (const [width, height, least] of LAYOUT_SIZES) {
        await page.setViewportSize({ width, height });
        await settled();
        assert.deepEqual([...await page.evaluate(layoutProblems, panes), ...await page.evaluate(scenePanelProblems)], [], `${name} at ${width} × ${height}`);
        const scene = await page.locator('.scene-split > .v3d-host, .scene-split > .anatomy-stage').first().boundingBox();
        assert.ok(Math.min(scene.width, scene.height) >= least, `${name} at ${width} × ${height}: the scene is ${Math.round(scene.width)} × ${Math.round(scene.height)} px, under ${least} on its shorter side`);
        await page.screenshot({ path: path.join(output, `${name}-${width}x${height}.png`) });
      }
    };
    const panes3d = ['.toolbar-region', '.series-browser', '.imaging-workspace', '.volume-view', '.app-status'];
    await layoutAt(panes3d, 'inner-ear-layout-en');
    // With the region editor open at 1280 × 686 the scene and the panel share 373 px, and the panel goes under the scene.
    await page.setViewportSize({ width: 1280, height: 686 });
    await page.locator('[data-action="volume-select"]').click();
    await settled();
    assert.deepEqual([...await page.evaluate(layoutProblems, panes3d), ...await page.evaluate(scenePanelProblems)], [], 'with the region editor at 1280 × 686');
    assert.ok(await page.evaluate(() => {
      const scene = document.querySelector('.volume-view .scene-split > .v3d-host').getBoundingClientRect();
      return document.querySelector('.volume-view .scene-split > .anatomy-panel').getBoundingClientRect().top >= scene.bottom - 1;
    }), 'The panel is under the scene with the region editor open.');
    await page.screenshot({ path: path.join(output, 'inner-ear-layout-editor-en-1280x686.png') });
    await page.locator('[data-action="volume-select"]').click();
    await page.setViewportSize({ width: 1680, height: 1000 });
    await page.getByTestId('volume-close').click();
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-tr').press('Enter');
    await page.getByTestId('tool-3d').click();
    await page.locator('.v3d-toolbar button', { hasText: 'İç kulak' }).click();
    await innerEarPanel.locator('[role="alert"]').waitFor();
    assert.equal(await innerEarPanel.locator('[role="alert"]').textContent(), 'Araştırma iç kulak modeli viewer.veacom.app adresinden indirilemedi: yanıt gelmedi. Bağlantıyı kontrol edip yeniden deneyin.');
    await settled();
    await page.screenshot({ path: path.join(output, 'inner-ear-no-model-tr.png') });
    await layoutAt(panes3d, 'inner-ear-layout-tr');
    await page.getByTestId('volume-close').click();
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-en').press('Enter');
    await displayPanel();
    // The example ears open from the Research section; without their files the pane says so, and Esc gives focus back.
    const examples = page.locator('#inspector-panel-display .research-examples');
    assert.equal((await examples.innerText()).replace(/\s+/g, ' ').trim(), 'Open example ear GAMMA, left ZETA, right');
    await examples.locator('[data-example-ear="GAMMA"]').click();
    const earPane = page.locator('.anatomy-view');
    await earPane.locator('[role="alert"]').waitFor();
    assert.equal(await earPane.locator('[role="alert"]').textContent(), 'The example ears are not on this computer.');
    assert.equal(await earPane.locator('.anatomy-notice').textContent(), 'Research preview. Not for clinical use.');
    await settled();
    await page.screenshot({ path: path.join(output, 'example-ear-no-files-en.png') });
    await layoutAt(['.toolbar-region', '.anatomy-view', '.app-status'], 'example-ear-layout-en');
    await page.keyboard.press('Escape');
    await earPane.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-example-ear') === 'GAMMA');
    // With a synthetic ear in the profile's own folder the pane draws it, and a file that fails a check is refused
    // with the reason, in English and Turkish.
    const earFolder = path.join(userData, 'example-ears'), earPanel = earPane.locator('.anatomy-panel');
    await fs.mkdir(earFolder, { recursive: true });
    await fs.writeFile(path.join(earFolder, 'ear_GAMMA.json'), JSON.stringify(syntheticEar()));
    await fs.writeFile(path.join(earFolder, 'ear_ZETA.json'), JSON.stringify(syntheticEar({ ear: 'ZETA', side: 'R', cochlea: { A_mm: -1, B_mm: 7.4, first_turn_length_mm: 23.2 } })));
    /** Esc closes the pane, and the app then gives focus back to the ear's button, a frame later. A menu opened before
     * that would lose focus to the button and close, so the next step waits for it. */
    const closeEar = async name => {
      await page.keyboard.press('Escape');
      await earPane.waitFor({ state: 'detached' });
      await page.waitForFunction(ear => document.activeElement?.getAttribute('data-example-ear') === ear, name);
    };
    const exampleEar = async (language, values, refusal) => {
      await examples.locator('[data-example-ear="GAMMA"]').click();
      await earPanel.waitFor();
      assert.deepEqual(await earPanel.locator('.v3d-inner-ear-values').first().locator('dd').allTextContents(), ['8.80 mm', '7.40 mm', '23.20 mm']);
      assert.deepEqual(await earPanel.locator('.anatomy-group .anatomy-name').allTextContents(), values);
      assert.deepEqual(await earPanel.locator('.anatomy-about tbody td').evaluateAll(cells => cells.map(cell => cell.textContent)), ['0.66', '0.68', '0.53', '0.40']);
      await settled();
      await page.screenshot({ path: path.join(output, `example-ear-synthetic-${language}.png`) });
      await layoutAt(['.toolbar-region', '.anatomy-view', '.app-status'], `example-ear-synthetic-layout-${language}`);
      await closeEar('GAMMA');
      await examples.locator('[data-example-ear="ZETA"]').click();
      await earPane.locator('[role="alert"]').waitFor();
      assert.equal(await earPane.locator('[role="alert"]').textContent(), refusal);
      assert.equal(await earPanel.count(), 0, 'A refused file draws nothing.');
      await settled();
      await page.screenshot({ path: path.join(output, `example-ear-refused-${language}.png`) });
      await closeEar('ZETA');
    };
    await exampleEar('en', ['Facial nervehas gaps', 'Chorda tympaniless certain'], 'The example ear’s file could not be read: a value is missing or out of range (cochlea.A_mm).');
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-tr').press('Enter');
    await displayPanel();
    await exampleEar('tr', ['Fasiyal sinirkesintili', 'Korda timpanidaha az kesin'], 'Örnek kulağın dosyası okunamadı: bir değer eksik ya da aralık dışında (cochlea.A_mm).');
    await page.getByTestId('tool-language').press('Enter');
    await page.getByTestId('language-en').press('Enter');
    await displayPanel();
    check('The pane of a synthetic example ear names its cochlea, structures and overlap scores; a file that fails a check is refused with the reason, in English and Turkish');
    await researchSwitch('Cochlea measurement').uncheck();
    assert.equal(await examples.count(), 0, 'No example ears with the switch off.');
    await page.getByTestId('tool-inspector').click();
    await page.getByTestId('tool-3d').click();
    await page.getByTestId('volume-view').waitFor();
    assert.equal(await innerEarButton.count(), 0, 'No inner ear with the switch off.');
    await page.getByTestId('volume-close').click();
    check('The 3D view offers the inner ear and the Research section the example ears only with the switch on; each says why it has nothing to show');
    check('At the six sizes a laptop window has, 1280 × 686 to 1680 × 936, in English and Turkish, nothing runs past its pane or the window, the status bar shows, the inner-ear panel sits beside the scene from 660 px and under it with the region editor open, and the scene keeps its least size');

    // The cochlea rows are the last of a long list. In a view too low to show the whole list, the checklist opens at
    // them while the feature is on, and turning the feature on brings them into view. The bar under the list shows
    // Cochlea A then, also when the reader had picked another row before.
    await displayPanel();
    await researchSwitch('Cochlea measurement').check();
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    await page.setViewportSize({ width: 1366, height: 768 });
    await settled();
    /** Whether both cochlea rows lie wholly inside the list's own view. */
    const rowsInView = () => cochleaRows().evaluateAll(rows => rows.length === 2 && rows.every(row => {
      const box = row.getBoundingClientRect(), view = row.closest('.preop-body').getBoundingClientRect();
      return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
    }));
    const toListTop = () => checklist().locator('.preop-body').evaluate(list => { list.scrollTop = 0; });
    if (await checklist().count()) {
      await checklist().locator('[data-action="checklist-close"]').click();
      await checklist().waitFor({ state: 'detached' });
    }
    await page.getByTestId('tool-assessment').click();
    await checklist().waitFor();
    await settled();
    assert.ok(await rowsInView(), 'Opened with the feature on, the checklist shows the cochlea rows.');
    assert.equal(await bar.getAttribute('data-detail-item'), 'cochlea-a', 'The bar under the list shows Cochlea A before a row is picked.');
    // What the expectations below rest on: with the list at its top, this view does not show the rows.
    await toListTop();
    assert.ok(!await rowsInView(), 'With the list at its top, the cochlea rows are below its view at this size.');
    await displayPanel();
    await researchSwitch('Cochlea measurement').uncheck();
    await cochleaRows().first().waitFor({ state: 'detached' });
    await toListTop();
    assert.equal(await bar.getAttribute('data-detail-item'), 'sscd', 'With the feature off, the bar shows the list\'s first row.');
    await checklist().locator('[data-item="pscd"] [data-action="checklist-select"]').click();
    assert.equal(await bar.getAttribute('data-detail-item'), 'pscd');
    await researchSwitch('Cochlea measurement').check();
    await cochleaRows().first().waitFor();
    await settled();
    assert.ok(await rowsInView(), 'Turned on, the list goes down to the cochlea rows.');
    assert.equal(await bar.getAttribute('data-detail-item'), 'cochlea-a', 'The bar goes to Cochlea A from the row picked before.');
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    check('In a view too low for the whole list the checklist opens at the cochlea rows with the feature on, and turning the feature on brings them into view');

    // A CT whose descriptions name neither checklist (the smoke CT) starts on the temporal-bone list while the feature is
    // on, at the cochlea rows. A cochlea caliper's record, the first thing kept for that study, leaves it on that list.
    if ((await state()).panes.length !== 1) {
      await toggleMpr(page);
      await page.waitForFunction(() => window.__VEACOM_TEST__.state().panes.length === 1);
    }
    const unnamed = path.join(userData, 'unnamed-study');
    execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'make-smoke-study.mjs'), unnamed]);
    await privileged.importPaths(desktop, page, [unnamed]);
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().series.some(item => item.description === 'Synthetic CI smoke CT'), undefined, { timeout: 90_000 });
    const smoke = (await state()).series.find(item => item.description === 'Synthetic CI smoke CT').id;
    if ((await state()).activeSeriesId !== smoke) await page.locator(`[data-testid="series-${smoke}"]`).click();
    await page.waitForFunction(id => window.__VEACOM_TEST__.state().activeSeriesId === id && window.__VEACOM_TEST__.state().fullVolumeLoaded, smoke, { timeout: 90_000 });
    await settled();
    assert.equal(await listName(), 'Temporal bone CT · before surgery', 'With the feature on, a CT that names no list starts on the temporal-bone list.');
    await cochleaRows().first().waitFor();
    await settled();
    assert.ok(await rowsInView(), 'Its checklist shows the cochlea rows.');
    assert.equal(await bar.getAttribute('data-detail-item'), 'cochlea-a');
    // With the feature off it is on the sinus list. Turned on while a caliper waits for its points there, the switch
    // turns the list, which takes the caliper's row away: the caliper ends and the left button has its tool back.
    const hint = page.getByTestId('caliper-hint');
    await displayPanel();
    await researchSwitch('Cochlea measurement').uncheck();
    await cochleaRows().first().waitFor({ state: 'detached' });
    assert.equal(await listName(), 'Sinus CT · before surgery', 'With the feature off, that CT is on the sinus list.');
    await checklist().locator('[data-item="keros"] [data-action="checklist-select"]').click();
    await bar.locator('[data-detail-side="right"] [data-action="checklist-caliper"]').click();
    await hint.waitFor();
    assert.equal(await page.getByTestId('tool-quick-window').getAttribute('aria-pressed'), 'false', 'The caliper has the left button.');
    await researchSwitch('Cochlea measurement').check();
    await cochleaRows().first().waitFor();
    await hint.waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await page.getByTestId('tool-quick-window').getAttribute('aria-pressed'), 'true', 'The left button has its window tool back.');
    assert.equal(await listName(), 'Temporal bone CT · before surgery');
    await settled();
    assert.ok(await rowsInView(), 'Turned on, its checklist goes down to the cochlea rows.');
    await page.getByTestId('notice-dismiss').click();
    await page.getByTestId('tool-inspector').click();
    await bar.locator('[data-detail-side="right"] [data-action="checklist-caliper"]').click();
    await hint.waitFor();
    const image = await cell(0).boundingBox();
    for (const along of [-30, 30]) {
      await page.mouse.click(image.x + image.width / 2 + along, image.y + image.height / 2);
      await page.waitForTimeout(150);
    }
    await hint.waitFor({ state: 'detached' });
    // Recorded: the row has its value, or the list turned away from it.
    await page.waitForFunction(() => {
      const value = document.querySelector('[data-testid="preop-checklist"] [data-item="cochlea-a"] [data-side="right"] .preop-measured span');
      return !value || value.textContent !== '–';
    });
    assert.equal(await listName(), 'Temporal bone CT · before surgery', 'The record leaves the study on the temporal-bone list.');
    assert.match(await cellOf('cochlea-a', 'right').textContent(), /^\d+\.\d\d mm$/, 'The measurement shows in its row.');
    // The list goes down to the rows again when the reader turns it back to the temporal bone's, and the bar to Cochlea A.
    const lists = checklist().locator('[data-action="checklist-kind"]');
    await checklist().locator('[data-item="pscd"] [data-action="checklist-select"]').click();
    await lists.filter({ hasText: 'Sinus CT' }).click();
    await cochleaRows().first().waitFor({ state: 'detached' });
    await toListTop();
    await lists.filter({ hasText: 'Temporal bone CT' }).click();
    await cochleaRows().first().waitFor();
    await settled();
    assert.ok(await rowsInView(), 'Turned back to the temporal-bone list, the checklist goes down to the cochlea rows.');
    assert.equal(await bar.getAttribute('data-detail-item'), 'cochlea-a', 'Turned back, the bar goes to Cochlea A from the row picked before.');
    check('With the feature on, a CT that names no checklist starts on the temporal-bone list, and a cochlea measurement stays in view there');
    check('Turning the feature on ends a caliper under way for a sinus row of the list it turns; the list goes down to the cochlea rows each time it turns to the temporal bone\'s');

    assert.deepEqual(errors, [], 'No page errors.');
    await fs.writeFile(path.join(output, 'cochlear-view-checks.json'), JSON.stringify({ checks, errors }, null, 2));
    console.log(`All ${checks.length} cochlear view checks passed.`);
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    await fs.writeFile(path.join(output, 'cochlear-view-checks.json'), JSON.stringify({ checks, errors, failure: String(error.stack || error) }, null, 2));
    throw error;
  } finally {
    await closeDesktop(desktop);
    await fs.rm(userData, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
