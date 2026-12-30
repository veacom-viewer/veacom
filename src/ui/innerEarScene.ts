// The inner ear's drawing in the 3D view (research, not for clinical use), with the volume's camera, as the research demo
// draws it (cochlea-autoresearch view3d/demo/index.html): the model's surface, the axis, the round window, A and B, the
// first turn's outer wall coloured by angle, and the wall past 360° dotted as an estimate. Solid means measured on this
// scan's model outline; dotted in the estimate colour means estimated. Where an electrode lands is the panel's table.
// The surface is the demo's cast, matte and opaque and shaded by the outline field's own gradient, or glass, through
// which the lines and the wall inside it show.
// Everything is in patient mm; the caller places the group where the renderer's world is (VolumeView: minus its centre).
import * as THREE from 'three';
import type { CochleaScene } from '../imaging/cochleaScene';
import type { Vec3 } from '../model';
import type { SceneLabelAnchor, SceneLayer } from './scene3d/sceneLayer';

/** The estimate colour: what is estimated, not measured, is drawn in it. It is the theme's --warning, the caution colour
 * that marks an estimate ("≈") everywhere else in the readout. */
const ESTIMATE_COLOUR = 0xf0c674;
/** The wall's colour by angle from the round window, 0 to 360° (the demo's legend). */
export const ANGLE_STOPS: ReadonlyArray<readonly [number, number]> = [[0, 0x4dd0e1], [90, 0x9ccc65], [180, 0xffd54f], [270, 0xff8a65], [360, 0xf06292]];
const SURFACE_COLOUR = 0xf1e8d8, AXIS_COLOUR = 0x8fb4d9, ROUND_WINDOW_COLOUR = 0xff5a5f;
/** The surface's opacity as glass, the second look, so the wall inside it shows. */
export const GLASS_OPACITY = 0.35;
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
interface InnerEarAnchors { roundWindow: Vec3; A: Vec3 | null; B: Vec3 | null; wall: Partial<Record<typeof WALL_MARKS[number], Vec3>> }

export interface InnerEarDrawing {
  group: THREE.Group;
  anchors: InnerEarAnchors;
  /** The surface as glass, or as the cast (opaque), which it is drawn as first. */
  setGlass: (glass: boolean) => void;
  dispose: () => void;
}

/** The drawing of one model run: the surface, shaded by `normals`, and the scene measured on its outline. */
export function innerEarDrawing(surface: { positions: Float32Array; normals: Float32Array; indices: Uint32Array }, scene: CochleaScene): InnerEarDrawing {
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
  // The outline field's gradient shades it, as the demo does, so the 0.1 mm grid's terraces do not (fieldNormals).
  shape.setAttribute('normal', new THREE.BufferAttribute(surface.normals, 3));
  shape.setIndex(new THREE.BufferAttribute(surface.indices, 1));
  const cast = keep(castMaterial()), shell = new THREE.Mesh(shape, cast);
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

  // Estimated: the wall past 360°, dotted.
  const estimate = keep(new THREE.MeshBasicMaterial({ color: ESTIMATE_COLOUR }));
  const dots = scene.wall_beyond_first_turn.extrapolated.points.filter(point => point.deg > 360 && Math.round(point.deg) % DOT_STEP_DEG === 0);
  for (const point of dots) group.add(ball(point.xyz, 0.05, estimate));

  const marks: InnerEarAnchors['wall'] = {};
  for (const degrees of WALL_MARKS) { const point = wall.find(item => item.deg === degrees); if (point) marks[degrees] = point.xyz; }
  return {
    group,
    anchors: { roundWindow: scene.round_window.point, A: anchorA, B: anchorB, wall: marks },
    setGlass(glass) {
      // Glass draws after what it holds and writes no depth, so it hides none of it.
      cast.transparent = glass; cast.opacity = glass ? GLASS_OPACITY : 1; cast.depthWrite = !glass; cast.needsUpdate = true;
      shell.renderOrder = glass ? 2 : 0;
    },
    dispose() { for (const item of owned) item.dispose(); },
  };
}

/** Longest inner-ear label length (EN or TR) used for anti-overlap label boxing. */
const INNER_EAR_LABEL_CHARS: Partial<Record<string, number>> = { roundWindow: 22, A: 11, B: 11 };

export interface InnerEarSceneLayer extends SceneLayer {
  setGlass: (glass: boolean) => void;
}

/** Adapts an `InnerEarDrawing` into a pluggable `SceneLayer` hosted by VolumeView's `SceneLayerRegistry`. */
export function innerEarLayer(
  drawing: InnerEarDrawing,
  options: { boneOpacity: number; glass: boolean; visible?: boolean },
): InnerEarSceneLayer {
  let isGlass = options.glass;
  drawing.setGlass(isGlass);
  return {
    id: 'inner-ear',
    group: drawing.group,
    visible: options.visible ?? true,
    boneOpacity: options.boneOpacity,
    setGlass(next: boolean) {
      isGlass = next;
      drawing.setGlass(next);
    },
    labels(): readonly SceneLabelAnchor[] {
      const { anchors } = drawing;
      const entries: Array<[string, Vec3 | null | undefined]> = [
        ['roundWindow', anchors.roundWindow],
        ['A', anchors.A],
        ['B', anchors.B],
        ...WALL_MARKS.map((degrees): [string, Vec3 | undefined] => [`wall${degrees}`, anchors.wall[degrees]]),
      ];
      const out: SceneLabelAnchor[] = [];
      for (const [key, point] of entries) {
        if (!point || (!isGlass && (key === 'A' || key === 'B'))) continue;
        out.push({ key, point, charCount: INNER_EAR_LABEL_CHARS[key] ?? 5 });
      }
      return out;
    },
    dispose: () => drawing.dispose(),
  };
}
