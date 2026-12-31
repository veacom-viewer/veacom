const { _electron: electron } = require('playwright');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const os = require('node:os');
const { ClickBudget } = require('./click-budget.cjs');
const { ignoreOutsideInput } = require('./lib/outside-input.cjs');
const { closeDesktop } = require('./lib/close-desktop.cjs');
const { temporaryExportFolder } = require('./lib/export-folder.cjs');
const { isSoftwareRenderer } = require('./software-renderer.cjs');
const { toggleMpr } = require('./lib/mpr.cjs');
// hardware (default): a graphics driver must draw. software: the PC has no usable driver, so drawing must
// run in software and the app must say so.
const expectedRenderer = process.env.VEACOM_SMOKE_RENDERER || 'hardware';

async function main() {
  const study = path.resolve(process.argv[2]);
  const output = path.resolve(process.argv[3] || 'test-results/desktop');
  await fs.mkdir(output, { recursive: true });
  const errors = [];
  const checks = [];
  const started = performance.now();
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'veacom-smoke-'));
  const exportFolder = await temporaryExportFolder(userData);
  const packaged = process.env.VEACOM_SMOKE_EXECUTABLE;
  const restoreArgs = process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [];
  const desktop = await electron.launch({ ...(packaged ? { executablePath: packaged } : {}), args: [...(packaged ? [] : [path.resolve(__dirname, '..')]), '--study', study, ...restoreArgs], env: { ...process.env, VEACOM_USAGE_CHECK_LOCAL: '1', VEACOM_USER_DATA: userData, VEACOM_TELEMETRY_ENVIRONMENT: 'lab' }, timeout: 90_000 });
  let page;
  const screenshot = async name => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(output, name) });
  };
  const check = (name, detail) => { checks.push({ name, passed: true, detail }); console.log(`PASS ${name}`); };
  try {
    page = await desktop.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await ignoreOutsideInput(desktop);
    // Each step's actions, counted by the app's usage timings, against tools/click-budgets.json.
    const budget = new ClickBudget(page);
    await page.waitForFunction(() => window.__VEACOM_TEST__?.state().fullVolumeLoaded, undefined, { timeout: 90_000 });
    await page.locator('canvas[data-renderer]').first().waitFor({ state: 'visible' });
    const state = await page.evaluate(() => window.__VEACOM_TEST__.state());
    check('CLI study import and full decode', { elapsedMs: performance.now() - started, state });
    const renderer = await page.locator('canvas[data-renderer]').first().getAttribute('data-renderer');
    const software = isSoftwareRenderer(renderer) || await page.locator('canvas[data-renderer]').first().getAttribute('data-software-renderer') === 'true';
    if (expectedRenderer === 'software') {
      assert(software, `Expected software drawing: ${renderer}`);
      await page.getByTestId('software-rendering-notice').waitFor();
      check('Software drawing with its notice', renderer);
    } else {
      assert(!software, `Software renderer: ${renderer}`);
      check('Hardware GPU rendering', renderer);
    }
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));

    // The whole series as a video, with the export window's defaults, before anything has paged: the pane still shows
    // the slice it opened on, which is also the video's first slice (the smoke CT plays from its top slice down). The
    // export must find that slice drawn, its overlay included, without the slice changing first.
    await page.getByTestId('tool-export').click();
    await page.locator('[data-action="export-kind"][data-kind="video"]').click();
    await page.getByTestId('export-submit').click();
    await page.waitForFunction(() => document.querySelector('[data-code="export-complete"], [data-code="export-failed"], .export-error'), undefined, { timeout: 60_000 });
    assert.deepEqual(await page.locator('[data-code="export-failed"], .export-error').allTextContents(), [], 'The whole-series video exports.');
    const movies = (await fs.readdir(exportFolder)).filter(name => name.endsWith('.mp4'));
    assert.equal(movies.length, 1, 'One MP4 is written.');
    await page.locator('.export-dialog').waitFor({ state: 'detached' });
    check('A whole-series video exports with the export window\'s defaults before the pane has paged', { bytes: (await fs.stat(path.join(exportFolder, movies[0]))).size });

    // An installed department beta that finds a newer release says so in a notice (electron/updates.cjs); the status is
    // sent here as that check sends it. Don't show again hides the notice for that release, and a newer one has it again.
    const offerUpdate = version => desktop.evaluate(({ BrowserWindow }, value) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('updates:status', value);
    }, { phase: 'available', currentVersion: '0.0.1', version, message: '', sourceBuild: false, canDownload: false, canInstall: false });
    const updateNotice = page.locator('[data-testid="notice"][data-code="notice.updateAvailable"]');
    await offerUpdate('99.0.0');
    await updateNotice.getByTestId('notice-action').click();
    await updateNotice.waitFor({ state: 'detached' });
    await offerUpdate('99.0.0');
    await page.waitForTimeout(500);
    assert.equal(await updateNotice.count(), 0, 'After Don\'t show again, that release shows no notice.');
    await offerUpdate('99.0.1');
    await updateNotice.waitFor();
    assert.match(await updateNotice.innerText(), /99\.0\.1/, 'A newer release has its notice again.');
    await updateNotice.getByTestId('notice-dismiss').click();
    check('A newer release shows its notice, and Don\'t show again hides it for that release only');

    // A thick slab draws the plane the CT was acquired in as a reconstruction of the same slices. The slice it opens at
    // keeps its image's number, which on the smoke CT (numbered from the feet) is 100 / 100 at the top.
    const sliceLine = async slab => {
      await page.waitForFunction(slab => /MIP \d+ mm/.test(document.querySelector('[data-testid="image-overlay"]')?.textContent ?? '') === slab, slab);
      const text = await page.locator('[data-testid="image-overlay"]').first().textContent();
      return { number: text.match(/\d+ \/ \d+/)?.[0], location: text.match(/Loc: (-?[\d.]+)/)?.[1] };
    };
    // The slab menu's first choices: 0 off, 1 MIP.
    const chooseSlab = async item => { await page.getByTestId('tool-slab').click(); await page.locator('[role="menu"] [role="menuitemradio"]').nth(item).click(); };
    const opened = await sliceLine(false);
    assert.match(opened.number ?? '', /^\d+ \/ \d+$/);
    await chooseSlab(1);
    assert.deepEqual(await sliceLine(true), opened, 'The slab shows the slice under another number.');
    await chooseSlab(0);
    assert.deepEqual(await sliceLine(false), opened);
    check('A slice keeps its number when a thick slab draws it', opened);

    await page.evaluate(() => window.__VEACOM_TEST__.setView({ slice: Math.floor(window.__VEACOM_TEST__.state().dimensions[2] / 2) }));
    await page.waitForFunction(() => +document.querySelector('canvas[data-slice]').dataset.slice === window.__VEACOM_TEST__.state().view.slice);
    await screenshot('after-window.png');

    const canvas = page.locator('canvas[data-renderer]').first();
    // The 128-pixel phantom fills the pane several times magnified. Under a window from air to bone, each of its edges
    // ramps across the screen pixels between two stored pixels; one stored pixel per screen pixel would jump from black
    // to white. (The window applies to the interpolated values, so a narrower one makes the ramps steeper.)
    const shown = await page.evaluate(() => { const state = window.__VEACOM_TEST__.state(); return { view: state.view, width: state.displayedView.windowWidth }; });
    const showWindow = async (patch, width) => {
      await page.evaluate(patch => window.__VEACOM_TEST__.setView(patch), patch);
      await page.waitForFunction(width => window.__VEACOM_TEST__.state().displayedView.windowWidth === width, width);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await showWindow({ windowMode: 'manual', windowCenter: 100, windowWidth: 2200 }, 2200);
    const steepest = await canvas.evaluate(node => {
      const row = node.getContext('2d').getImageData(0, Math.floor(node.height / 2), node.width, 1).data;
      let largest = 0;
      for (let i = 4; i < row.length; i += 4) largest = Math.max(largest, Math.abs(row[i] - row[i - 4]));
      return largest;
    });
    await showWindow({ windowMode: shown.view.windowMode, windowCenter: shown.view.windowCenter, windowWidth: shown.view.windowWidth }, shown.width);
    assert(steepest > 0 && steepest < 128, `Neighbouring screen pixels across the phantom differ by up to ${steepest} grey levels`);
    check('A magnified acquired frame is interpolated', { steepestStep: steepest });
    const bounds = await canvas.boundingBox();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    const beforeScroll = await page.evaluate(() => window.__VEACOM_TEST__.state().view.slice);
    await budget.task('wheel-scroll', () => page.mouse.wheel(0, 120),
      { until: () => page.waitForFunction(before => window.__VEACOM_TEST__.state().view.slice !== before, beforeScroll) });
    check('Physical wheel input changes slice');
    const beforeWindow = await page.evaluate(() => window.__VEACOM_TEST__.state().view.windowWidth);
    // Another tool first, so that pressing W is a real step of the task.
    await page.evaluate(() => window.__VEACOM_TEST__.setTool('pan'));
    await page.waitForFunction(() => window.__VEACOM_TEST__.usage().some(event => event.attributes['veacom.tool'] === 'pan'));
    await budget.task('window-drag', async () => {
      await page.keyboard.press('w');
      await page.mouse.down(); await page.mouse.move(bounds.x + bounds.width / 2 + 90, bounds.y + bounds.height / 2 + 30, { steps: 8 }); await page.mouse.up();
    }, { until: () => page.waitForFunction(before => window.__VEACOM_TEST__.state().view.windowWidth !== before, beforeWindow) });
    check('Window and level drag');

    await budget.task('measure-length', async () => {
      await page.keyboard.press('l');
      await page.mouse.move(bounds.x + bounds.width * .35, bounds.y + bounds.height * .45);
      await page.mouse.down(); await page.mouse.move(bounds.x + bounds.width * .65, bounds.y + bounds.height * .5, { steps: 8 }); await page.mouse.up();
    }, { until: () => page.locator('[data-annotation-id]:not([data-annotation-id="draft"])').first().waitFor() });
    check('Length annotation renders');
    await budget.task('undo-redo', async () => {
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForFunction(() => !document.querySelector('[data-annotation-id]'));
      await page.keyboard.press('ControlOrMeta+Shift+z');
    }, { until: () => page.locator('[data-annotation-id]').first().waitFor() });
    check('Annotation undo and redo');
    await screenshot('after-measurement.png');

    // The MPR menu: the plane the CT was acquired in shows its own slices, and the other planes are reconstructions.
    const planeItems = page.locator('[role="menu"] [data-action^="plane-"]');
    await page.getByTestId('tool-mpr').click();
    assert.equal(await planeItems.count(), 3);
    assert.equal(await page.locator('[role="menu"] [data-action="toolbar-acquired-slices"]').count(), 0, 'The acquired slices have no entry of their own.');
    assert.equal(await planeItems.nth(0).getAttribute('aria-checked'), 'true', 'Axial, the plane the CT was acquired in, is the one shown.');
    await planeItems.nth(1).click();
    await page.waitForFunction(() => { const view = window.__VEACOM_TEST__.state().view; return view.mode === 'mpr' && view.plane === 'coronal'; });
    await page.getByTestId('tool-mpr').click();
    await planeItems.nth(0).click();
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().view.mode === 'source');
    check('In the MPR menu the acquired plane shows the CT\'s own slices; the others are reconstructed');

    // With a thick slab on, the acquired plane is reconstructed too, since the CT's own slices draw no slab. Choosing it
    // again in the MPR menu, or reaching it from the pane's plane name, keeps the slab on and drawn; turning the slab off
    // brings the CT's own slices back.
    const shownView = () => page.evaluate(() => { const view = window.__VEACOM_TEST__.state().view; return { mode: view.mode, plane: view.plane, slab: view.slab?.mode ?? null }; });
    const axialMip = { mode: 'mpr', plane: 'axial', slab: 'mip' };
    const slabItems = page.locator('[role="menu"] [role="menuitemradio"]');
    await page.getByTestId('tool-slab').click();
    await slabItems.nth(1).click();
    await page.waitForFunction(() => window.__VEACOM_TEST__.state().view.slab?.mode === 'mip');
    assert.deepEqual(await shownView(), axialMip);
    await page.getByTestId('tool-mpr').click();
    await planeItems.nth(0).click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await shownView(), axialMip, 'Axial chosen again in the MPR menu keeps the slab.');
    const pane = await canvas.boundingBox();
    for (const plane of ['coronal', 'sagittal', 'axial']) {
      await page.mouse.click(pane.x + 10, pane.y + pane.height - 10);
      await page.waitForFunction(plane => window.__VEACOM_TEST__.state().view.plane === plane, plane);
    }
    assert.deepEqual(await shownView(), axialMip, 'The plane name returns to axial with the slab.');
    await page.getByTestId('tool-slab').click();
    await slabItems.nth(0).click();
    await page.waitForFunction(() => { const view = window.__VEACOM_TEST__.state().view; return view.mode === 'source' && !view.slab; });
    check('A thick slab stays on and drawn when the MPR menu or the plane name returns to the acquired plane');

    // A pane draws its overlay in a box of the pane's own size, which is one unit until the pane is measured. Shown then,
    // the handles on the plane lines cover the pane in their colours: note every frame that shows such an overlay.
    await page.evaluate(() => {
      const early = window.__earlyOverlays = [];
      const watch = () => {
        for (const overlay of document.querySelectorAll('[data-testid="annotation-overlay"]')) {
          if (overlay.getAttribute('viewBox') === '0 0 1 1' && getComputedStyle(overlay).visibility !== 'hidden') early.push(overlay.dataset.plane);
        }
        if (window.__earlyOverlays === early) requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });
    await budget.task('mpr', () => toggleMpr(page), { until: () => page.waitForFunction(() => document.querySelectorAll('canvas[data-renderer]').length === 3) });
    const planes = await page.locator('canvas[data-renderer]').evaluateAll(nodes => nodes.map(node => node.dataset.plane).sort());
    assert.deepEqual(planes, ['axial', 'coronal', 'sagittal']);
    const early = await page.evaluate(() => { const seen = window.__earlyOverlays; delete window.__earlyOverlays; return seen; });
    assert.deepEqual(early, [], 'A pane showed its overlay before the pane was measured.');
    check('Three-plane MPR');
    await screenshot('after-mpr.png');

    // The MPR's lines: a line's body drags its plane, a handle turns both other planes about the pane's own normal (so
    // they stay square even where that pane is tilted), and a pane paged takes the crosshair with it, so each pane's
    // lines cross at the crosshair's gap.
    {
      const cells = page.locator('[data-testid="viewport-cell"]');
      const mprState = () => page.evaluate(() => window.__VEACOM_TEST__.state());
      const lines = async index => {
        const box = await cells.nth(index).boundingBox();
        return cells.nth(index).locator('[data-reference-plane]').evaluateAll((groups, box) => groups.map(group => ({
          id: group.getAttribute('data-reference-plane'),
          points: [...(group.querySelector('path').getAttribute('d') ?? '').matchAll(/[ML](-?[\d.]+),(-?[\d.]+)/g)].map(m => [Number(m[1]) + box.x, Number(m[2]) + box.y]),
          handles: [...group.querySelectorAll('circle')].map(c => [Number(c.getAttribute('cx')) + box.x, Number(c.getAttribute('cy')) + box.y]),
        })), box);
      };
      const crossing = (a, b) => {
        const [p, q] = [a.points[0], a.points.at(-1)], [r, s] = [b.points[0], b.points.at(-1)];
        const d1 = [q[0] - p[0], q[1] - p[1]], d2 = [s[0] - r[0], s[1] - r[1]], det = d1[0] * d2[1] - d1[1] * d2[0];
        const t = ((r[0] - p[0]) * d2[1] - (r[1] - p[1]) * d2[0]) / det;
        return [p[0] + t * d1[0], p[1] + t * d1[1]];
      };
      const drag = async (from, to) => {
        await page.mouse.move(...from); await page.mouse.down();
        for (let i = 1; i <= 10; i++) await page.mouse.move(from[0] + (to[0] - from[0]) * i / 10, from[1] + (to[1] - from[1]) * i / 10);
        await page.mouse.up(); await page.waitForTimeout(200);
      };
      const turn = async (index, degrees) => {
        const [line, other] = await lines(index), pivot = crossing(line, other), handle = line.handles[0];
        const radius = Math.hypot(handle[0] - pivot[0], handle[1] - pivot[1]), start = Math.atan2(handle[1] - pivot[1], handle[0] - pivot[0]);
        await page.mouse.move(...handle); await page.mouse.down();
        for (let i = 1; i <= 10; i++) { const angle = start + degrees * Math.PI / 180 * i / 10; await page.mouse.move(pivot[0] + radius * Math.cos(angle), pivot[1] + radius * Math.sin(angle)); }
        await page.mouse.up(); await page.waitForTimeout(200);
      };
      const unit = v => { const n = Math.hypot(...v); return v.map(x => x / n); };
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      // The pane's line, dragged 30 px across a fifth of the way along: the pane showing that plane pages, the others stay.
      const before = await mprState(), [held] = await lines(0), moved = before.panes.findIndex(pane => pane.id === held.id);
      const [p, q] = [held.points[0], held.points.at(-1)], length = Math.hypot(q[0] - p[0], q[1] - p[1]), at = [p[0] + (q[0] - p[0]) * 0.2, p[1] + (q[1] - p[1]) * 0.2];
      await drag(at, [at[0] - (q[1] - p[1]) / length * 30, at[1] + (q[0] - p[0]) / length * 30]);
      const dragged = await mprState();
      assert.deepEqual(dragged.panes.map((pane, index) => pane.slice !== before.panes[index].slice), [0, 1, 2].map(index => index === moved), 'A line dragged pages its own plane alone.');
      await turn(0, 30); await turn(1, 25);
      const turned = await mprState(), normals = turned.panes.map(pane => unit(pane.frame.normal));
      for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) assert.ok(Math.abs(dot(normals[a], normals[b])) < 0.005, `Planes ${a + 1} and ${b + 1} are no longer square.`);
      const box = await cells.nth(0).boundingBox();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(50); }
      await page.waitForTimeout(300);
      const paged = await mprState(), plane = paged.panes[0].frame;
      assert.notEqual(paged.panes[0].slice, turned.panes[0].slice, 'The wheel paged the first pane.');
      assert.ok(Math.abs(dot(unit(plane.normal), paged.crosshair.map((x, i) => x - plane.center[i]))) < 0.05, 'The crosshair stayed behind the paged plane.');
      for (let index = 0; index < 3; index++) {
        const shown = await lines(index), meet = crossing(shown[0], shown[1]);
        for (const line of shown.filter(item => item.points.length >= 4)) {
          const gap = [(line.points[1][0] + line.points[2][0]) / 2, (line.points[1][1] + line.points[2][1]) / 2];
          assert.ok(Math.hypot(gap[0] - meet[0], gap[1] - meet[1]) < 1, `Pane ${index + 1}'s gap is not where its lines cross.`);
        }
      }
      await screenshot('after-mpr-lines.png');
      check('MPR lines drag their planes, turn square from any pane, and follow paging');
    }

    const opened3d = async () => {
      await page.getByTestId('volume-view').waitFor();
      await page.getByTestId('volume-3d-canvas').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="volume-3d-canvas"]')?.dataset.renderer);
    };
    const closed3d = () => page.getByTestId('volume-view').waitFor({ state: 'detached' });
    await budget.task('open-3d', () => page.getByTestId('tool-3d').click(), { until: opened3d });
    await screenshot('after-3d.png');
    const volumeCanvas = await page.getByTestId('volume-3d-canvas').boundingBox();
    // What the view shows below its hint: the phantom's bone, whose surface is drawn redder than blue, and the bone on a cut,
    // which is grey. The background and the marker are neither. Each has its share of the pixels and its mean height, from
    // 0 at the bottom to 1 at the top.
    const volumeShown = async () => {
      const png = await page.screenshot({ clip: { x: volumeCanvas.x, y: volumeCanvas.y + volumeCanvas.height / 4, width: volumeCanvas.width, height: volumeCanvas.height * 3 / 4 } });
      return desktop.evaluate(({ nativeImage }, png) => {
        const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64')), { width, height } = image.getSize(), pixels = image.toBitmap(); // BGRA
        const surface = { count: 0, height: 0 }, cut = { count: 0, height: 0 };
        for (let at = 0; at < width * height; at++) {
          const blue = pixels[at * 4], green = pixels[at * 4 + 1], red = pixels[at * 4 + 2];
          const part = red - blue > 5 ? surface : red > 150 && Math.abs(red - green) < 3 && Math.abs(green - blue) < 3 ? cut : null;
          if (part) { part.count++; part.height += 1 - Math.floor(at / width) / height; }
        }
        const measured = ({ count, height: sum }) => ({ share: count / (width * height), height: count ? sum / count : null });
        return { surface: measured(surface), cut: measured(cut) };
      }, png.toString('base64'));
    };
    const { surface } = await volumeShown();
    assert(surface.share > 0.1, `The 3D view shows bone on ${(surface.share * 100).toFixed(1)} % of its pixels.`);
    check('3D surgical view opens', { boneShare: surface.share });
    const center = [volumeCanvas.x + volumeCanvas.width / 2, volumeCanvas.y + volumeCanvas.height / 2];
    // The point is linked both ways: a still click on the surface marks it and brings its slices up in the panes beside,
    // and a point marked in a pane shows in 3D. A drag only turns the view.
    const linkedPoint = () => page.evaluate(() => { const { crosshair, panes } = window.__VEACOM_TEST__.state(); return { crosshair, slices: panes.map(pane => pane.slice) }; });
    const markerStands = (near, [x, y]) => page.waitForFunction(({ near, x, y }) => {
      const box = document.querySelector('[data-testid="volume-linked-marker"]')?.getBoundingClientRect();
      return box && Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y) < 8 === near;
    }, { near, x, y });
    // Until the last picture of the view is on screen: the GPU may be at one frame, with one more waiting for it.
    const volumeDrawn = () => page.evaluate(async () => {
      const gl = document.querySelector('[data-testid="volume-3d-canvas"]').getContext('webgl2'), frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      for (let i = 0; i < 2; i++) {
        await frame(); await frame();
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        while (gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.UNSIGNALED) await frame();
        gl.deleteSync(sync);
      }
    });
    const unmarked = await linkedPoint();
    await page.mouse.move(...center); await page.mouse.down(); await page.mouse.move(center[0] + 40, center[1], { steps: 4 }); await page.mouse.up();
    await page.mouse.move(...center); await page.mouse.down(); await page.keyboard.down('Shift'); await page.mouse.up(); await page.keyboard.up('Shift');
    await volumeDrawn();
    assert.deepEqual(await linkedPoint(), unmarked, 'Neither turning the view nor a click that ends with Shift marks a point.');
    await budget.task('3d-pick', () => page.mouse.click(...center), { until: () => markerStands(true, center) });
    assert.notDeepEqual((await linkedPoint()).slices, unmarked.slices, 'The panes go to the slices of a point marked in 3D.');
    // A click marks what the picture on screen shows there, also when a zoom before it is not drawn yet: its frame is held.
    const beside = [center[0] - 30, center[1] + 30];
    const pointAt = async place => { await page.mouse.click(...place); return (await linkedPoint()).crosshair; };
    const zoom = (deltaY, held = false) => page.evaluate(({ deltaY, held }) => {
      const frame = window.requestAnimationFrame, waiting = [];
      if (held) window.requestAnimationFrame = run => { waiting.push(run); return -1; };
      window.__drawHeld = () => { window.requestAnimationFrame = frame; for (const run of waiting) requestAnimationFrame(run); };
      document.querySelector('[data-testid="volume-3d-canvas"]').dispatchEvent(new WheelEvent('wheel', { deltaY, cancelable: true }));
    }, { deltaY, held });
    // From its next frame on the GPU says that it is still at it, until __gpuDone.
    const holdGpu = () => page.evaluate(() => {
      const gpu = WebGL2RenderingContext.prototype, { fenceSync, getSyncParameter } = gpu;
      window.__gpuHeld = false;
      window.__gpuDone = () => Object.assign(gpu, { fenceSync, getSyncParameter });
      gpu.fenceSync = function (...args) { window.__gpuHeld = true; gpu.getSyncParameter = function () { return this.UNSIGNALED; }; return fenceSync.apply(this, args); };
    });
    const seen = await pointAt(beside);
    assert.notDeepEqual(await pointAt(center), seen, 'Another point is marked in between.');
    await volumeDrawn();
    await zoom(-300, true);
    assert.deepEqual(await pointAt(beside), seen, 'A click before the zoomed view is drawn marks the point on screen.');
    await page.evaluate(() => window.__drawHeld());
    await volumeDrawn();
    const near = await pointAt(beside);
    assert.notDeepEqual(near, seen, 'The zoomed view shows another point there.');
    await pointAt(center);
    await volumeDrawn();
    await holdGpu();
    await zoom(300);
    await page.waitForFunction(() => window.__gpuHeld);
    assert.deepEqual(await pointAt(beside), near, 'A click while the GPU is at the next view marks the point on screen.');
    await page.evaluate(() => window.__gpuDone());
    await volumeDrawn();
    await page.getByTestId('volume-mode-pick').click();
    // A held press that ends in the frame of its last move, and one right after it: all in one task, so no frame runs in between.
    const press = async (...steps) => {
      await page.evaluate(async steps => {
        const canvas = document.querySelector('[data-testid="volume-3d-canvas"]'), frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        for (const [type, clientX, clientY] of steps) {
          if (type === 'orbit') document.querySelector('[data-testid="volume-mode-orbit"]').click();
          else canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, clientY }));
        }
        await frame(); await frame();
      }, steps);
      return (await linkedPoint()).crosshair;
    };
    const dragged = [['pointerdown', ...center], ['pointermove', ...beside], ['pointerup', ...beside]];
    const ended = await press(['pointerdown', ...beside], ['pointerup', ...beside]);
    assert.deepEqual(await press(...dragged), ended, 'A held press marks the point it ends at.');
    assert.notDeepEqual(await press(...dragged, ['pointerdown', ...center]), ended, 'A press right after it marks its own point.');
    await press(['pointerup', ...center]);
    const [down, move, up] = dragged;
    assert.deepEqual(await press(down, ['pointermove', ...center], up), ended, 'A held press that ends beside its last move marks the point it ends at.');
    const pressed = await press(['pointerdown', ...center], ['pointerup', ...center]);
    assert.deepEqual(await press(down, move, ['orbit'], up), pressed, 'A held press marks nothing more once the mode has changed.');
    await page.mouse.click(...beside);
    await markerStands(true, beside);
    await page.evaluate(() => window.__VEACOM_TEST__.setTool('crosshair'));
    await page.waitForFunction(() => window.__VEACOM_TEST__.usage().some(event => event.attributes['veacom.tool'] === 'crosshair'));
    // Clear of the pane's plane lines, which a press would take hold of.
    const ctPane = await page.locator('canvas[data-renderer]').first().boundingBox();
    await page.mouse.click(ctPane.x + ctPane.width * 0.65, ctPane.y + ctPane.height * 0.62);
    await markerStands(false, beside);
    check('A point marked in 3D or in a pane shows in both');
    // Cut at the slice of the pane just clicked: one half of the volume stays, with the bone on the cut in grey. The cut goes
    // with the pane's slice and stays when a point marked in 3D pages the pane. Other half shows the rest, and a second
    // press shows the volume whole.
    const volumeShows = async (what, wanted) => {
      for (let last, end = Date.now() + 30_000; ;) {
        const shown = await volumeShown();
        // Two pictures in a row: the view may still be turning towards the cut.
        if (wanted(shown) && JSON.stringify(shown) === last) return shown;
        assert(Date.now() < end, `The 3D view does not show ${what}: ${JSON.stringify(shown)}`);
        last = JSON.stringify(shown);
        await page.waitForTimeout(100);
      }
    };
    const cutButton = page.locator('[data-action="volume-cut"]'), otherHalf = page.locator('[data-action="volume-cut-side"]');
    assert(await otherHalf.isDisabled() && await otherHalf.getAttribute('data-tooltip'), 'Without a cut there is no other half, and the button says why.');
    let first;
    await budget.task('3d-cut', () => cutButton.click(), { until: async () => { first = await volumeShows('a cut', ({ cut }) => cut.share > 0.01); } });
    await page.mouse.move(ctPane.x + ctPane.width / 2, ctPane.y + ctPane.height / 2);
    for (let i = 0; i < 15; i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(20); }
    const paged = await volumeShows('the cut at the slice paged to', ({ cut }) => cut.share > 0.01 && Math.abs(cut.height - first.cut.height) > 0.015);
    await screenshot('after-3d-cut.png');
    const [pagedTo] = (await linkedPoint()).slices;
    await page.mouse.click(...center);
    await page.waitForFunction(slice => window.__VEACOM_TEST__.state().panes[0].slice !== slice, pagedTo);
    await volumeShows('the cut where it was', ({ cut }) => cut.share > 0.01 && Math.abs(cut.height - paged.cut.height) < 0.005);
    await otherHalf.click();
    await volumeShows('the other half', ({ surface, cut }) => cut.share > 0.01 && Math.abs(surface.share - paged.surface.share) > 0.05);
    await cutButton.click();
    await volumeShows('the whole volume again', ({ surface, cut }) => surface.share > 0.1 && cut.share === 0);
    await page.getByTestId('volume-view-front').click();
    check("The 3D view is cut at the pane's slice, follows it, and shows either half");
    await budget.task('burr', async () => {
      await page.getByTestId('volume-mode-burr').click();
      await page.getByTestId('volume-burr-diameter').selectOption('8');
      await page.mouse.click(...center);
    }, { until: () => page.waitForFunction(() => Number(document.querySelector('[data-testid="volume-removed"]')?.dataset.removedVoxels) > 0) });
    await screenshot('after-burr.png');
    check('Virtual burr removes voxels');
    await budget.task('burr-undo', () => page.locator('[data-testid="volume-undo"][data-undo-count="1"]').click(),
      { until: () => page.waitForFunction(() => document.querySelector('[data-testid="volume-removed"]')?.dataset.removedVoxels === '0') });
    check('Burr undo restores the volume');
    await budget.task('close-3d', () => page.getByTestId('volume-close').click(), { until: closed3d });
    // Beside unlinked panes, a point marked in 3D brings its slice up in the active one alone, and the burr's place in none.
    const link = async linked => { await page.getByTestId('tool-link').click(); await page.waitForFunction(linked => window.__VEACOM_TEST__.state().linked === linked, linked); };
    await link(false);
    const unlinked = await linkedPoint();
    await holdGpu();
    await page.getByTestId('tool-3d').click();
    await page.waitForFunction(() => window.__gpuHeld);
    await page.getByTestId('volume-view').locator('.centered-loading').waitFor({ state: 'detached' });
    await pointAt(center);
    assert.deepEqual(await linkedPoint(), unlinked, 'A click before the first picture is on screen marks nothing.');
    await page.evaluate(() => window.__gpuDone());
    await opened3d();
    await page.getByTestId('volume-mode-burr').click();
    assert.notDeepEqual(await pointAt(beside), unlinked.crosshair, 'The linked point goes with the burr.');
    assert.deepEqual((await linkedPoint()).slices, unlinked.slices, 'The burr leaves unlinked panes on their slices.');
    await page.getByTestId('volume-mode-orbit').click();
    await pointAt(beside);
    const moved = (await linkedPoint()).slices.flatMap((slice, index) => slice === unlinked.slices[index] ? [] : [index]);
    const active = await page.locator('.viewport-cell').evaluateAll(cells => cells.findIndex(cell => cell.classList.contains('is-active')));
    assert.deepEqual(moved, [active], 'A point marked in 3D moves the active one of unlinked panes alone.');
    // The view stays whole until the cut's shaders are ready, held back here, and a click marks what the whole view shows:
    // bone in front of the slice. The cut then takes that point away, and its marker with it; the other half shows both.
    await page.evaluate(() => {
      const gpu = WebGL2RenderingContext.prototype, { getProgramParameter } = gpu, COMPLETION_STATUS_KHR = 0x91b1;
      gpu.getProgramParameter = function (program, name) { return name !== COMPLETION_STATUS_KHR && getProgramParameter.call(this, program, name); };
      window.__compiled = () => { gpu.getProgramParameter = getProgramParameter; };
    });
    const cutSlice = (await linkedPoint()).slices[active];
    await cutButton.click();
    await volumeDrawn();
    await volumeShows('the whole volume while the cut compiles', ({ surface, cut }) => surface.share > 0.1 && cut.share === 0);
    await pointAt(center);
    assert((await linkedPoint()).slices[active] < cutSlice, 'A click before the cut is drawn marks the bone on screen.');
    await markerStands(true, center);
    await page.evaluate(() => window.__compiled());
    await volumeShows('the cut once it is compiled', ({ cut }) => cut.share > 0.01);
    const marker = page.getByTestId('volume-linked-marker');
    await marker.waitFor({ state: 'detached' });
    await otherHalf.click();
    await marker.waitFor();
    await page.getByTestId('volume-close').click();
    await closed3d();
    await link(true);
    check('Beside unlinked panes a point marked in 3D moves the active one, and the burr none');
    // On a CT the assessment button opens the pre-op checklist; the MR assessment is checked by check-click-budget.cjs.
    await budget.task('checklist-open', () => page.getByTestId('tool-assessment').click(), { until: () => page.getByTestId('preop-checklist').waitFor() });
    await screenshot('after-checklist.png');
    check('Pre-op checklist opens on a CT');
    await budget.task('checklist-close', () => page.locator('[data-action="checklist-close"]').click(), { until: () => page.getByTestId('preop-checklist').waitFor({ state: 'detached' }) });

    // A fresh profile starts in Turkish; the switch changes the interface and is saved for the next start.
    const app = page.getByTestId('veacom-app');
    assert.equal(await app.getAttribute('data-locale'), process.env.VEACOM_LOCALE || 'tr');
    assert.equal(await page.evaluate(() => document.documentElement.lang), process.env.VEACOM_LOCALE || 'tr');
    await page.getByTestId('tool-language').click();
    await page.getByTestId('language-en').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="veacom-app"]')?.dataset.locale === 'en');
    // Toolbar names are the accessible names (aria-label); the visual tooltip repeats them.
    assert.equal(await page.getByTestId('tool-3d').getAttribute('aria-label'), 'Open 3D surgical view');
    const saved = async () => { try { return JSON.parse(await fs.readFile(path.join(userData, 'preferences.json'), 'utf8')).locale; } catch { return null; } };
    for (let attempt = 0; attempt < 50 && await saved() !== 'en'; attempt++) await page.waitForTimeout(100);
    assert.equal(await saved(), 'en');
    await page.getByTestId('tool-language').click();
    await page.getByTestId('language-tr').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="veacom-app"]')?.dataset.locale === 'tr');
    assert.equal(await page.getByTestId('tool-3d').getAttribute('aria-label'), '3D cerrahi görünümü aç');
    for (let attempt = 0; attempt < 50 && await saved() !== 'tr'; attempt++) await page.waitForTimeout(100);
    assert.equal(await saved(), 'tr');
    check('Turkish by default; the language switch updates the interface and is saved');

    // Feedback stands with the language and the version at the right end of the status bar, and keeps its place while the
    // state on the left changes length.
    const feedbackBox = () => page.getByTestId('feedback-open').boundingBox();
    const feedback = await feedbackBox(), language = await page.getByTestId('tool-language').boundingBox(), cine = await page.locator('.status-play').boundingBox();
    assert(feedback.x > cine.x + cine.width, 'Feedback is to the right of the cine controls.');
    const gap = language.x - (feedback.x + feedback.width);
    assert(gap >= 0 && gap <= 16, `Feedback stands just before the language: ${gap} px between them.`);
    const stateText = await page.evaluate(() => { const status = document.querySelector('[data-testid="status-text"]'), text = status.textContent; status.textContent = `${text} ${text} ${text}`; return text; });
    const withLongerState = await feedbackBox();
    await page.evaluate(text => { document.querySelector('[data-testid="status-text"]').textContent = text; }, stateText);
    assert.equal(withLongerState.x, feedback.x, 'A longer state text leaves Feedback where it is.');
    check('Feedback stands with the language at the right end of the status bar and keeps its place');

    // Usage timings: a fresh profile is asked once (a strip, not a modal); the answer is saved, and the
    // settings switch turns sharing on and off (off deletes the local copy).
    const preferences = async () => { try { return JSON.parse(await fs.readFile(path.join(userData, 'preferences.json'), 'utf8')); } catch { return {}; } };
    const waitPreference = async value => { for (let attempt = 0; attempt < 50 && (await preferences()).usageConsent !== value; attempt++) await page.waitForTimeout(100); assert.equal((await preferences()).usageConsent, value); };
    if (!process.env.VEACOM_TELEMETRY_CONSENT) {
      await page.getByTestId('usage-consent').waitFor();
      await budget.task('usage-consent-answer', () => page.getByTestId('usage-consent-decline').click(), { until: () => page.getByTestId('usage-consent').waitFor({ state: 'detached' }) });
      await waitPreference('denied');
      if (!await page.getByTestId('inspector-tab-display').isVisible()) await page.getByTestId('tool-inspector').click();
      await page.getByTestId('inspector-tab-display').click();
      const sharing = page.getByTestId('usage-sharing');
      assert.equal(await sharing.isChecked(), false);
      await budget.task('usage-setting', () => sharing.click(), { until: () => waitPreference('granted') });
      await page.waitForTimeout(2500);
      await sharing.click(); await waitPreference('denied');
      await fs.access(path.join(userData, 'usage')).then(() => { throw new Error('The local usage copy was kept after sharing was turned off.'); }, () => {});
      await page.getByTestId('tool-inspector').click();
      check('Usage timings consent: asked once, saved, and switched off in settings');
    }

    // 3D shows the active pane's volume while the toolbar and the series list wait. Closing the only pane beside it
    // closes 3D too: the toolbar answers again and the series opens back into the pane from the list. A pane closed in
    // MPR brings back the pane MPR came from instead, so the step leaves MPR first.
    if (await page.locator('canvas[data-renderer]').count() > 1) {
      await toggleMpr(page);
      await page.waitForFunction(() => document.querySelectorAll('canvas[data-renderer]').length === 1);
    }
    const seriesBeside3d = (await page.evaluate(() => window.__VEACOM_TEST__.state())).activeSeriesId;
    // An empty pane beside 3D closes at its button and leaves 3D open: pressing the button makes that pane active first.
    await page.getByTestId('tool-layout').click();
    await page.locator('[data-layout="1x2"]').click();
    const loadedPane = page.locator(`[data-testid="viewport-cell"][data-series-id="${seriesBeside3d}"]`);
    const emptyPane = page.locator('[data-testid="viewport-cell"][data-series-id=""]');
    await emptyPane.waitFor();
    await loadedPane.locator('.viewport-header').click();
    await page.getByTestId('tool-3d').click();
    await page.getByTestId('volume-view').waitFor();
    await emptyPane.getByTestId('viewport-close').click();
    await emptyPane.waitFor({ state: 'detached' });
    await page.getByTestId('volume-view').waitFor();
    check('Closing an empty pane beside 3D leaves 3D open');
    await page.getByTestId('viewport-close').click();
    await page.getByTestId('volume-view').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.workspace.beside-3d, .toolbar-region[inert], .series-browser-slot[inert]').count(), 0, 'Nothing waits for a 3D view that has closed.');
    await page.getByTestId('tool-open').click();
    await page.locator('[data-testid="tool-open"][aria-expanded="true"]').waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.getByTestId(`series-${seriesBeside3d}`).click();
    await page.waitForFunction(id => { const state = window.__VEACOM_TEST__.state(); return state.activeSeriesId === id && state.fullVolumeLoaded; }, seriesBeside3d);
    check('Closing the pane beside 3D closes 3D; the toolbar and the series list answer again');
    // Two panes of one series. A point marked in 3D pages the active one and leaves the cut where it was. The cut goes to
    // the other pane's slice when that pane is made active, also when both are on the same slice by then.
    await page.getByTestId('tool-layout').click();
    await page.locator('[data-layout="1x2"]').click();
    await emptyPane.locator('.viewport-header').click();
    await page.getByTestId(`series-${seriesBeside3d}`).click();
    await emptyPane.waitFor({ state: 'detached' });
    const activate = index => page.getByTestId('viewport-cell').nth(index).locator('.viewport-header').click();
    const pageTo = slice => page.evaluate(slice => window.__VEACOM_TEST__.setView({ slice }), slice);
    await link(false);
    await activate(0);
    const cutFrom = unlinked.slices[active];
    await pageTo(cutFrom);
    await page.getByTestId('tool-3d').click();
    await opened3d();
    await cutButton.click();
    const cutThere = await volumeShows('the cut at the first pane', ({ cut }) => cut.share > 0.01);
    await pointAt(center);
    const [marked] = (await linkedPoint()).slices;
    assert.notEqual(marked, cutFrom, 'The point marked is off the cut.');
    await activate(1);
    await pageTo(marked);
    await activate(0);
    await pageTo(cutFrom);
    await volumeShows('the cut back at the first pane', ({ cut }) => Math.abs(cut.height - cutThere.cut.height) < 0.005);
    await pointAt(center);
    assert.deepEqual((await linkedPoint()).slices, [marked, marked], 'Both panes are on the slice of the point.');
    await volumeShows('the cut where it was', ({ cut }) => Math.abs(cut.height - cutThere.cut.height) < 0.005);
    await activate(1);
    await volumeShows('the cut at the other pane', ({ cut }) => cut.share > 0.01 && Math.abs(cut.height - cutThere.cut.height) > 0.015);
    await page.getByTestId('volume-close').click();
    await closed3d();
    await link(true);
    check('The cut goes to the pane made active');
    budget.assert();
    check('Click budgets', budget.results);
    const gpu = await desktop.evaluate(async ({ app }) => ({ features: app.getGPUFeatureStatus(), info: await app.getGPUInfo('basic'), metrics: app.getAppMetrics() }));
    if (expectedRenderer !== 'software') {
      assert.equal(await page.getByTestId('software-rendering-notice').count(), 0, 'Software-drawing notice shown with a graphics driver');
      check('No software-drawing notice', gpu.features.webgl);
    }
    assert.deepEqual(errors, [], `Renderer errors: ${errors.join('; ')}`);
    check('No renderer errors');
    await fs.writeFile(path.join(output, 'desktop-smoke.json'), JSON.stringify({ passed: true, expectedRenderer, checks, errors, gpu, study, platform: process.platform }, null, 2));
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    await fs.writeFile(path.join(output, 'desktop-smoke.json'), JSON.stringify({ passed: false, expectedRenderer, error: error.stack, checks, errors, study }, null, 2));
    throw error;
  } finally { await closeDesktop(desktop); await fs.rm(userData, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
