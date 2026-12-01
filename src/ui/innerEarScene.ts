// The inner ear's drawing in the 3D view (research, not for clinical use), with the volume's camera, as the research demo
// draws it (cochlea-autoresearch view3d/demo/index.html): the model's surface, the axis, the round window, A and B, the
// first turn's outer wall coloured by angle, the wall past 360° dotted as an estimate, and a 2 mm electrode ruler as
// beads. Solid means measured on this scan's model outline; dotted, hollow or "≈" in the estimate colour means estimated.
// Everything is in patient mm; the caller places the group where the renderer's world is (VolumeView: minus its centre).
import * as THREE from 'three';
import type { CochleaScene } from '../imaging/cochleaScene';
import { StlWriter } from '../imaging/volume3d';
import type { Vec3 } from '../model';

/** The demo's estimate colour: what is estimated, not measured, is drawn and written in it. */
export const ESTIMATE_COLOUR = 0xffb74d;
/** The wall's colour by angle from the round window, 0 to 360° (the demo's legend). */
export const ANGLE_STOPS: ReadonlyArray<readonly [number, number]> = [[0, 0x4dd0e1], [90, 0x9ccc65], [180, 0xffd54f], [270, 0xff8a65], [360, 0xf06292]];
const SURFACE_COLOUR = 0xf1e8d8, AXIS_COLOUR = 0x8fb4d9, ROUND_WINDOW_COLOUR = 0xff5a5f, TRACED_BEAD_COLOUR = 0xc9ced8;
/** A dot of the estimated wall every this many degrees past 360°. */
const DOT_STEP_DEG = 6;
/** The wall's angles written beside it. */
export const WALL_MARKS = [90, 180, 270, 360] as const;

/** The inner ear's cast: the surface's material, matte ivory, both faces drawn. The example ears' inner ear uses it too. */
export const castMaterial = () => new THREE.MeshStandardMaterial({ color: SURFACE_COLOUR, roughness: 0.55, metalness: 0, side: THREE.DoubleSide });

/** The wall's colour at `degrees`, held at the ends. */
export function angleColour(degrees: number): THREE.Color {
  const at = Math.max(0, Math.min(360, degrees));
  for (let index = 1; index < ANGLE_STOPS.length; index++) {
    const [to, colour] = ANGLE_STOPS[index], [from, start] = ANGLE_STOPS[index - 1];
    if (at <= to) return new THREE.Color(start).lerp(new THREE.Color(colour), (at - from) / (to - from));
  }
  return new THREE.Color(ANGLE_STOPS[ANGLE_STOPS.length - 1][1]);
}

/** A tube of `radius` mm along `points`, one ring of `sides` vertices per point (frames carried along the curve without
 * twist), faces outward, coloured per point when `colours` is given. */
export function tubeGeometry(points: readonly Vec3[], radius: number, colours?: readonly THREE.Color[], sides = 10): THREE.BufferGeometry {
  const count = points.length, at = points.map(point => new THREE.Vector3(...point));
  const positions = new Float32Array(count * sides * 3), normals = new Float32Array(count * sides * 3);
  const colourData = colours ? new Float32Array(count * sides * 3) : null;
  const tangents = at.map((_, index) => new THREE.Vector3().subVectors(at[Math.min(count - 1, index + 1)], at[Math.max(0, index - 1)]).normalize());
  const helper = Math.abs(tangents[0].x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const normal = new THREE.Vector3().crossVectors(tangents[0], helper).normalize(), binormal = new THREE.Vector3(), turn = new THREE.Vector3(), around = new THREE.Vector3();
  for (let index = 0; index < count; index++) {
    const tangent = tangents[index];
    if (index > 0) {
      // Parallel transport: turn the last ring's frame by the turn between the two tangents, so the tube does not twist.
      turn.crossVectors(tangents[index - 1], tangent);
      const sine = turn.length();
      if (sine > 1e-9) normal.applyAxisAngle(turn.divideScalar(sine), Math.atan2(sine, tangents[index - 1].dot(tangent)));
      normal.addScaledVector(tangent, -normal.dot(tangent)).normalize();
    }
    binormal.crossVectors(tangent, normal);
    for (let side = 0; side < sides; side++) {
      const angle = side / sides * 2 * Math.PI, offset = (index * sides + side) * 3;
      around.copy(normal).multiplyScalar(Math.cos(angle)).addScaledVector(binormal, Math.sin(angle));
      positions.set([at[index].x + radius * around.x, at[index].y + radius * around.y, at[index].z + radius * around.z], offset);
      normals.set([around.x, around.y, around.z], offset);
      if (colourData && colours) colourData.set([colours[index].r, colours[index].g, colours[index].b], offset);
    }
  }
  const indices: number[] = [];
  for (let index = 0; index + 1 < count; index++) for (let side = 0; side < sides; side++) {
    const a = index * sides + side, b = index * sides + (side + 1) % sides, c = a + sides, d = b + sides;
    indices.push(a, b, c, b, d, c);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colourData) geometry.setAttribute('color', new THREE.BufferAttribute(colourData, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** The 3D view's camera angles that look down the cochlea's axis from the apex (VolumeView puts its camera at
 * target + distance · (sin a cos e, −cos a cos e, sin e)), with the elevation held short of straight up or down, as its
 * Top view is, so the fixed up direction still turns the picture. */
export function axisView(axis: Vec3): { azimuth: number; elevation: number } {
  const length = Math.hypot(...axis), [x, y, z] = axis.map(value => value / length);
  return { azimuth: Math.atan2(x, -y), elevation: Math.max(-1.55, Math.min(1.55, Math.asin(Math.max(-1, Math.min(1, z))))) };
}

/** Where the view writes words beside the drawing, patient mm. */
export interface InnerEarAnchors { roundWindow: Vec3; A: Vec3 | null; B: Vec3 | null; wall: Partial<Record<typeof WALL_MARKS[number], Vec3>>; tips: Array<Vec3 | null> }

export interface InnerEarDrawing {
  group: THREE.Group;
  anchors: InnerEarAnchors;
  /** The surface's opacity, 0.08 to 1: below 1 it is glass and shows the wall and the beads inside it. */
  setOpacity: (value: number) => void;
  /** Shows the ruler of `scene.electrode.lengths[index]` alone. */
  setRuler: (index: number) => void;
  dispose: () => void;
}

/** The drawing of one model run: the surface and the scene measured on its outline. */
export function innerEarDrawing(surface: { positions: Float32Array; indices: Uint32Array }, scene: CochleaScene): InnerEarDrawing {
  const group = new THREE.Group(), owned: Array<{ dispose: () => void }> = [];
  const keep = <T extends { dispose: () => void }>(item: T): T => { owned.push(item); return item; };
  const standard = (colour: number, options: THREE.MeshStandardMaterialParameters = {}) => keep(new THREE.MeshStandardMaterial({ color: colour, roughness: 0.45, metalness: 0, ...options }));
  const sphere = keep(new THREE.SphereGeometry(1, 20, 14));
  const ball = (point: Vec3, radius: number, material: THREE.Material) => {
    const mesh = new THREE.Mesh(sphere, material);
    mesh.position.set(...point); mesh.scale.setScalar(radius);
    return mesh;
  };

  const shape = keep(new THREE.BufferGeometry());
  shape.setAttribute('position', new THREE.BufferAttribute(surface.positions, 3));
  shape.setIndex(new THREE.BufferAttribute(surface.indices, 1));
  shape.computeVertexNormals();
  const glass = keep(castMaterial());
  const shell = new THREE.Mesh(shape, glass);
  shell.renderOrder = 2;
  group.add(shell);

  // Measured on this scan's model outline: solid.
  group.add(new THREE.Mesh(keep(tubeGeometry(scene.axis.ends, 0.035)), standard(AXIS_COLOUR)));
  group.add(ball(scene.round_window.point, 0.16, standard(ROUND_WINDOW_COLOUR, { roughness: 0.35, emissive: 0x401010, emissiveIntensity: 0.3 })));
  const lineMaterial = standard(0xffffff, { emissive: 0x222222, emissiveIntensity: 0.25 }), endMaterial = standard(0xffffff, { roughness: 0.35 });
  const lineAnchor = (line: CochleaScene['A']): Vec3 | null => {
    if (!line) return null;
    group.add(new THREE.Mesh(keep(tubeGeometry(line.ends, 0.045)), lineMaterial));
    for (const end of line.ends) group.add(ball(end, 0.08, endMaterial));
    // Off the middle, where A and B cross on the axis, as the demo places its words.
    return [0, 1, 2].map(axis => 0.725 * line.ends[0][axis] + 0.275 * line.ends[1][axis]) as Vec3;
  };
  const anchorA = lineAnchor(scene.A), anchorB = lineAnchor(scene.B);
  const wall = scene.first_turn_wall.points;
  group.add(new THREE.Mesh(keep(tubeGeometry(wall.map(point => point.xyz), 0.07, wall.map(point => angleColour(point.deg)))), standard(0xffffff, { vertexColors: true })));

  // Estimated: the wall past 360°, dotted, and the beads, hollow off the traced wall, with the ruler's path faint.
  const estimate = keep(new THREE.MeshBasicMaterial({ color: ESTIMATE_COLOUR }));
  const dots = scene.wall_beyond_first_turn.extrapolated.points.filter(point => point.deg > 360 && Math.round(point.deg) % DOT_STEP_DEG === 0);
  for (const point of dots) group.add(ball(point.xyz, 0.05, estimate));
  const hollow = keep(new THREE.MeshBasicMaterial({ color: ESTIMATE_COLOUR, wireframe: true, transparent: true, opacity: 0.9 }));
  const traced = standard(TRACED_BEAD_COLOUR, { roughness: 0.3, metalness: 0.6 });
  const path = standard(ESTIMATE_COLOUR, { transparent: true, opacity: 0.55, depthWrite: false });
  const rulers = scene.electrode.lengths.map(length => {
    const ruler = new THREE.Group(), beads = [...length.beads].sort((a, b) => a.depth_mm - b.depth_mm);
    if (beads.length > 1) ruler.add(new THREE.Mesh(keep(tubeGeometry(beads.map(bead => bead.xyz), 0.05)), path));
    for (const bead of beads) ruler.add(ball(bead.xyz, Math.abs(bead.depth_mm - length.length_mm) < 1e-6 ? 0.2 : 0.14, bead.wall === 'traced' ? traced : hollow));
    ruler.visible = false;
    group.add(ruler);
    const tip = beads.at(-1);
    return { ruler, tip: tip && Math.abs(tip.depth_mm - length.length_mm) < 1e-6 ? tip.xyz : null };
  });

  const marks: InnerEarAnchors['wall'] = {};
  for (const degrees of WALL_MARKS) { const point = wall.find(item => item.deg === degrees); if (point) marks[degrees] = point.xyz; }
  return {
    group,
    anchors: { roundWindow: scene.round_window.point, A: anchorA, B: anchorB, wall: marks, tips: rulers.map(item => item.tip) },
    setOpacity(value) {
      const opacity = Math.max(0.08, Math.min(1, value));
      glass.opacity = opacity; glass.transparent = opacity < 1; glass.depthWrite = opacity >= 1; glass.needsUpdate = true;
    },
    setRuler(index) { rulers.forEach((item, at) => { item.ruler.visible = at === index; }); },
    dispose() { for (const item of owned) item.dispose(); },
  };
}

/** The inner ear's surface as binary STL in patient LPS mm, its header marked research. */
export function innerEarStl(positions: Float32Array, indices: Uint32Array): ArrayBuffer {
  const writer = new StlWriter(indices.length / 3, 'VEAcom inner ear; research only, not for clinical use; patient LPS mm');
  const corner = (index: number): Vec3 => [positions[3 * index], positions[3 * index + 1], positions[3 * index + 2]];
  for (let index = 0; index < indices.length; index += 3) {
    const a = corner(indices[index]), b = corner(indices[index + 1]), c = corner(indices[index + 2]);
    // The faces already turn outward (counter-clockwise seen from outside), so each keeps its own order.
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    writer.triangle(a, b, c, [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]);
  }
  return writer.finish();
}
