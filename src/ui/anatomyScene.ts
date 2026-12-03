// The surrounding anatomy of an example ear in the 3D pane (research preview, not for clinical use): each outlined
// structure as a matte mesh coloured by its kind, the planned facial recess line with the drill's width at the level of
// its two labels, and the points those labels name. Colour says the kind of structure and nothing else: ivory ossicles,
// one warm yellow for the nerves (the chorda a lighter tint of it), a muted red artery, and translucent layers for the
// sinus and dura (muted blue) and for the canal and drum (neutral); the inner ear keeps the inner-ear view's cast. A less
// certain outline is hatched, whatever its kind, and so are a structure's stray pieces. A structure is built the first
// time it shows.
import * as THREE from 'three';
import { LocalizedError } from '../i18n';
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
/** The palette from the tokens, as `read` gives them ("#rrggbb"). A token that is not one is an error: a structure drawn
 * in another kind's colour would be mistaken for it. */
export function anatomyPalette(read: (token: string) => string): AnatomyPalette {
  const colour = (key: keyof AnatomyPalette) => {
    const token = PALETTE_TOKENS[key], value = read(token).trim();
    if (!/^#[0-9a-f]{6}$/i.test(value)) throw new LocalizedError('anatomy.noColour', { token });
    return Number.parseInt(value.slice(1), 16);
  };
  return { ossicle: colour('ossicle'), nerve: colour('nerve'), chorda: colour('chorda'), artery: colour('artery'), vein: colour('vein'),
    neutral: colour('neutral'), line: colour('line') };
}
/** How much of what lies behind a layer (the sinus and dura, the canal, the drum) shows through it. */
const TRANSLUCENT_OPACITY = 0.3;
/** The hatch: every third diagonal line of device pixels left out. */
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
/** How a structure is drawn: its kind's colour; a translucent layer for the sinus, the canal and the drum; hatched when
 * its outline is less certain (its stray pieces are hatched in any case). */
export function structureLook(structure: Structure, palette: AnatomyPalette): { colour: number | 'cast'; translucent: boolean; hatched: boolean } {
  const kind = structureKind(structure);
  return { colour: kind === 'cast' ? 'cast' : palette[kind], translucent: kind === 'neutral' || kind === 'vein', hatched: structure.lessCertain };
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
  /** Every vertex of the structures named, for framing what shows. */
  positionsOf: (ids: Iterable<string>) => Float32Array[];
  /** Whether a structure shows now. */
  isShown: (id: string) => boolean;
  /** What hides what lies behind it: the solid meshes showing now, all but `except`'s. */
  occluders: (except?: string) => THREE.Object3D[];
  dispose: () => void;
}

/** The drawing of one example ear. */
export function anatomyDrawing(ear: ExampleEar, palette: AnatomyPalette): AnatomyDrawing {
  const group = new THREE.Group(), owned: Array<{ dispose: () => void }> = [];
  const built = new Map<string, { holder: THREE.Group; parts: THREE.Mesh[]; translucent: boolean }>();
  const keep = <T extends { dispose: () => void }>(item: T): T => { owned.push(item); return item; };

  function material(item: Structure, hatched: boolean): THREE.Material {
    const look = structureLook(item, palette);
    const made = look.colour === 'cast' ? castMaterial() : new THREE.MeshStandardMaterial({ color: look.colour, roughness: 0.85, metalness: 0, side: THREE.DoubleSide,
      ...(look.translucent ? { transparent: true, opacity: TRANSLUCENT_OPACITY, depthWrite: false } : {}) });
    if (hatched) {
      made.onBeforeCompile = shader => { shader.fragmentShader = shader.fragmentShader.replace('void main() {', `void main() {\n\t${HATCH}`); };
      made.customProgramCacheKey = () => 'anatomy-hatched';
    }
    return keep(made);
  }
  /** The structure's substantial pieces in its own style and its stray pieces hatched, sharing its vertices. */
  function build(item: Structure) {
    const holder = new THREE.Group(), parts: THREE.Mesh[] = [], positions = new THREE.BufferAttribute(item.positions, 3), look = structureLook(item, palette);
    const cut = 3 * item.solidTriangles;
    for (const [indices, hatched] of [[item.indices.subarray(0, cut), look.hatched], [item.indices.subarray(cut), true]] as const) {
      if (!indices.length) continue;
      const geometry = keep(new THREE.BufferGeometry());
      geometry.setAttribute('position', positions);
      geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material(item, hatched));
      // A layer draws after the solid structures, so they show through it.
      mesh.renderOrder = look.translucent ? 2 : 0;
      holder.add(mesh); parts.push(mesh);
    }
    group.add(holder);
    const entry = { holder, parts, translucent: look.translucent };
    built.set(item.id, entry);
    return entry;
  }

  let recessLine: THREE.Mesh | null = null;
  const recessAnchors: AnatomyDrawing['recessAnchors'] = [];
  if (ear.recess) {
    const { entry, target, closest, distances } = ear.recess;
    // A round end at the target, so the line shows as a dot seen down its own length; none at the entry, where the
    // round window view's camera stands close behind; only the tube's outer faces, so a camera on the line sees past it.
    const lineMaterial = keep(new THREE.MeshBasicMaterial({ color: palette.line }));
    recessLine = new THREE.Mesh(keep(tubeGeometry([entry, target], 0.04, undefined, 8)), lineMaterial);
    const cap = new THREE.Mesh(keep(new THREE.SphereGeometry(0.06, 12, 8)), lineMaterial);
    cap.position.set(...target); recessLine.add(cap);
    for (const neighbour of RECESS_LABELS) {
      const pair = closest[neighbour];
      if (pair && distances[neighbour] !== undefined) recessAnchors.push({ neighbour, at: pair.onStructure });
    }
    // The drill's own width, faint, square to the line at the level of the two labels: what is left between its edge
    // and each structure is the clearance the labels give.
    const levels = RECESS_LABELS.flatMap(neighbour => { const pair = closest[neighbour]; return pair ? [pair.onLine] : []; });
    if (levels.length) {
      const level = [0, 1, 2].map(axis => levels.reduce((sum, at) => sum + at[axis], 0) / levels.length) as Vec3;
      const ring = new THREE.Mesh(keep(new THREE.TorusGeometry(ear.recess.drillMm / 2, 0.025, 8, 64)),
        keep(new THREE.MeshBasicMaterial({ color: palette.line, transparent: true, opacity: 0.45, depthWrite: false })));
      ring.position.set(...level); ring.lookAt(new THREE.Vector3(...entry));
      recessLine.add(ring);
    }
    recessLine.visible = false;
    group.add(recessLine);
  }

  return {
    group, recessAnchors,
    setShown(id, shown) {
      const item = ear.structures.find(entry => entry.id === id);
      if (!item) return;
      const entry = built.get(id) ?? (shown ? build(item) : null);
      if (entry) entry.holder.visible = shown;
    },
    setRecess(shown) { if (recessLine) recessLine.visible = shown; },
    positionsOf: ids => [...ids].flatMap(id => { const item = ear.structures.find(entry => entry.id === id); return item ? [item.positions] : []; }),
    isShown: id => built.get(id)?.holder.visible === true,
    occluders: except => [...built].flatMap(([id, entry]) => id !== except && entry.holder.visible && !entry.translucent ? entry.parts : []),
    dispose() { for (const item of owned) item.dispose(); built.clear(); },
  };
}
