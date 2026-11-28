import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-expect-error The bench's plain JavaScript modules have no type declarations.
import { buildReport, buildWeasisArg, scoreTrial, VIEWERS_LOCK } from '../tools/windows-bench/bench.mjs';

describe('windows desktop benchmark harness', () => {
  it('pins Weasis MSI metadata with a valid 64-hex SHA-256 digest', () => {
    const weasis = VIEWERS_LOCK.viewers.find((v: { name: string }) => v.name === 'weasis');
    assert.ok(weasis);
    assert.match(weasis.source.sha256, /^[0-9a-f]{64}$/);
    assert.ok(weasis.source.size > 10_000_000);
    assert.ok(weasis.source.url.startsWith('https://github.com/nroduit/Weasis/releases/download/'));
  });

  it('builds a URL-encoded Weasis launch URI with forward slashes and disclaimer suppression', () => {
    const arg = buildWeasisArg('C:\\Users\\runner\\studies\\ct-300');
    assert.ok(arg.startsWith('weasis://?'));
    const decoded = decodeURIComponent(arg.slice('weasis://?'.length));
    assert.ok(decoded.includes('$weasis:config'));
    assert.ok(decoded.includes('pro="weasis.accept.disclaimer true"'));
    assert.ok(decoded.includes('pro="weasis.show.disclaimer false"'));
    assert.ok(decoded.includes('$dicom:get -l "C:/Users/runner/studies/ct-300"'));
  });

  it('scores raw WinBench frames for open, paging, and window/level metrics', () => {
    const frames: Array<Record<string, unknown>> = [];
    // Open frame at 450 ms, slice 0
    frames.push({ ts: 450, width: 1024, height: 768, index: 0, unit: 12, x: 200, y: 300, bandWidth: 288, grey: 120 });
    // Calibration: 5 steps of 1 slice each
    const marks: Record<string, number> = { 'bench:drop': 0 };
    for (let i = 0; i < 5; i++) {
      marks[`bench:calibrate:${i}`] = 1000 + i * 250;
      frames.push({ ts: 1000 + i * 250, width: 1024, height: 768, index: i, unit: 12, x: 200, y: 300, bandWidth: 288, grey: 120 });
      frames.push({ ts: 1120 + i * 250, width: 1024, height: 768, index: i + 1, unit: 12, x: 200, y: 300, bandWidth: 288, grey: 120 });
    }
    marks['bench:calibrate:end'] = 2250;

    // 30/s burst: 45 notches over 1500 ms advancing 45 slices
    marks['bench:page30:start'] = 2500;
    for (let i = 1; i <= 45; i++) {
      frames.push({ ts: 2500 + i * 33, width: 1024, height: 768, index: 5 + i, unit: 12, x: 200, y: 300, bandWidth: 288, grey: 120 });
    }
    marks['bench:page30:end'] = 4000;
    marks['bench:page30:settled'] = 5500;

    // W/L drag over 1000 ms with 30 distinct tissue grey levels
    marks['bench:wl:start'] = 6000;
    for (let i = 1; i <= 30; i++) {
      frames.push({ ts: 6000 + i * 33, width: 1024, height: 768, index: 50, unit: 12, x: 200, y: 300, bandWidth: 288, grey: 120 + i });
    }
    marks['bench:wl:end'] = 7000;
    marks['bench:wl:settled'] = 8000;

    const scored = scoreTrial({
      error: null,
      window: { width: 1024, height: 768, title: 'VEAcom' },
      screen: [1024, 768],
      firstImageMs: 450,
      doneMs: 1200,
      cpuSeconds: 1.45,
      peakMB: 420,
      loadedMB: 380,
      peakWorkingSetMB: 450,
      loadedWorkingSetMB: 410,
      marks,
      frames,
    }, { rates: [30], runPaging: true, runWl: true });

    assert.equal(scored.firstImageMs, 450);
    assert.equal(scored.doneMs, 1200);
    assert.equal(scored.paging?.perNotch, 1);
    assert.equal(scored.paging?.rates['30'].advanced, 45);
    assert.equal(scored.paging?.rates['30'].kept, 1);
    assert.equal(scored.wl?.changed, true);
    assert.ok((scored.wl?.updatesPerS ?? 0) >= 29);
  });

  it('pools multiple runner folders and flags missing viewers when required', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-bench-test-'));
    try {
      for (const r of [1, 2]) {
        const dir = path.join(tmp, `runner-${r}`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
          started: '2026-11-28T20:00:00Z',
          commit: 'f4c044a',
          machine: { cpu: 'Test CPU', cores: 4, ramGB: 16, os: 'win32 10.0' },
          viewers: ['veacom', 'weasis', 'veacom-aa'],
          studies: ['ct-300'],
          options: { rounds: 3, warmup: 1, rates: '30,60' },
        }));
        const rows = [
          { viewer: 'veacom', study: 'ct-300', round: 0, warmup: true, firstImageMs: 9999 },
          ...[1, 2, 3].flatMap(round => [
            { viewer: 'veacom', study: 'ct-300', round, warmup: false, firstImageMs: 400 + r * 5 + round, doneMs: 1100, cpuSeconds: 1.2, peakMB: 350, loadedMB: 320, loadedWorkingSetMB: 360 },
            { viewer: 'veacom-aa', study: 'ct-300', round, warmup: false, firstImageMs: 405 + r * 5 + round, doneMs: 1110, cpuSeconds: 1.25, peakMB: 355, loadedMB: 325, loadedWorkingSetMB: 365 },
            { viewer: 'weasis', study: 'ct-300', round, warmup: false, firstImageMs: 1400 + r * 10 + round, doneMs: 2800, cpuSeconds: 3.1, peakMB: 720, loadedMB: 650, loadedWorkingSetMB: 700 },
          ]),
        ];
        fs.writeFileSync(path.join(dir, 'results.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      }

      const report = buildReport([path.join(tmp, 'runner-1'), path.join(tmp, 'runner-2')], { requireEvery: true });
      assert.deepEqual(report.missing, []);
      assert.ok(report.markdown.includes('## Windows desktop viewer benchmark'));
      assert.ok(report.markdown.includes('| Launch to first image (ms) |'));
      assert.ok(report.markdown.includes('#### Launch to first image by runner, ct-300 (ms)'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
