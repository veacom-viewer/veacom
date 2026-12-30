// Pure SVG projection helper for 3D-to-2D MPR surgical overlays: groups closed loops from the same
// mesh primitive into one compound `evenodd` SVG path so hollow cortical/endosteal shells never paint
// over their central medullary canal.
import type { Series, ViewState } from '../../model';
import { getPlaneFrame, isProjection, screenMapping, worldToScreen, type ScreenMapping } from '../../imaging/geometry';
import { slicePrimitivesWithMpr, type SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';

export interface SurgicalOverlayViewStore {
  get(): ViewState;
  subscribePlacement(listener: () => void): () => void;
}

export type SurgicalOverlayShape =
  | {
    readonly id: string;
    readonly kind: 'point';
    readonly x: number;
    readonly y: number;
    readonly radiusPx: number;
    readonly color: string;
    readonly label?: string;
  }
  | {
    readonly id: string;
    readonly kind: 'path';
    readonly d: string;
    readonly fill: string;
    readonly fillRule: 'evenodd';
    readonly color: string;
    readonly dashed?: boolean;
    readonly label?: string;
    readonly labelX: number;
    readonly labelY: number;
  }
  | {
    readonly id: string;
    readonly kind: 'polygon' | 'polyline';
    readonly pointsAttr: string;
    readonly fill: string;
    readonly color: string;
    readonly dashed?: boolean;
    readonly label?: string;
    readonly labelX: number;
    readonly labelY: number;
  };

function closedSubpath(points: readonly (readonly [number, number])[]): string {
  return `${points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} Z`;
}

/** Projects all 3D surgical primitives onto the live displayed MPR slice as ready-to-render SVG shapes. */
export function buildSurgicalOverlayShapes(
  series: Series,
  liveView: ViewState,
  primitives: readonly SurgicalPrimitive3D[],
  mapping: ScreenMapping,
  dimensions?: readonly [number, number],
  useLiveMapping = false,
): SurgicalOverlayShape[] {
  if (!primitives.length || !series.canReconstruct || isProjection(series, liveView)) return [];
  const activeMapping = useLiveMapping && dimensions
    ? screenMapping(series, liveView, dimensions[0], dimensions[1])
    : mapping;
  const frame = getPlaneFrame(series, liveView);
  const contours = slicePrimitivesWithMpr(primitives, frame);
  if (!contours.length) return [];

  const shapes: SurgicalOverlayShape[] = [];
  const meshGroups = new Map<string, {
    id: string;
    subpaths: string[];
    color: string;
    fill: string;
    dashed?: boolean;
    label?: string;
    labelX: number;
    labelY: number;
  }>();

  for (const contour of contours) {
    const screenPts = contour.points.map(pt => worldToScreen(activeMapping, pt));
    if (contour.kind === 'polygon' && contour.groupId) {
      let group = meshGroups.get(contour.groupId);
      if (!group) {
        const [lx, ly] = screenPts[0];
        group = {
          id: contour.groupId,
          subpaths: [],
          color: contour.color,
          fill: contour.fill ?? 'none',
          dashed: contour.dashed,
          label: contour.label,
          labelX: lx,
          labelY: ly,
        };
        meshGroups.set(contour.groupId, group);
        // Reserve stable output slot; populated after loop finishes.
        shapes.push({
          id: contour.groupId,
          kind: 'path',
          d: '',
          fill: group.fill,
          fillRule: 'evenodd',
          color: group.color,
          dashed: group.dashed,
          label: group.label,
          labelX: lx,
          labelY: ly,
        });
      }
      group.subpaths.push(closedSubpath(screenPts));
      if (!group.label && contour.label) group.label = contour.label;
      continue;
    }

    if (contour.kind === 'point') {
      const [x, y] = screenPts[0];
      const radiusPx = Math.max(3.5, Math.min(10, (contour.radiusMm ?? 2) * activeMapping.pixelsPerMm));
      shapes.push({
        id: contour.id,
        kind: 'point',
        x,
        y,
        radiusPx,
        color: contour.color,
        label: contour.label,
      });
      continue;
    }

    const pointsAttr = screenPts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const [lx, ly] = screenPts[0];
    shapes.push({
      id: contour.id,
      kind: contour.kind,
      pointsAttr,
      fill: contour.kind === 'polygon' ? (contour.fill ?? 'none') : 'none',
      color: contour.color,
      dashed: contour.dashed,
      label: contour.label,
      labelX: lx,
      labelY: ly,
    });
  }

  for (let i = 0; i < shapes.length; i++) {
    const item = shapes[i];
    if (item.kind === 'path') {
      const group = meshGroups.get(item.id);
      if (group) {
        shapes[i] = { ...item, d: group.subpaths.join(' '), label: group.label };
      }
    }
  }
  return shapes;
}
