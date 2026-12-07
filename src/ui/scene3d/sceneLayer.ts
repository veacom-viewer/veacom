// Domain-agnostic 3D overlay host for VolumeView: manages specialty Three.js layers (cochlear view, ortho 3D,
// spine, trauma) with shared lighting, bone-volume dimming, anti-overlap screen-projected labels, and leak-free
// GPU resource disposal.
import * as THREE from 'three';
import type { Vec3 } from '../../model';

export interface SceneLabelAnchor {
  /** Stable key within the owning layer. */
  readonly key: string;
  /** World position in patient mm (DICOM LPS). */
  readonly point: Vec3;
  /** Text displayed beside the anchor (already localized, or empty if caller renders by key). */
  readonly text?: string;
  /** Optional colour accent CSS string. */
  readonly color?: string;
  /** Optional estimated character width for anti-overlap boxing. */
  readonly charCount?: number;
}

export interface ProjectedSceneLabel {
  readonly id: string;
  readonly layerId: string;
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly text?: string;
  readonly color?: string;
}

export interface ScenePointerRay {
  /** Ray origin in patient-mm coordinates (DICOM LPS). */
  readonly origin: Vec3;
  /** Unit ray direction in patient-mm coordinates. */
  readonly direction: Vec3;
}

export interface ScenePointerContext {
  readonly ray: ScenePointerRay;
  /** Camera position in patient-mm coordinates (shifted by +volumeCenter). */
  readonly cameraPosition: Vec3;
  /** Unit camera forward direction (from camera toward scene). */
  readonly cameraForward: Vec3;
  /** Perspective vertical field of view in degrees. */
  readonly fovDeg: number;
  /** Viewport height in CSS pixels. */
  readonly viewportHeight: number;
  /** Optional bone-isosurface ray picker returning the first cortical hit in patient mm. */
  readonly pickSurface: () => Vec3 | null;
}

export interface SceneHoverResult {
  readonly cursor: string | null;
  /** True when the layer's visual hover highlight changed and requires a 3D redraw even if the cursor string did not change. */
  readonly redraw?: boolean;
}

export interface ScenePointerHandler {
  /** Return true to claim the pointer down + subsequent drag, suppressing VolumeView camera orbit/pick. */
  onPointerDown?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
  /** Invoked imperatively on each pointer move while claimed (must avoid VolumeView React re-renders). */
  onPointerMove?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
  /** Invoked on pointer up to commit the completed gesture. */
  onPointerUp?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
  /** Invoked on pointer cancel to roll back an in-progress gesture without committing. */
  onPointerCancel?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
  /** Invoked on a still left click (pointer down + up without orbit/pan drag) when no handle claimed the press. */
  onPointerClick?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
  /** Optional hover check when no drag is active; returns preferred CSS cursor / redraw flag, or null. */
  onPointerHover?: (ctx: ScenePointerContext) => SceneHoverResult | string | null;
}

export interface SceneLayer {
  readonly id: string;
  /** Root Three.js group in patient-mm coordinates (VolumeView shifts by -volumeCenter automatically). */
  readonly group: THREE.Group;
  /** Whether the layer currently draws and projects labels. */
  visible: boolean;
  /** Bone raymarch opacity behind this layer when visible (`0` hides raymarch, `1` leaves bone undimmed). */
  boneOpacity?: number;
  /** Optional per-frame hook invoked before rendering (for imperative gizmos or camera-facing handles). */
  onBeforeRender?: (camera: THREE.PerspectiveCamera) => void;
  /** Optional patient-mm label anchors projected to screen pixels with anti-overlap culling. */
  labels?: () => readonly SceneLabelAnchor[];
  /** Optional pointer interaction handler claimed before VolumeView's orbit/pick controls. */
  interaction?: ScenePointerHandler;
  /** Release all GPU geometries, materials, and textures owned by this layer. */
  dispose: () => void;
}

/** Recursively disposes every unique BufferGeometry, Material, and Material texture in a Three.js object subtree. */
export function disposeObject3D(root: THREE.Object3D): { geometries: number; materials: number; textures: number } {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  const collectMaterial = (mat: THREE.Material) => {
    if (materials.has(mat)) return;
    materials.add(mat);
    for (const value of Object.values(mat)) {
      if (value instanceof THREE.Texture) textures.add(value);
    }
    if (mat instanceof THREE.ShaderMaterial) {
      for (const uniform of Object.values(mat.uniforms)) {
        if (uniform.value instanceof THREE.Texture) textures.add(uniform.value);
      }
    }
  };

  root.traverse(obj => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      if (obj.geometry instanceof THREE.BufferGeometry) geometries.add(obj.geometry);
      const mat: unknown = obj.material;
      if (Array.isArray(mat)) {
        for (const item of mat) if (item instanceof THREE.Material) collectMaterial(item);
      } else if (mat instanceof THREE.Material) {
        collectMaterial(mat);
      }
    }
  });

  for (const tex of textures) tex.dispose();
  for (const mat of materials) mat.dispose();
  for (const geo of geometries) geo.dispose();
  return { geometries: geometries.size, materials: materials.size, textures: textures.size };
}

/** Projects patient-mm label anchors from all visible layers onto canvas pixels, omitting labels that would overlap earlier ones. */
export function projectSceneLabels(
  layers: Iterable<SceneLayer>,
  camera: THREE.Camera,
  volumeCenter: THREE.Vector3,
  width: number,
  height: number,
): ProjectedSceneLabel[] {
  const out: ProjectedSceneLabel[] = [];
  const boxes: Array<[number, number, number, number]> = [];
  const scratch = new THREE.Vector3();

  for (const layer of layers) {
    if (!layer.visible || !layer.labels) continue;
    for (const anchor of layer.labels()) {
      scratch.set(anchor.point[0], anchor.point[1], anchor.point[2]).sub(volumeCenter).project(camera);
      if (scratch.z < -1 || scratch.z > 1 || Math.abs(scratch.x) > 1 || Math.abs(scratch.y) > 1) continue;
      const x = Math.round((scratch.x + 1) * width / 2);
      const y = Math.round((1 - scratch.y) * height / 2);
      const chars = anchor.charCount ?? Math.max(4, anchor.text?.length ?? 5);
      const half = (chars * 7 + 14) / 2;
      const box: [number, number, number, number] = [x - half, y - 29, x + half, y - 7];
      if (boxes.some(other => box[0] < other[2] && other[0] < box[2] && box[1] < other[3] && other[1] < box[3])) continue;
      boxes.push(box);
      out.push({ id: `${layer.id}:${anchor.key}`, layerId: layer.id, key: anchor.key, x, y, text: anchor.text, color: anchor.color });
    }
  }
  return out;
}

/** Equality check preventing redundant React label-array state commits when projected screen coordinates did not move. */
export function sameProjectedLabels(a: readonly ProjectedSceneLabel[], b: readonly ProjectedSceneLabel[]): boolean {
  return a.length === b.length && a.every((item, i) => {
    const other = b[i];
    return item.id === other.id && item.x === other.x && item.y === other.y && item.text === other.text && item.color === other.color;
  });
}

/**
 * Manages all pluggable 3D SceneLayers inside VolumeView: owns the overlay Three.js scene, camera-relative key/rim
 * lighting, bone-volume dim pass, layer lifecycle (replace/update/remove with deterministic GPU disposal), and label
 * projection.
 */
export class SceneLayerRegistry {
  readonly scene: THREE.Scene;
  readonly root: THREE.Group;
  readonly dimScene: THREE.Scene;
  readonly dimCamera: THREE.OrthographicCamera;
  readonly dimGeometry: THREE.PlaneGeometry;
  readonly dimMaterial: THREE.MeshBasicMaterial;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;
  private readonly lightRight = new THREE.Vector3();
  private readonly lightUp = new THREE.Vector3();
  private readonly center: THREE.Vector3;
  private readonly layers = new Map<string, SceneLayer>();

  constructor(volumeCenter: THREE.Vector3, backgroundRgb: readonly [number, number, number]) {
    this.center = volumeCenter.clone();
    this.scene = new THREE.Scene();
    this.root = new THREE.Group();
    this.root.position.copy(volumeCenter).negate();
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    this.rimLight = new THREE.DirectionalLight(0xbcd4ff, 0.55);
    this.scene.add(
      new THREE.HemisphereLight(0xffffff, 0x30343c, 1.15),
      this.keyLight, this.keyLight.target,
      this.rimLight, this.rimLight.target,
      this.root,
    );
    const background = new THREE.Color().setRGB(backgroundRgb[0], backgroundRgb[1], backgroundRgb[2], THREE.SRGBColorSpace);
    this.dimGeometry = new THREE.PlaneGeometry(2, 2);
    this.dimMaterial = new THREE.MeshBasicMaterial({ color: background, transparent: true, depthTest: false, depthWrite: false });
    this.dimScene = new THREE.Scene();
    this.dimCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.dimCamera.position.z = 0.5;
    this.dimScene.add(new THREE.Mesh(this.dimGeometry, this.dimMaterial));
  }

  get size(): number { return this.layers.size; }

  getLayer(id: string): SceneLayer | undefined { return this.layers.get(id); }

  /** Mounts or replaces a layer by `layer.id`, disposing any previously mounted layer with the same id. */
  setLayer(layer: SceneLayer): void {
    const existing = this.layers.get(layer.id);
    if (existing) {
      this.root.remove(existing.group);
      existing.dispose();
    }
    layer.group.visible = layer.visible;
    this.layers.set(layer.id, layer);
    this.root.add(layer.group);
  }

  /** Updates visibility or bone-volume dimming of an existing layer without recreating its GPU meshes. */
  updateLayer(id: string, patch: { visible?: boolean; boneOpacity?: number }): boolean {
    const layer = this.layers.get(id);
    if (!layer) return false;
    if (patch.visible !== undefined) {
      layer.visible = patch.visible;
      layer.group.visible = patch.visible;
    }
    if (patch.boneOpacity !== undefined) layer.boneOpacity = patch.boneOpacity;
    return true;
  }

  /** Removes and disposes one layer by id. */
  removeLayer(id: string): boolean {
    const existing = this.layers.get(id);
    if (!existing) return false;
    this.root.remove(existing.group);
    this.layers.delete(id);
    existing.dispose();
    return true;
  }

  /** Iterates all currently visible mounted layers in registration order. */
  visibleLayers(): SceneLayer[] {
    const out: SceneLayer[] = [];
    for (const layer of this.layers.values()) if (layer.visible) out.push(layer);
    return out;
  }

  hasVisibleLayers(): boolean {
    for (const layer of this.layers.values()) if (layer.visible) return true;
    return false;
  }

  /** Effective raymarch bone opacity across all currently visible layers (1 when none dim the bone). */
  effectiveBoneOpacity(): number {
    let minOpacity = 1;
    for (const layer of this.layers.values()) {
      if (!layer.visible) continue;
      if (layer.boneOpacity !== undefined) minOpacity = Math.min(minOpacity, Math.max(0, Math.min(1, layer.boneOpacity)));
    }
    return minOpacity;
  }

  /** Renders the dim quad (when `boneOpacity < 1`) and all visible 3D layers over the active WebGLRenderer. */
  render(
    renderer: Pick<THREE.WebGLRenderer, 'autoClear' | 'render' | 'clearDepth'>,
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    distance: number,
  ): void {
    if (!this.hasVisibleLayers()) return;
    const boneOpacity = this.effectiveBoneOpacity();
    for (const layer of this.layers.values()) {
      if (layer.visible) layer.onBeforeRender?.(camera);
    }
    renderer.autoClear = false;
    if (boneOpacity < 1) {
      this.dimMaterial.opacity = 1 - boneOpacity;
      renderer.render(this.dimScene, this.dimCamera);
    }
    renderer.clearDepth();
    this.lightRight.setFromMatrixColumn(camera.matrixWorld, 0);
    this.lightUp.setFromMatrixColumn(camera.matrixWorld, 1);
    this.keyLight.position.copy(camera.position).addScaledVector(this.lightUp, distance * 0.6).addScaledVector(this.lightRight, distance * 0.4);
    this.keyLight.target.position.copy(target);
    this.rimLight.position.copy(target).multiplyScalar(2).sub(camera.position);
    this.rimLight.target.position.copy(target);
    renderer.render(this.scene, camera);
    renderer.autoClear = true;
  }

  projectLabels(camera: THREE.Camera, width: number, height: number): ProjectedSceneLabel[] {
    return projectSceneLabels(this.layers.values(), camera, this.center, width, height);
  }

  /** Removes and disposes all mounted layers plus the host's own dim-pass resources. */
  dispose(): void {
    for (const layer of this.layers.values()) {
      this.root.remove(layer.group);
      layer.dispose();
    }
    this.layers.clear();
    this.dimGeometry.dispose();
    this.dimMaterial.dispose();
  }
}
