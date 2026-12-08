import type { DesktopBridge, Vec3 } from '../../model';
import type { MessageKey, MessageParams } from '../../i18n';
import { zipStored } from '../../web/zip';
import type { SurgicalTriMesh } from './meshCodec';
import { applyRigid3, applyRotation3, cross3, dot3, sub3, type Rigid3 } from './se3';

interface Fragment {
  readonly mesh: SurgicalTriMesh;
  readonly transform: Rigid3;
}

interface OsteotomyExport {
  data: ArrayBuffer;
  suffix: '.stl' | '-fragments.zip';
  possibleOverlap: boolean;
}

export class InvalidOsteotomySurface extends Error {}

export function hasFragmentMotion(fragments: readonly Fragment[]): boolean {
  return fragments.some(({ transform: { rotation: [x, y, z, w], translation } }) =>
    x !== 0 || y !== 0 || z !== 0 || Math.abs(w) !== 1 || translation.some(v => v !== 0));
}

function vertex(positions: Float32Array, i: number): Vec3 {
  return [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
}

function placedMesh({ mesh, transform }: Fragment): SurgicalTriMesh {
  if (mesh.positions.length % 3) throw new InvalidOsteotomySurface('Incomplete vertex');
  const positions = new Float32Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions.set(applyRigid3(transform, vertex(mesh.positions, i / 3)), i);
  }
  return { positions, indices: mesh.indices };
}

// STL stores independent float32 triangles. Check closure using the coordinates the reader will actually weld.
function encodeSurface({ positions, indices }: SurgicalTriMesh): Uint8Array<ArrayBuffer> {
  if (positions.length % 3 || indices.length % 3 || !indices.length || !positions.every(Number.isFinite)) {
    throw new InvalidOsteotomySurface('Incomplete or non-finite surface');
  }
  const vertexCount = positions.length / 3;
  const weld = new Map<string, number>();
  const ids = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const key = vertex(positions, i).join(',');
    const id = weld.get(key) ?? i;
    ids[i] = id;
    if (id === i) weld.set(key, i);
  }

  const bytes = new Uint8Array(84 + (indices.length / 3) * 50);
  new TextEncoder().encodeInto('VEAcom surgical bone surface (de-identified)', bytes.subarray(0, 80));
  const view = new DataView(bytes.buffer);
  view.setUint32(80, indices.length / 3, true);
  const edges = new Map<number, number>();
  let volume6 = 0;
  const origin = vertex(positions, indices[0]);
  for (let i = 0, offset = 84; i < indices.length; i += 3, offset += 50) {
    for (let j = 0; j < 3; j++) {
      const from = indices[i + j], to = indices[i + (j + 1) % 3];
      if (from >= vertexCount || to >= vertexCount) throw new InvalidOsteotomySurface('Invalid vertex index');
      const a = ids[from], b = ids[to];
      const edge = Math.min(a, b) * vertexCount + Math.max(a, b);
      const direction = a < b ? 1 : -1;
      const previous = edges.get(edge);
      if (previous !== undefined && previous !== -direction) throw new InvalidOsteotomySurface('Non-manifold edge');
      edges.set(edge, previous === undefined ? direction : 0);
    }
    const a = vertex(positions, indices[i]), b = vertex(positions, indices[i + 1]), c = vertex(positions, indices[i + 2]);
    const normal = cross3(sub3(b, a), sub3(c, a));
    const magnitude = Math.hypot(...normal);
    if (!(magnitude > 0)) throw new InvalidOsteotomySurface('Degenerate triangle after float32 conversion');
    volume6 += dot3(sub3(a, origin), normal);
    for (let j = 0; j < 3; j++) {
      view.setFloat32(offset + j * 4, normal[j] / magnitude, true);
      view.setFloat32(offset + 12 + j * 4, a[j], true);
      view.setFloat32(offset + 24 + j * 4, b[j], true);
      view.setFloat32(offset + 36 + j * 4, c[j], true);
    }
  }
  if (!(volume6 > 0)) throw new InvalidOsteotomySurface('Empty or inward-wound surface');
  for (const direction of edges.values()) {
    if (direction !== 0) throw new InvalidOsteotomySurface('Open fragment edge');
  }
  return bytes;
}

export function encodeOsteotomyFragmentStl(mesh: SurgicalTriMesh, transform: Rigid3): Uint8Array<ArrayBuffer> {
  return encodeSurface(placedMesh({ mesh, transform }));
}

function projection(positions: Float32Array, axis: Vec3): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const s = positions[i] * axis[0] + positions[i + 1] * axis[1] + positions[i + 2] * axis[2];
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
  }
  return [lo, hi];
}

/** Separate STL parts retain their planned coordinates. A cut-plane or bounds axis can prove their interiors disjoint. */
export async function prepareOsteotomyExport(
  intact: SurgicalTriMesh, fragments: readonly Fragment[], cuts: readonly { readonly normal: Vec3 }[],
): Promise<OsteotomyExport> {
  if (fragments.length !== cuts.length + 1 || cuts.length > 2) throw new InvalidOsteotomySurface('Incomplete split');
  if (!hasFragmentMotion(fragments)) {
    return { data: encodeSurface(intact).buffer, suffix: '.stl', possibleOverlap: false };
  }
  const parts = fragments.map(placedMesh);
  const files = parts.map((part, i) => ({
    name: i === 0 ? 'proximal.stl' : i === parts.length - 1 ? 'distal.stl' : 'middle.stl', bytes: encodeSurface(part),
  }));
  const possibleOverlap: string[][] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const axes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1],
        applyRotation3(fragments[i].transform, cuts[i].normal), applyRotation3(fragments[j].transform, cuts[i].normal)];
      const separated = axes.some(axis => {
        if (!(Math.hypot(...axis) > 0)) return false;
        const [loA, hiA] = projection(parts[i].positions, axis), [loB, hiB] = projection(parts[j].positions, axis);
        return hiA <= loB || hiB <= loA;
      });
      if (!separated) possibleOverlap.push([files[i].name, files[j].name]);
    }
  }
  const manifest = {
    units: 'mm', coordinateSystem: 'DICOM LPS', parts: files.map(file => file.name),
    geometry: 'Separate bone fragments in planned positions', wedgeMaterialRemoved: false, possibleOverlap,
  };
  const blob = zipStored([...files, { name: 'assembly.json', bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) }]);
  return { data: await blob.arrayBuffer(), suffix: '-fragments.zip', possibleOverlap: possibleOverlap.length > 0 };
}

export async function saveOsteotomyExport(
  prepared: Promise<OsteotomyExport>, name: string, fragmentCount: number, bridge: Pick<DesktopBridge, 'saveFile' | 'web'>,
  isCurrent: () => boolean,
): Promise<{ key: MessageKey; params?: MessageParams } | null> {
  try {
    const file = await prepared;
    if (!isCurrent()) return null;
    const saved = await bridge.saveFile(name + file.suffix, file.data);
    if (!isCurrent()) return null;
    if (!saved) return { key: 'view3d.exportCancelled' };
    if (file.suffix === '.stl') {
      return bridge.web ? { key: 'ortho3d.ost.stlDownloadStarted' }
        : { key: 'ortho3d.ost.stlExported', params: { kb: Math.round(file.data.byteLength / 1024) } };
    }
    const key = bridge.web
      ? file.possibleOverlap ? 'ortho3d.ost.fragmentOverlapDownloadStarted' : 'ortho3d.ost.fragmentDownloadStarted'
      : file.possibleOverlap ? 'ortho3d.ost.fragmentOverlapSaved' : 'ortho3d.ost.fragmentArchiveSaved';
    return { key, params: { count: fragmentCount } };
  } catch (cause) {
    if (!isCurrent()) return null;
    return cause instanceof InvalidOsteotomySurface ? { key: 'ortho3d.ost.invalidExportSurface' }
      : { key: 'view3d.stlFailed', params: { error: cause instanceof Error ? cause.message : String(cause) } };
  }
}
