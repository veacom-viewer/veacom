import * as THREE from 'three';
import type { CanalCenterline, SurgicalTriMesh } from '../../imaging/surgical/meshCodec';
import type { OsteotomyCutSpec } from '../../imaging/surgical/osteotomy3d';
import { dot3, type Rigid3 } from '../../imaging/surgical/se3';
import { disposeObject3D } from './sceneLayer';

// Cut membership is tested at the original patient coordinate, before the fragment
// transform or the scene's volume-centre offset. This clips triangles and line
// segments at the cut itself, without rebuilding either buffer during a plane drag.
function clipToFragment(material: THREE.Material, planes: Float32Array, fragment: number): void {
  const count = planes.length / 4;
  if (count === 0) return;
  material.customProgramCacheKey = () => `osteotomy-canal-${count}`;
  material.onBeforeCompile = shader => {
    shader.uniforms.canalCuts = { value: planes };
    shader.uniforms.canalFragment = { value: fragment };
    shader.vertexShader = `varying vec3 canalSourcePoint;\n${shader.vertexShader}`
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ncanalSourcePoint = position;');
    shader.fragmentShader = `
      varying vec3 canalSourcePoint;
      uniform vec4 canalCuts[${count}];
      uniform int canalFragment;
      ${shader.fragmentShader}`.replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        int owner = ${count};
        for (int i = 0; i < ${count}; ++i) {
          if (dot(canalCuts[i], vec4(canalSourcePoint, 1.0)) >= 0.0) {
            owner = i;
            break;
          }
        }
        if (owner != canalFragment) discard;
      `);
  };
}

function centerlineGeometry(centerline: CanalCenterline | null): THREE.BufferGeometry | null {
  const positions: number[] = [];
  for (const { stations } of centerline?.segments ?? []) {
    for (let i = 1; i < stations.length; ++i) {
      positions.push(...stations[i - 1].point, ...stations[i].point);
    }
  }
  if (!positions.length) return null;
  return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
}

export class OsteotomyCanal {
  readonly group = new THREE.Group();
  private shell: SurgicalTriMesh | null = null;
  private centerline: CanalCenterline | null = null;
  private planes = new Float32Array(0);

  sync(shell: SurgicalTriMesh | null, centerline: CanalCenterline | null, cuts: readonly OsteotomyCutSpec[],
    transforms: readonly Rigid3[], visible: boolean): void {
    if (this.shell !== shell || this.centerline !== centerline || this.planes.length !== cuts.length * 4) {
      this.dispose();
      this.shell = shell;
      this.centerline = centerline;
      this.planes = new Float32Array(cuts.length * 4);
      let shellGeometry: THREE.BufferGeometry | null = null;
      if (shell?.indices.length) {
        shellGeometry = new THREE.BufferGeometry();
        shellGeometry.setAttribute('position', new THREE.BufferAttribute(shell.positions, 3));
        shellGeometry.setIndex(new THREE.BufferAttribute(shell.indices, 1));
        shellGeometry.computeVertexNormals();
      }
      const lineGeometry = centerlineGeometry(centerline);
      if (shellGeometry || lineGeometry) {
        for (let i = 0; i <= cuts.length; ++i) {
          const piece = new THREE.Group();
          if (shellGeometry) {
            const mat = new THREE.MeshStandardMaterial({
              color: 0x60a5fa, emissive: 0x60a5fa, emissiveIntensity: 0.12, roughness: 0.4,
              metalness: 0.05, transparent: true, opacity: 0.24, depthWrite: false,
            });
            clipToFragment(mat, this.planes, i);
            piece.add(new THREE.Mesh(shellGeometry, mat));
          }
          if (lineGeometry) {
            const mat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95 });
            clipToFragment(mat, this.planes, i);
            piece.add(new THREE.LineSegments(lineGeometry, mat));
          }
          this.group.add(piece);
        }
      }
    }

    this.group.visible = visible;
    for (let i = 0; i < cuts.length; ++i) {
      const { origin, normal } = cuts[i];
      this.planes.set(normal, 4 * i);
      this.planes[4 * i + 3] = -dot3(origin, normal);
    }
    for (let i = 0; i < this.group.children.length; ++i) {
      const piece = this.group.children[i];
      const transform = transforms.at(i);
      piece.visible = Boolean(transform);
      if (transform) {
        piece.position.set(...transform.translation);
        piece.quaternion.set(...transform.rotation);
      }
    }
  }

  dispose(): void {
    disposeObject3D(this.group);
    this.group.remove(...this.group.children);
    this.shell = null;
    this.centerline = null;
    this.planes = new Float32Array(0);
  }
}
