// The surrounding anatomy of an example ear in the 3D pane (research preview, not for clinical use): each outlined
// structure as a matte mesh coloured by its kind, the planned facial recess line, and the points its two labels name.
// Colour says the kind of structure and nothing else: ivory ossicles, one warm yellow for the nerves (the chorda a lighter
// tint of it), a muted red artery, a muted blue sinus, a neutral translucent canal and drum, and the inner ear in the cast
// of the inner-ear view. A less certain outline is hatched, whatever its kind. A mesh is built the first time it shows,
// so the sinus and dura (over 100,000 triangles) costs nothing until it is switched on.
import * as THREE from 'three';
import type { Vec3 } from '../model';
import type { ExampleEar, Structure } from './exampleEar';
import { castMaterial, tubeGeometry } from './innerEarScene';

/** The scene's colours, one per kind of structure, as 0xRRGGBB. */
export interface AnatomyPalette { ossicle: number; nerve: number; chorda: number; artery: number; vein: number; neutral: number; line: number }
/** The theme tokens they come from (src/theme.css). */
export const PALETTE_TOKENS: Readonly<Record<keyof AnatomyPalette, string>> = {
  ossicle: '--anatomy-ossicle', nerve: '--anatomy-nerve', chorda: '--anatomy-chorda', artery: '--anatomy-artery',
  vein: '--anatomy-vein', neutral: '--anatomy-neutral', line: '--anatomy-line',
};
/** The palette from the tokens, as `read` gives them ("#rrggbb"); a token that is missing reads as the neutral grey. */
export function anatomyPalette(read: (token: string) => string): AnatomyPalette {
  const colour = (token: string) => { const value = read(token).trim(); return /^#[0-9a-f]{6}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : 0x9ba1ab; };
  return Object.fromEntries(Object.entries(PALETTE_TOKENS).map(([key, token]) => [key, colour(token)])) as unknown as AnatomyPalette;
}
/** How much of what lies behind the canal and the drum shows through them. */
const TRANSLUCENT_OPACITY = 0.3;
/** The hatch of a less certain outline: every third diagonal line of device pixels left out. */
const HATCH = 'if (mod(gl_FragCoord.x + gl_FragCoord.y, 6.0) < 2.0) discard;';

/** A structure's kind, which alone sets its colour: the cast for the inner ear, or a palette entry. */
export type StructureKind = 'cast' | Exclude<keyof AnatomyPalette, 'line'>;
export function structureKind(structure: Structure): StructureKind {
  switch (structure.group) {
    case 'inner_ear': return 'cast';
    case 'ossicle': return 'ossicle';
    case 'nerve': return structure.id === 'chorda_tympani' ? 'chorda' : 'nerve';
    case 'artery': return 'artery';
    case 'vein': return 'vein';
    case 'canal': case 'membrane': return 'neutral';
  }
}
/** How a structure is drawn: its kind's colour, translucent for the canal and the drum, hatched when less certain. */
export function structureLook(structure: Structure, palette: AnatomyPalette): { colour: number | 'cast'; translucent: boolean; hatched: boolean } {
  const kind = structureKind(structure);
  return { colour: kind === 'cast' ? 'cast' : palette[kind], translucent: kind === 'neutral', hatched: structure.lessCertain };
}

/** The two neighbours the recess line's labels name. */
export const RECESS_LABELS = ['facial_nerve', 'chorda_tympani'] as const;
export type RecessLabel = typeof RECESS_LABELS[number];

export interface AnatomyDrawing {
  group: THREE.Group;
  setShown: (id: string, shown: boolean) => void;
  setRecess: (shown: boolean) => void;
  /** Where each recess label goes: the labelled structure's point nearest the line, as the file gives it, mm. */
  recessAnchors: Array<{ neighbour: RecessLabel; at: Vec3 }>;
  /** The box holding the structures named; null when none of them has one. */
  bounds: (ids: Iterable<string>) => { low: Vec3; high: Vec3 } | null;
  /** Whether a structure shows now. */
  isShown: (id: string) => boolean;
  /** What hides what lies behind it: the solid meshes showing now, all but `except`. */
  occluders: (except?: string) => THREE.Object3D[];
  dispose: () => void;
}

/** The drawing of one example ear. */
export function anatomyDrawing(ear: ExampleEar, palette: AnatomyPalette): AnatomyDrawing {
  const group = new THREE.Group(), owned: Array<{ dispose: () => void }> = [], meshes = new Map<string, THREE.Mesh>();
  const keep = <T extends { dispose: () => void }>(item: T): T => { owned.push(item); return item; };
  const boxes = new Map(ear.structures.map(item => {
    const low: Vec3 = [Infinity, Infinity, Infinity], high: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let at = 0; at < item.positions.length; at += 3) for (let axis = 0; axis < 3; axis++) {
      low[axis] = Math.min(low[axis], item.positions[at + axis]); high[axis] = Math.max(high[axis], item.positions[at + axis]);
    }
    return [item.id, { low, high }];
  }));

  function material(item: Structure): THREE.Material {
    const look = structureLook(item, palette);
    const made = look.colour === 'cast' ? castMaterial() : new THREE.MeshStandardMaterial({ color: look.colour, roughness: 0.85, metalness: 0, side: THREE.DoubleSide,
      ...(look.translucent ? { transparent: true, opacity: TRANSLUCENT_OPACITY, depthWrite: false } : {}) });
    if (look.hatched) {
      made.onBeforeCompile = shader => { shader.fragmentShader = shader.fragmentShader.replace('void main() {', `void main() {\n\t${HATCH}`); };
      made.customProgramCacheKey = () => 'anatomy-hatched';
    }
    return keep(made);
  }
  function build(item: Structure): THREE.Mesh {
    const geometry = keep(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.BufferAttribute(item.positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(item.indices, 1));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material(item));
    // Translucent surfaces draw after the solid ones, so the solid ones show through them.
    mesh.renderOrder = structureLook(item, palette).translucent ? 2 : 0;
    group.add(mesh);
    meshes.set(item.id, mesh);
    return mesh;
  }

  let recessLine: THREE.Mesh | null = null;
  const recessAnchors: AnatomyDrawing['recessAnchors'] = [];
  if (ear.recess) {
    const { entry, target } = ear.recess;
    // A round end at each point, so the line shows as a dot seen down its own length; only its outer faces, so a camera
    // on the line (the round window view) sees past it.
    const lineMaterial = keep(new THREE.MeshBasicMaterial({ color: palette.line })), end = keep(new THREE.SphereGeometry(0.06, 12, 8));
    recessLine = new THREE.Mesh(keep(tubeGeometry([entry, target], 0.04, undefined, 8)), lineMaterial);
    for (const at of [entry, target]) { const cap = new THREE.Mesh(end, lineMaterial); cap.position.set(...at); recessLine.add(cap); }
    recessLine.visible = false;
    group.add(recessLine);
    for (const neighbour of RECESS_LABELS) {
      const pair = ear.recess.closest[neighbour];
      if (pair && ear.recess.distances[neighbour] !== undefined) recessAnchors.push({ neighbour, at: pair.onStructure });
    }
  }

  return {
    group, recessAnchors,
    setShown(id, shown) {
      const item = ear.structures.find(entry => entry.id === id);
      if (!item) return;
      const mesh = meshes.get(id) ?? (shown ? build(item) : null);
      if (mesh) mesh.visible = shown;
    },
    setRecess(shown) { if (recessLine) recessLine.visible = shown; },
    bounds(ids) {
      const low: Vec3 = [Infinity, Infinity, Infinity], high: Vec3 = [-Infinity, -Infinity, -Infinity];
      for (const id of ids) {
        const box = boxes.get(id);
        if (box) for (let axis = 0; axis < 3; axis++) { low[axis] = Math.min(low[axis], box.low[axis]); high[axis] = Math.max(high[axis], box.high[axis]); }
      }
      return Number.isFinite(low[0]) ? { low, high } : null;
    },
    isShown: id => meshes.get(id)?.visible === true,
    occluders: except => [...meshes].filter(([id, mesh]) => id !== except && mesh.visible && !mesh.material.transparent).map(([, mesh]) => mesh),
    dispose() { for (const item of owned) item.dispose(); meshes.clear(); },
  };
}
