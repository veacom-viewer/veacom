// Types for the part of three.js that src/components/VolumeView.tsx and the inner ear's drawing (src/ui/innerEarScene.ts) use. @types/three would add seven packages to the
// install, a physics engine among them, for these few classes. Signatures follow @types/three 0.187; when the volume
// view uses more of three, declare it here.
declare module 'three' {
  export const RedFormat: number;
  export const RedIntegerFormat: number;
  export const UnsignedByteType: number;
  export const ShortType: number;
  export const UnsignedShortType: number;
  export const FloatType: number;
  export const NearestFilter: number;
  export const LinearFilter: number;
  export const GLSL3: string;
  export const DoubleSide: number;
  export const SRGBColorSpace: 'srgb';

  export class Color {
    constructor(hex?: number);
    r: number;
    g: number;
    b: number;
    setRGB(r: number, g: number, b: number, colorSpace?: string): this;
    lerp(color: Color, alpha: number): this;
  }

  export namespace MathUtils {
    function degToRad(degrees: number): number;
  }

  export class Vector3 {
    constructor(x?: number, y?: number, z?: number);
    x: number;
    y: number;
    z: number;
    set(x: number, y: number, z: number): this;
    copy(v: Vector3): this;
    clone(): this;
    add(v: Vector3): this;
    sub(v: Vector3): this;
    addScalar(s: number): this;
    addScaledVector(v: Vector3, s: number): this;
    subVectors(a: Vector3, b: Vector3): this;
    lerpVectors(a: Vector3, b: Vector3, alpha: number): this;
    crossVectors(a: Vector3, b: Vector3): this;
    multiplyScalar(s: number): this;
    divideScalar(s: number): this;
    setScalar(s: number): this;
    negate(): this;
    dot(v: Vector3): number;
    applyAxisAngle(axis: Vector3, angle: number): this;
    applyMatrix4(m: Matrix4): this;
    project(camera: Camera): this;
    unproject(camera: Camera): this;
    setFromMatrixColumn(m: Matrix4, index: number): this;
    normalize(): this;
    length(): number;
    distanceTo(v: Vector3): number;
    toArray(): [number, number, number];
  }

  export class Matrix4 {
    set(
      n11: number, n12: number, n13: number, n14: number, n21: number, n22: number, n23: number, n24: number,
      n31: number, n32: number, n33: number, n34: number, n41: number, n42: number, n43: number, n44: number,
    ): this;
    copy(m: Matrix4): this;
    clone(): Matrix4;
    invert(): this;
    determinant(): number;
    multiplyMatrices(a: Matrix4, b: Matrix4): this;
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export class Raycaster {
    constructor(origin?: Vector3, direction?: Vector3, near?: number, far?: number);
    near: number;
    far: number;
    set(origin: Vector3, direction: Vector3): void;
    intersectObjects(objects: Object3D[], recursive?: boolean): Array<{ distance: number; object: Object3D }>;
  }

  export class Box3 {
    constructor(min?: Vector3, max?: Vector3);
  }

  export class Object3D {
    position: Vector3;
    scale: Vector3;
    up: Vector3;
    matrixWorld: Matrix4;
    frustumCulled: boolean;
    visible: boolean;
    renderOrder: number;
    add(...objects: Object3D[]): this;
    remove(...objects: Object3D[]): this;
    lookAt(vector: Vector3): void;
    traverse(callback: (object: Object3D) => void): void;
    updateMatrixWorld(force?: boolean): void;
  }

  export class Camera extends Object3D {
    matrixWorldInverse: Matrix4;
    projectionMatrix: Matrix4;
  }

  export class PerspectiveCamera extends Camera {
    constructor(fov?: number, aspect?: number, near?: number, far?: number);
    fov: number;
    aspect: number;
    updateProjectionMatrix(): void;
  }

  export class OrthographicCamera extends Camera {
    constructor(left?: number, right?: number, top?: number, bottom?: number, near?: number, far?: number);
  }

  export class Scene extends Object3D {}

  export class Group extends Object3D {}

  export class DirectionalLight extends Object3D {
    constructor(color?: number, intensity?: number);
    target: Object3D;
  }

  export class HemisphereLight extends Object3D {
    constructor(skyColor?: number, groundColor?: number, intensity?: number);
  }

  export class BufferAttribute {
    constructor(array: Float32Array | Uint32Array | Uint16Array | Int8Array, itemSize: number, normalized?: boolean);
    array: ArrayLike<number>;
  }

  export class BufferGeometry {
    attributes: Record<string, BufferAttribute>;
    index: BufferAttribute | null;
    setAttribute(name: string, attribute: BufferAttribute): this;
    setIndex(index: BufferAttribute | number[] | null): this;
    setFromPoints(points: Vector3[]): this;
    computeVertexNormals(): void;
    dispose(): void;
  }

  export class BoxGeometry extends BufferGeometry {
    constructor(width?: number, height?: number, depth?: number);
  }

  export class PlaneGeometry extends BufferGeometry {
    constructor(width?: number, height?: number);
  }

  export class SphereGeometry extends BufferGeometry {
    constructor(radius?: number, widthSegments?: number, heightSegments?: number);
  }

  export class TorusGeometry extends BufferGeometry {
    constructor(radius?: number, tube?: number, radialSegments?: number, tubularSegments?: number);
  }

  export class Material {
    opacity: number;
    transparent: boolean;
    depthWrite: boolean;
    set needsUpdate(value: boolean);
    onBeforeCompile: (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, IUniform> }) => void;
    customProgramCacheKey: () => string;
    dispose(): void;
  }

  export interface MeshBasicMaterialParameters {
    color?: number | Color;
    wireframe?: boolean;
    transparent?: boolean;
    opacity?: number;
    depthTest?: boolean;
    depthWrite?: boolean;
  }

  export class MeshBasicMaterial extends Material {
    constructor(parameters?: MeshBasicMaterialParameters);
  }

  export interface MeshStandardMaterialParameters {
    color?: number | Color;
    map?: Texture | null;
    roughness?: number;
    metalness?: number;
    emissive?: number | Color;
    emissiveIntensity?: number;
    side?: number;
    vertexColors?: boolean;
    transparent?: boolean;
    opacity?: number;
    depthWrite?: boolean;
  }

  export class MeshStandardMaterial extends Material {
    constructor(parameters?: MeshStandardMaterialParameters);
  }

  export class LineBasicMaterial extends Material {
    constructor(parameters?: { color?: number | Color; transparent?: boolean; opacity?: number });
  }

  export interface IUniform<T = unknown> {
    value: T;
  }

  export class ShaderMaterial extends Material {
    uniforms: Record<string, IUniform>;
    constructor(parameters?: {
      glslVersion?: string | null;
      uniforms?: Record<string, IUniform>;
      vertexShader?: string;
      fragmentShader?: string;
      depthTest?: boolean;
      depthWrite?: boolean;
    });
  }

  export class Mesh extends Object3D {
    constructor(geometry?: BufferGeometry, material?: Material | Material[]);
    geometry: BufferGeometry;
    material: Material | Material[];
  }

  export class Line extends Object3D {
    constructor(geometry?: BufferGeometry, material?: Material | Material[]);
    geometry: BufferGeometry;
    material: Material | Material[];
  }

  export class Points extends Object3D {
    constructor(geometry?: BufferGeometry, material?: Material | Material[]);
    geometry: BufferGeometry;
    material: Material | Material[];
  }

  export class Texture {
    format: number;
    type: number;
    internalFormat: string | null;
    minFilter: number;
    magFilter: number;
    unpackAlignment: number;
    set needsUpdate(value: boolean);
    dispose(): void;
  }

  export class DataTexture extends Texture {
    constructor(data?: ArrayBufferView | null, width?: number, height?: number);
  }

  export class Data3DTexture extends Texture {
    constructor(data?: ArrayBufferView | null, width?: number, height?: number, depth?: number);
  }

  export class WebGLRenderer {
    constructor(parameters?: {
      canvas?: HTMLCanvasElement | OffscreenCanvas;
      antialias?: boolean;
      alpha?: boolean;
      powerPreference?: WebGLPowerPreference;
    });
    debug: {
      onShaderError:
        | ((gl: WebGLRenderingContext, program: WebGLProgram, glVertexShader: WebGLShader, glFragmentShader: WebGLShader) => void)
        | null;
    };
    autoClear: boolean;
    getContext(): WebGLRenderingContext | WebGL2RenderingContext;
    setClearColor(color: Color | number | string, alpha?: number): void;
    clear(color?: boolean, depth?: boolean, stencil?: boolean): void;
    clearDepth(): void;
    setPixelRatio(value: number): void;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    render(scene: Object3D, camera: Camera): void;
    copyTextureToTexture(source: Texture, destination: Texture, sourceRegion?: Box3 | null, destinationPosition?: Vector3 | null): void;
    dispose(): void;
  }
}
