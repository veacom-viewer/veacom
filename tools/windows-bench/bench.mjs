// Windows desktop DICOM viewer benchmark comparing packaged VEAcom Electron against pinned Weasis.
// Reuses the CRC-4 slice marker studies (tools/browser-bench/make-study.mjs), screen-based metrics
// (tools/browser-bench/lib/metrics.mjs), and bootstrap statistics (tools/browser-bench/lib/stats.mjs).
//
// Usage:
//   node tools/windows-bench/bench.mjs fetch [--install] [--cache <dir>]
//   node tools/windows-bench/bench.mjs run --veacom <exe> [--base <exe>] [--viewers veacom,weasis]
//     [--aa] [--studies ct-300] [--rounds 5] [--warmup 1] [--rates 30,60,120] [--scenarios open,paging,wl] --out <dir>
//   node tools/windows-bench/bench.mjs report [--out <dir>] [--require-every-viewer] <folder...>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs as parseNodeArgs } from 'node:util';
import { makeStudy, STUDIES, studyFolder } from '../browser-bench/make-study.mjs';
import { openMetrics, pagingMetrics, perNotch, windowLevelMetrics } from '../browser-bench/lib/metrics.mjs';
import { compare, summarize } from '../browser-bench/lib/stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VIEWERS_LOCK = JSON.parse(fs.readFileSync(path.join(HERE, 'viewers.json'), 'utf8'));
const MAIN_MIN_SHARE = 0.0035;

const COMMAND_OPTIONS = {
  fetch: {
    allowPositionals: false,
    options: {
      install: { type: 'boolean', default: false },
      cache: { type: 'string' },
    },
  },
  run: {
    allowPositionals: false,
    options: {
      veacom: { type: 'string' },
      base: { type: 'string' },
      weasis: { type: 'string' },
      viewers: { type: 'string', default: 'veacom,weasis' },
      aa: { type: 'boolean', default: false },
      studies: { type: 'string', default: 'ct-300' },
      rounds: { type: 'string', default: '5' },
      warmup: { type: 'string', default: '1' },
      rates: { type: 'string', default: '30,60,120' },
      scenarios: { type: 'string', default: 'open,paging,wl' },
      seed: { type: 'string' },
      out: { type: 'string' },
    },
  },
  report: {
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      'require-every-viewer': { type: 'boolean', default: false },
    },
  },
};

export function parseCli(argv) {
  const [command, ...restArgs] = argv;
  const spec = COMMAND_OPTIONS[command];
  if (!spec) return { command: command ?? null, flags: {}, rest: restArgs };
  const { values, positionals } = parseNodeArgs({
    args: restArgs,
    options: spec.options,
    strict: true,
    allowPositionals: spec.allowPositionals,
  });
  return { command, flags: values, rest: positionals };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function shuffle(items, rand) {
  const list = [...items];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function buildWeasisArg(studyDir) {
  const posixPath = studyDir.replace(/\\/g, '/');
  const raw = `$weasis:config pro="weasis.accept.disclaimer true" pro="weasis.show.disclaimer false" pro="weasis.show.release false" $dicom:get -l "${posixPath}"`;
  return `weasis://?${encodeURIComponent(raw)}`;
}

async function fetchViewer(spec, cacheDir, install) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const msiName = path.basename(new URL(spec.source.url).pathname);
  const msiPath = path.join(cacheDir, msiName);
  let valid = false;
  if (fs.existsSync(msiPath)) {
    const size = fs.statSync(msiPath).size;
    if (size === spec.source.size && sha256File(msiPath) === spec.source.sha256) valid = true;
    else fs.rmSync(msiPath, { force: true });
  }
  if (!valid) {
    console.log(`Downloading ${spec.title} ${spec.version} from ${spec.source.url}`);
    const response = await fetch(spec.source.url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`Download failed (${response.status}): ${spec.source.url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const tmpPath = `${msiPath}.partial-${process.pid}`;
    fs.writeFileSync(tmpPath, bytes);
    const actualSha = sha256File(tmpPath);
    if (bytes.byteLength !== spec.source.size || actualSha !== spec.source.sha256) {
      fs.rmSync(tmpPath, { force: true });
      throw new Error(`Checksum mismatch for ${msiName}: got ${bytes.byteLength} bytes / ${actualSha}`);
    }
    fs.renameSync(tmpPath, msiPath);
  }
  console.log(`Verified ${msiName} (sha256 ${spec.source.sha256.slice(0, 16)}...)`);

  if (install && process.platform === 'win32') {
    if (!fs.existsSync(spec.install.executable)) {
      console.log(`Installing ${spec.title} ${spec.version} silently...`);
      execFileSync('msiexec.exe', ['/i', msiPath, '/qn', '/norestart'], { stdio: 'inherit' });
    }
    if (!fs.existsSync(spec.install.executable)) {
      throw new Error(`Expected ${spec.install.executable} after installing ${msiName}.`);
    }
    console.log(`Installed ${spec.install.executable}`);
  }
  return msiPath;
}

export function scoreTrial(raw, { rates = [30, 60, 120], runPaging = true, runWl = true } = {}) {
  if (raw.error) {
    return { error: raw.error, window: raw.window, screen: raw.screen };
  }
  const frames = raw.frames ?? [];
  const marks = raw.marks ?? {};
  const open = openMetrics(marks, frames, MAIN_MIN_SHARE);
  const firstImageMs = raw.firstImageMs ?? open.firstImageMs;
  const result = {
    window: raw.window,
    screen: raw.screen,
    firstImageMs: Number.isFinite(firstImageMs) ? Math.round(firstImageMs) : null,
    firstSlice: open.firstSlice,
    doneMs: Number.isFinite(raw.doneMs) ? Math.round(raw.doneMs) : null,
    cpuSeconds: Number.isFinite(raw.cpuSeconds) ? Number(raw.cpuSeconds.toFixed(2)) : null,
    peakMB: raw.peakMB ?? null,
    loadedMB: raw.loadedMB ?? null,
    peakWorkingSetMB: raw.peakWorkingSetMB ?? null,
    loadedWorkingSetMB: raw.loadedWorkingSetMB ?? null,
    ...(Number.isFinite(raw.captureHz) ? { captureHz: Number(raw.captureHz.toFixed(1)) } : {}),
  };

  let error = result.firstImageMs === null ? 'No slice marker was read on screen.' : null;

  if (runPaging) {
    const step = perNotch(marks, frames, MAIN_MIN_SHARE, 5);
    if (!step || step <= 0) {
      result.paging = { perNotch: step, rates: {} };
      error ??= 'The wheel did not page this viewer.';
    } else {
      const rateResults = {};
      for (const rate of rates) {
        const count = rate <= 30 ? 45 : (rate <= 60 ? 90 : 120);
        const tag = `page${rate}`;
        if (marks[`bench:${tag}:start`] === undefined) {
          rateResults[String(rate)] = { error: `Missing paging marks for ${rate}/s.` };
          error ??= `Missing paging marks for ${rate}/s.`;
        } else {
          const metrics = pagingMetrics(marks, frames, MAIN_MIN_SHARE, tag, count, step);
          rateResults[String(rate)] = metrics;
          if (metrics.error) error ??= `Paging ${rate}/s: ${metrics.error}`;
        }
      }
      result.paging = { perNotch: step, rates: rateResults };
    }
  }

  if (runWl) {
    if (marks['bench:wl:start'] === undefined) {
      error ??= 'Missing window/level drag marks.';
    } else {
      result.wl = windowLevelMetrics(marks, frames, MAIN_MIN_SHARE);
      if (!result.wl.changed) {
        error ??= 'Window/level drag did not change the displayed image.';
      }
    }
  }

  if (error) result.error = error;
  return result;
}

function findShell() {
  for (const candidate of ['pwsh', 'powershell.exe']) {
    try {
      execFileSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
      return candidate;
    } catch { /* try next */ }
  }
  throw new Error('Neither pwsh nor powershell.exe is available.');
}

function prepareProfile(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const prefs = path.join(profileDir, 'preferences.json');
  if (!fs.existsSync(prefs)) {
    fs.writeFileSync(prefs, JSON.stringify({ usageConsent: 'denied' }) + '\n');
  }
}

function clearWeasisStudyCache() {
  const cacheDir = path.join(os.homedir(), '.weasis', 'cache');
  fs.rmSync(cacheDir, { recursive: true, force: true });
}

function runOneTrial({ shell, viewerId, viewerMeta, exe, studyName, studyDir, totalSlices, round, order, outDir, rates, runPaging, runWl, machine }) {
  const shotDir = path.join(outDir, 'shots', studyName, viewerId);
  const saveShots = round === 1;
  const openShot = saveShots ? path.join(shotDir, 'open.png') : '';
  const wlShot = saveShots && runWl ? path.join(shotDir, 'wl.png') : '';
  const errorShot = path.join(shotDir, `error-r${round}.png`);
  const tmpJson = path.join(outDir, `trial-${viewerId}-${studyName}-r${round}.json`);

  let argsStr = '';
  let envKeys = '';
  let envVals = '';
  const workingDir = path.dirname(exe);

  if (viewerId === 'weasis') {
    clearWeasisStudyCache();
    argsStr = buildWeasisArg(studyDir);
  } else {
    const profileDir = path.join(outDir, 'profiles', viewerId);
    prepareProfile(profileDir);
    argsStr = `--study "${studyDir}"`;
    envKeys = 'VEACOM_USER_DATA|VEACOM_TELEMETRY_ENVIRONMENT|VEACOM_CRASH_ENVIRONMENT';
    envVals = `${profileDir}|lab|lab`;
  }

  const specJson = path.join(outDir, `spec-${viewerId}-${studyName}-r${round}.json`);
  fs.writeFileSync(specJson, JSON.stringify({
    executable: exe,
    arguments: argsStr,
    workingDir,
    envKeys,
    envVals,
    totalSlices,
    rates: rates.join(','),
    runPaging,
    runWl,
    openShot,
    wlShot,
    errorShot,
    openLimitMs: 120000,
    outJson: tmpJson,
  }));

  const psArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(HERE, 'run-trial.ps1'),
    '-SpecFile', specJson,
  ];

  let raw;
  try {
    execFileSync(shell, psArgs, { stdio: 'inherit', timeout: 240_000 });
    raw = JSON.parse(fs.readFileSync(tmpJson, 'utf8'));
  } catch (error) {
    raw = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    fs.rmSync(specJson, { force: true });
    fs.rmSync(tmpJson, { force: true });
  }

  const scored = scoreTrial(raw, { rates, runPaging, runWl });
  return {
    viewer: viewerId,
    version: viewerMeta.version ?? null,
    study: studyName,
    round,
    warmup: round <= 0,
    order,
    started: new Date().toISOString(),
    machine,
    ...scored,
  };
}

function pct(value) {
  return Number.isFinite(value) ? value * 100 : undefined;
}

export function buildReport(folders, { requireEvery = false } = {}) {
  if (!folders.length) throw new Error('At least one results folder is required.');
  const runs = folders.map(folder => JSON.parse(fs.readFileSync(path.join(folder, 'run.json'), 'utf8')));
  const lines = folders.flatMap((folder, idx) => fs.readFileSync(path.join(folder, 'results.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => ({ ...JSON.parse(line), runner: idx + 1 })));

  const counted = lines.filter(line => !line.warmup && !line.error);
  const failed = lines.filter(line => line.error);
  const viewers = [...new Set(runs.flatMap(r => r.viewers))];
  const studies = [...new Set(runs.flatMap(r => r.studies))];
  const rates = [...new Set(runs.flatMap(r => String(r.options?.rates ?? '30,60,120').split(',').map(s => s.trim()).filter(Boolean)))];

  const metrics = [
    ['firstImageMs', 'Launch to first image', 'ms', l => l.firstImageMs, true],
    ['doneMs', 'Loading done (CPU quiet)', 'ms', l => l.doneMs, true],
    ['cpuSeconds', 'CPU to load (all processes)', 's', l => l.cpuSeconds, true],
    ['peakMB', 'Peak private memory while loading', 'MB', l => l.peakMB, true],
    ['loadedMB', 'Private memory once loaded', 'MB', l => l.loadedMB, true],
    ['loadedWorkingSetMB', 'Working set once loaded', 'MB', l => l.loadedWorkingSetMB, true],
    ...rates.flatMap(rate => [
      [`slices${rate}`, `Paging ${rate}/s: slices drawn per second`, '/s', l => l.paging?.rates?.[rate]?.slicesPerS, false],
      [`kept${rate}`, `Paging ${rate}/s: notches kept`, '%', l => pct(l.paging?.rates?.[rate]?.kept), false],
      [`stall${rate}`, `Paging ${rate}/s: longest stall`, 'ms', l => l.paging?.rates?.[rate]?.longestStallMs, true],
      [`lag${rate}`, `Paging ${rate}/s: still moving after last notch`, 'ms', l => l.paging?.rates?.[rate]?.lagMs, true],
    ]),
    ['wlRate', 'Window/level: redraws per second of drag', '/s', l => l.wl?.updatesPerS, false],
    ['wlSettle', 'Window/level: settles after release', 'ms', l => l.wl?.settleMs, true],
  ];

  const values = (viewer, study, read) => counted.filter(l => l.viewer === viewer && l.study === study).map(read).filter(Number.isFinite);
  const reference = viewers.includes('veacom') ? 'veacom' : viewers[0];
  const rounds = Math.max(0, ...runs.map((_, i) => new Set(counted.filter(l => l.runner === i + 1).map(l => l.round)).size));
  const captureSummary = summarize(counted.map(l => l.captureHz).filter(Number.isFinite));

  const fmtNum = (val, unit) => {
    if (val === null || val === undefined || !Number.isFinite(val)) return '-';
    if (unit === 's') return val.toFixed(2);
    if (unit === '/s') return val.toFixed(1);
    return String(Math.round(val));
  };
  const sanitizeMd = text => String(text).replace(/\r?\n/g, ' ').replace(/\|/g, '/');

  const tables = studies.map(study => {
    const rows = metrics.map(([key, label, unit, read, lower]) => {
      const aa = viewers.includes('veacom-aa') ? compare(values('veacom-aa', study, read), values('veacom', study, read)) : null;
      const noise = aa ? Math.max(Math.abs(aa.low - 1), Math.abs(aa.high - 1)) : 0;
      const cells = viewers.map(viewer => {
        const summary = summarize(values(viewer, study, read));
        const versus = viewer === reference || viewer === 'veacom-aa' ? null : compare(values(viewer, study, read), values(reference, study, read), { noise });
        return { viewer, ...summary, versus };
      });
      const ranked = cells.filter(c => c.median !== null).sort((a, b) => (lower ? a.median - b.median : b.median - a.median));
      const best = ranked.length > 1 && ranked[0].median !== ranked[1].median ? ranked[0].viewer : null;
      return { key, label, unit, lower, cells, best, noise: aa ? noise : null };
    }).filter(row => row.cells.some(c => c.n > 0));
    return { study, rows };
  });

  const perRunner = runs.length > 1 ? studies.map(study => ({
    study,
    rows: runs.map((runInfo, idx) => ({
      runner: idx + 1,
      cpu: runInfo.machine?.cpu ?? '?',
      values: viewers.map(viewer => summarize(counted.filter(l => l.runner === idx + 1 && l.viewer === viewer && l.study === study).map(l => l.firstImageMs).filter(Number.isFinite)).median),
    })),
  })) : [];

  const md = [
    '## Windows desktop viewer benchmark',
    '',
    `${runs[0].started} · ${sanitizeMd(runs[0].machine?.cpu ?? '?')} (${runs[0].machine?.cores ?? '?'} cores, ${runs[0].machine?.ramGB ?? '?'} GB) · ${runs[0].machine?.os ?? 'win32'} · commit ${runs[0].commit ?? '?'}`,
    runs.length > 1 ? runs.map((r, i) => `runner ${i + 1}: ${sanitizeMd(r.machine?.cpu ?? '?')} (${r.machine?.cores ?? '?'} cores)`).join(' · ') : null,
    `Median over ${rounds} counted round(s)${runs.length > 1 ? ` on each of ${runs.length} runners` : ''}, with bootstrap 95% interval. Measured externally via Win32 screen capture, CRC-4 slice markers, and Job Object process-tree accounting (all child processes included).${captureSummary.median !== null ? ` Observed screen capture rate: ${captureSummary.median.toFixed(1)} Hz.` : ''}`,
    '',
  ].filter(line => line !== null);

  for (const table of tables) {
    md.push(`### ${table.study}`, '');
    md.push(`| Metric | ${viewers.join(' | ')} |`);
    md.push(`|---|${viewers.map(() => '---:').join('|')}|`);
    for (const row of table.rows) {
      const cols = row.cells.map(cell => {
        if (cell.median === null) return '-';
        const text = `${fmtNum(cell.median, row.unit)} (${fmtNum(cell.low, row.unit)}-${fmtNum(cell.high, row.unit)})`;
        return row.best === cell.viewer ? `**${text}**` : text;
      });
      md.push(`| ${row.label} (${row.unit}) | ${cols.join(' | ')} |`);
    }
    md.push('');
  }

  if (perRunner.length) {
    for (const group of perRunner) {
      md.push(`#### Launch to first image by runner, ${group.study} (ms)`, '');
      md.push(`| Runner | ${viewers.join(' | ')} |`);
      md.push(`|---|${viewers.map(() => '---:').join('|')}|`);
      for (const row of group.rows) {
        md.push(`| ${row.runner}: ${sanitizeMd(row.cpu)} | ${row.values.map(v => fmtNum(v, 'ms')).join(' | ')} |`);
      }
      md.push('');
    }
  }

  if (failed.length) {
    md.push('#### Failed trials', '');
    for (const item of failed) {
      md.push(`- runner ${item.runner}, ${item.viewer}, ${item.study}, round ${item.round}${item.warmup ? ' (warmup)' : ''}: ${sanitizeMd(item.error)}`);
    }
    md.push('');
  }

  const missing = [];
  if (requireEvery) {
    for (const study of studies) {
      for (const viewer of viewers) {
        if (!counted.some(l => l.study === study && l.viewer === viewer)) missing.push(`${viewer} on ${study}`);
      }
    }
  }
  if (missing.length) {
    md.push('#### Missing viewers', '');
    for (const item of missing) md.push(`- ${item}`);
    md.push('');
  }
  return { markdown: md.join('\n'), data: { runs, viewers, studies, tables, perRunner, failed, missing }, missing };
}

async function cmdFetch(flags) {
  const cacheDir = path.resolve(flags.cache || path.join(os.homedir(), '.cache', 'veacom-bench', 'windows'));
  const install = Boolean(flags.install);
  for (const viewer of VIEWERS_LOCK.viewers) {
    await fetchViewer(viewer, cacheDir, install);
  }
}

async function cmdRun(flags) {
  if (process.platform !== 'win32') throw new Error('The run subcommand runs on Windows.');
  if (!flags.out) throw new Error('--out <dir> is required.');
  const outDir = path.resolve(flags.out);
  if (fs.existsSync(path.join(outDir, 'run.json')) || fs.existsSync(path.join(outDir, 'results.jsonl'))) {
    throw new Error(`${outDir} already holds a run; choose a new --out folder.`);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const requestedViewers = String(flags.viewers || 'veacom,weasis').split(',').map(s => s.trim()).filter(Boolean);
  const viewerIds = [...requestedViewers];
  if (flags.aa && viewerIds.includes('veacom') && !viewerIds.includes('veacom-aa')) viewerIds.push('veacom-aa');
  if (flags.base && !viewerIds.includes('veacom-base')) viewerIds.push('veacom-base');

  const studies = String(flags.studies || 'ct-300').split(',').map(s => s.trim()).filter(Boolean);
  const rounds = Number(flags.rounds ?? 5);
  const warmup = Number(flags.warmup ?? 1);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`Invalid --rounds value: ${flags.rounds}`);
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error(`Invalid --warmup value: ${flags.warmup}`);
  const rates = String(flags.rates || '30,60,120').split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0);
  const scenarios = new Set(String(flags.scenarios || 'open,paging,wl').split(',').map(s => s.trim()).filter(Boolean));
  if (scenarios.has('paging') && !rates.length) throw new Error('Paging requires at least one positive rate in --rates.');
  const seed = flags.seed !== undefined ? Number(flags.seed) : Date.now();
  if (!Number.isFinite(seed)) throw new Error(`Invalid --seed value: ${flags.seed}`);
  const rand = mulberry32(seed);

  const weasisSpec = VIEWERS_LOCK.viewers.find(v => v.name === 'weasis');
  const executables = {
    veacom: path.resolve(String(flags.veacom || 'release-electron/win-unpacked/VEAcom Electron.exe')),
    'veacom-aa': path.resolve(String(flags.veacom || 'release-electron/win-unpacked/VEAcom Electron.exe')),
    weasis: path.resolve(String(flags.weasis || weasisSpec.install.executable)),
  };
  if (flags.base) executables['veacom-base'] = path.resolve(String(flags.base));

  for (const id of viewerIds) {
    if (!executables[id] || !fs.existsSync(executables[id])) {
      throw new Error(`Viewer executable missing for ${id}: ${executables[id] ?? '(none)'}`);
    }
  }

  const studyMap = {};
  for (const name of studies) {
    if (!STUDIES[name]) throw new Error(`Unknown study ${name}`);
    const dir = studyFolder(name);
    await makeStudy(name, dir);
    studyMap[name] = { dir, slices: STUDIES[name].slices };
  }

  const commit = (() => {
    try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); }
    catch { return 'unknown'; }
  })();
  const cpus = os.cpus();
  const machine = {
    cpu: cpus[0]?.model?.trim() ?? 'unknown',
    cores: cpus.length,
    ramGB: Math.round(os.totalmem() / (1024 ** 3)),
    os: `${os.platform()} ${os.release()}`,
  };
  const runMeta = {
    started: new Date().toISOString(),
    commit,
    machine,
    viewers: viewerIds,
    studies,
    options: { rounds, warmup, rates: rates.join(','), scenarios: [...scenarios].join(','), seed },
  };
  fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(runMeta, null, 2) + '\n');

  const shell = findShell();
  const resultsPath = path.join(outDir, 'results.jsonl');
  const startRound = warmup > 0 ? 1 - warmup : 1;

  for (const studyName of studies) {
    const { dir: studyDir, slices: totalSlices } = studyMap[studyName];
    for (let round = startRound; round <= rounds; round++) {
      const order = shuffle(viewerIds, rand);
      for (let idx = 0; idx < order.length; idx++) {
        const viewerId = order[idx];
        const viewerMeta = viewerId === 'weasis' ? weasisSpec : { version: commit };
        console.log(`[${studyName}] round ${round}/${rounds} (${round <= 0 ? 'warmup' : 'counted'}) ${idx + 1}/${order.length}: ${viewerId}`);
        const record = runOneTrial({
          shell,
          viewerId,
          viewerMeta,
          exe: executables[viewerId],
          studyName,
          studyDir,
          totalSlices,
          round,
          order: idx + 1,
          outDir,
          rates,
          runPaging: scenarios.has('paging'),
          runWl: scenarios.has('wl'),
          machine,
        });
        fs.appendFileSync(resultsPath, JSON.stringify(record) + '\n');
        if (record.error) {
          console.error(`  FAILED: ${record.error}`);
        } else {
          console.log(`  first=${record.firstImageMs}ms done=${record.doneMs}ms cpu=${record.cpuSeconds}s mem=${record.loadedMB}MB${record.captureHz ? ` cap=${record.captureHz}Hz` : ''}`);
        }
      }
    }
  }
}

function cmdReport(flags, rest) {
  const folders = (rest.length ? rest : ['.']).map(f => path.resolve(f));
  const outDir = path.resolve(flags.out ? String(flags.out) : folders[0]);
  fs.mkdirSync(outDir, { recursive: true });
  const { markdown, data, missing } = buildReport(folders, { requireEvery: Boolean(flags['require-every-viewer']) });
  fs.writeFileSync(path.join(outDir, 'report.md'), markdown + '\n');
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(data, null, 2) + '\n');
  if (outDir !== folders[0] && fs.existsSync(path.join(folders[0], 'shots'))) {
    fs.cpSync(path.join(folders[0], 'shots'), path.join(outDir, 'shots'), { recursive: true });
  }
  console.log(markdown);
  if (missing.length) {
    console.error(`Missing successful counted trials for: ${missing.join(', ')}`);
    process.exitCode = 1;
  }
}

async function main() {
  const { command, flags, rest } = parseCli(process.argv.slice(2));
  if (command === 'fetch') await cmdFetch(flags);
  else if (command === 'run') await cmdRun(flags);
  else if (command === 'report') cmdReport(flags, rest);
  else {
    console.error('Usage: node tools/windows-bench/bench.mjs <fetch|run|report> [options]');
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
