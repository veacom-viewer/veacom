// A small deterministic temporal-bone CT for the cochlear view check (tools/check-cochlear-view.cjs): a spiral lumen in
// dense bone, tilted as a cochlea lies in the head, with the round window niche opening into an air-filled middle ear
// and the internal auditory canal behind the base. It is a synthetic phantom, not anatomy: the spiral's radius, height
// and cross-section follow the laws of the cochlea phantom in the research repository (cochlea-autoresearch,
// checks/reference_phantom.py), and its handedness is not chosen for a side. Voxels of 0.3 x 0.3 x 0.4 mm, as a
// temporal-bone protocol reconstructs them; thin walls take partial volume from 8 samples per voxel.
//
// The manifest gives the grid, the cochlea's axis and the cochlear view: the plane through the grid's centre at right
// angles to the axis. Turned into it from the three-plane MPR's coronal plane, it lies 35 degrees round the patient's
// long axis and 20 degrees out of the axial plane, so Shift-snapped handle drags reach it exactly. In that plane it gives
// the outer wall's points at 0, 90, 180 and 270 degrees from the round window, A and B between them, and what Schurzig
// 2018 estimates from those A and B.
//
//   node tools/fixtures/make-temporal-study.mjs <new-directory>
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dataset, element } from './dicom-elements.mjs';

const [destination, ...rest] = process.argv.slice(2);
if (!destination || rest.length) throw new Error('Usage: node tools/fixtures/make-temporal-study.mjs <new-directory>');
await mkdir(destination); // Refuse to replace an existing study.
const seriesFolder = path.join(destination, 'S01');
await mkdir(seriesFolder);

// LPS: x to the patient's left, y to the back, z to the head. The grid's centre is (-30, 0, 0), on the right side.
const spacing = [0.3, 0.3, 0.4], origin = [-45, -15, -12], dimensions = [101, 101, 61];
const centre = [0, 1, 2].map(axis => origin[axis] + (dimensions[axis] - 1) / 2 * spacing[axis]);
const BONE = 1800, FLUID = 10, AIR = -1000;

const add = (a, b) => a.map((value, i) => value + b[i]);
const sub = (a, b) => a.map((value, i) => value - b[i]);
const scale = (a, s) => a.map(value => value * s);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => scale(a, 1 / Math.hypot(...a));
const radians = degrees => degrees * Math.PI / 180;

// The cochlear view's normal: the coronal plane's normal (0, 1, 0) turned 35° round the long axis and 20° out of the
// axial plane. The axis runs from the base to the apex along the opposite way: to the patient's right (lateral on the
// right side), to the front and down, as a cochlea's axis runs.
const AZIMUTH = 35, ELEVATION = 20;
const viewNormal = [Math.sin(radians(AZIMUTH)) * Math.cos(radians(ELEVATION)), Math.cos(radians(AZIMUTH)) * Math.cos(radians(ELEVATION)), Math.sin(radians(ELEVATION))];
const apexward = scale(viewNormal, -1);
// 0° (the round window) points to the middle ear: lateral, a little back and down, square to the axis.
const lateral = [-1, 0.4, -0.2];
const e1 = unit(sub(lateral, scale(apexward, dot(lateral, apexward)))), e2 = cross(apexward, e1);
// The cochlear view lies HEIGHT mm up the axis from the round window's height; the grid's centre is on the axis there.
const HEIGHT = 0.3, base = sub(centre, scale(apexward, HEIGHT));

// The spiral (reference_phantom.py): centre-line radius and height, and the cross-section's half width and half height,
// in mm, at t radians from the round window, from 25° before it to 936°.
const T_MIN = radians(-25), T_END = radians(936);
const radius = t => 3.9 * Math.exp(-0.105 * t) + 0.35;
const height = t => 1.25 * (t / (2 * Math.PI)) + 0.08 * (t / (2 * Math.PI)) ** 2;
const halfWidth = t => 0.62 * Math.exp(-0.06 * t) + 0.38;
const halfHeight = t => 1.12 * halfWidth(t);

/** The point's place about the cochlea: distance from the axis, angle from the round window, height up the axis. */
function local(point) {
  const q = sub(point, base), x = dot(q, e1), y = dot(q, e2);
  return { r: Math.hypot(x, y), phi: Math.atan2(y, x), h: dot(q, apexward), x, y };
}
/** Inside the lumen: within one lap's cross-section, on any lap. */
function inLumen({ r, phi, h }) {
  for (let lap = -1; lap <= 3; lap++) {
    const t = phi + 2 * Math.PI * lap;
    if (t < T_MIN || t > T_END) continue;
    if (((r - radius(t)) / halfWidth(t)) ** 2 + ((h - height(t)) / halfHeight(t)) ** 2 <= 1) return true;
  }
  return false;
}
const WALL_0 = radius(0) + halfWidth(0);
/** What a point holds: the lumen's fluid, the internal auditory canal's, the round window niche's air and the middle
 * ear's lateral to it, or bone. */
function material(point) {
  const at = local(point);
  if (inLumen(at)) return FLUID;
  // The internal auditory canal behind the base, about the axis.
  if (at.h < -1 && at.h > -14 && at.r < 2.2) return FLUID;
  // The round window niche: from the outer wall at 0° out to the middle ear, along e1.
  if (at.x > WALL_0 - 0.1 && at.x < WALL_0 + 1.6 && Math.hypot(at.y, at.h) < 0.6) return AIR;
  // The middle ear, lateral to the niche.
  if (at.x >= WALL_0 + 1.6 && at.x < WALL_0 + 7 && Math.abs(at.y) < 4.5 && Math.abs(at.h) < 3.5) return AIR;
  return BONE;
}

const voxel = (i, j, k) => [origin[0] + i * spacing[0], origin[1] + j * spacing[1], origin[2] + k * spacing[2]];
const OFFSETS = [-0.25, 0.25];
function value(i, j, k) {
  const centreOf = voxel(i, j, k);
  let sum = 0;
  for (const a of OFFSETS) for (const b of OFFSETS) for (const c of OFFSETS) sum += material(add(centreOf, [a * spacing[0], b * spacing[1], c * spacing[2]]));
  return Math.round(sum / 8);
}

const root = '2.25.302617644913925066835652647005517224101.40', sopClass = '1.2.840.10008.5.1.4.1.1.2', transferSyntax = '1.2.840.10008.1.2.1';
const [nx, ny, nz] = dimensions, hashes = {};
for (let k = 0; k < nz; k++) {
  const z = origin[2] + k * spacing[2], uid = `${root}.3.${k + 1}`, pixels = Buffer.alloc(nx * ny * 2);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) pixels.writeInt16LE(value(i, j, k), (j * nx + i) * 2);
  const meta = dataset([
    [0x0002, 0x0001, 'OB', [0, 1]], [0x0002, 0x0002, 'UI', sopClass], [0x0002, 0x0003, 'UI', uid],
    [0x0002, 0x0010, 'UI', transferSyntax], [0x0002, 0x0012, 'UI', `${root}.4`],
  ]);
  const bytes = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), element(0x0002, 0x0000, 'UL', meta.length), meta, dataset([
    [0x0008, 0x0016, 'UI', sopClass], [0x0008, 0x0018, 'UI', uid], [0x0008, 0x0020, 'DA', '20000101'], [0x0008, 0x0030, 'TM', '120000'],
    [0x0008, 0x0060, 'CS', 'CT'], [0x0008, 0x1030, 'LO', 'Synthetic temporal bone CT'], [0x0008, 0x103e, 'LO', 'Synthetic temporal bone CT bone'],
    [0x0010, 0x0010, 'PN', 'SYNTHETIC^COCHLEA'], [0x0010, 0x0020, 'LO', 'SYNTHETIC-COCHLEA'], [0x0018, 0x0050, 'DS', spacing[2]],
    [0x0020, 0x000d, 'UI', `${root}.1`], [0x0020, 0x000e, 'UI', `${root}.2`], [0x0020, 0x0011, 'IS', 1], [0x0020, 0x0013, 'IS', k + 1],
    [0x0020, 0x0032, 'DS', [origin[0], origin[1], z]], [0x0020, 0x0037, 'DS', [1, 0, 0, 0, 1, 0]], [0x0020, 0x0052, 'UI', `${root}.5`],
    [0x0028, 0x0002, 'US', 1], [0x0028, 0x0004, 'CS', 'MONOCHROME2'], [0x0028, 0x0010, 'US', ny], [0x0028, 0x0011, 'US', nx],
    [0x0028, 0x0030, 'DS', [spacing[1], spacing[0]]], [0x0028, 0x0100, 'US', 16], [0x0028, 0x0101, 'US', 16], [0x0028, 0x0102, 'US', 15],
    [0x0028, 0x0103, 'US', 1], [0x0028, 0x1050, 'DS', 700], [0x0028, 0x1051, 'DS', 4000], [0x0028, 0x1052, 'DS', 0], [0x0028, 0x1053, 'DS', 1],
    [0x7fe0, 0x0010, 'OW', pixels],
  ])]);
  const name = `IM${String(k + 1).padStart(4, '0')}.dcm`;
  await writeFile(path.join(seriesFolder, name), bytes);
  hashes[name] = createHash('sha256').update(bytes).digest('hex');
}

// The outer wall in the cochlear view: along each direction from the axis, the farthest point still in the lumen.
const inView = (degrees, r) => add(centre, scale(add(scale(e1, Math.cos(radians(degrees))), scale(e2, Math.sin(radians(degrees)))), r));
function wall(degrees) {
  let r = 7;
  while (r > 0 && !inLumen(local(inView(degrees, r)))) r -= 0.0005;
  return r;
}
const walls = Object.fromEntries([0, 90, 180, 270].map(degrees => [degrees, wall(degrees)]));
const A = walls[0] + walls[180], B = walls[90] + walls[270];
// Schurzig et al. 2018 (OTO Open, PMC6348517), written out again here so the check compares the app with an
// independent copy: Equations 1, 4, 6 and 7.
const btl = (a, b) => 1.18 * a + 2.69 * b - Math.sqrt(0.72 * a * b);
const percent = t => 8.3e-8 * t ** 3 - 2.4e-4 * t ** 2 + 0.34 * t + 3.7;
function angleAt(turn, length) {
  const target = 100 * length / turn;
  let low = 0, high = 4000;
  for (let step = 0; step < 200; step++) { const middle = (low + high) / 2; if (percent(middle) < target) low = middle; else high = middle; }
  return (low + high) / 2;
}
const firstTurn = btl(A, B), electrodeTurn = btl(A - 0.7, B - 0.7);
const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;
const point = degrees => inView(degrees, walls[degrees]).map(value => round(value, 4));
await writeFile(path.join(destination, 'manifest.json'), `${JSON.stringify({
  generator: 'veacom-temporal-v1', synthetic: true, grid: { origin, spacing, dimensions, centre },
  cochlea: {
    // Patient mm (LPS). The axis from the base to the apex; 0° (the round window) along e1, 90° along e2.
    axis: apexward.map(value => round(value, 6)), e1: e1.map(value => round(value, 6)), e2: e2.map(value => round(value, 6)),
    // The cochlear view: the plane through the grid's centre with this normal, reached from the coronal plane by turning
    // it `azimuth` degrees round the long axis and then `elevation` degrees out of the axial plane.
    view: { centre, normal: viewNormal.map(value => round(value, 6)), azimuth: AZIMUTH, elevation: ELEVATION },
    // Where the check clicks: the outer wall at 0° (the round window), 180°, 90° and 270° in that plane.
    a: [point(0), point(180)], b: [point(90), point(270)],
  },
  expected: {
    a: round(A), b: round(B), firstTurn: round(firstTurn), twoTurns: round(firstTurn * percent(720) / 100),
    reach: Object.fromEntries([20, 24, 28, 31.5].map(length => [length, round(angleAt(electrodeTurn, length), 1)])),
  },
  files: hashes,
}, null, 2)}\n`);
console.log(`Synthetic temporal bone CT: ${nz} slices of ${nx} x ${ny} in ${destination}; A ${A.toFixed(3)} mm, B ${B.toFixed(3)} mm`);
