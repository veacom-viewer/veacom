// Renders synchronized 3D-to-2D MPR cross-section contours (cutting planes, axes, landmarks, IM nail cylinders,
// and bone/canal meshes) over a 2D Viewport pane from `surgicalSceneStore`.
import type { Series, ViewState } from '../model';
import { getPlaneFrame, isProjection, worldToScreen, type ScreenMapping } from '../imaging/geometry';
import { slicePrimitivesWithMpr } from '../imaging/surgical/mprSlice';
import { surgicalSceneKey, useSurgicalPrimitives } from '../ui/scene3d/surgicalSceneStore';

export function SurgicalMprOverlay({ series, view, mapping }: {
  series: Series;
  view: ViewState;
  mapping: ScreenMapping;
}) {
  const scopeKey = surgicalSceneKey(series);
  const primitives = useSurgicalPrimitives(scopeKey);
  if (!primitives.length || !series.canReconstruct || isProjection(series, view)) return null;
  const frame = getPlaneFrame(series, view);
  const contours = slicePrimitivesWithMpr(primitives, frame);
  if (!contours.length) return null;

  return <g data-testid="surgical-mpr-overlay" pointerEvents="none">
    {contours.map(contour => {
      const screenPts = contour.points.map(pt => worldToScreen(mapping, pt));
      if (contour.kind === 'point') {
        const [x, y] = screenPts[0];
        const radiusPx = Math.max(3.5, Math.min(10, (contour.radiusMm ?? 2) * mapping.pixelsPerMm));
        return <g key={contour.id} data-surgical-contour={contour.id}>
          <circle cx={x} cy={y} r={radiusPx} fill="none" stroke="#000" strokeWidth={3.5} opacity={0.65} />
          <circle cx={x} cy={y} r={radiusPx} fill={contour.color} fillOpacity={0.25} stroke={contour.color} strokeWidth={1.6} />
          {contour.label && <text x={x + radiusPx + 5} y={y + 4} fill={contour.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{contour.label}</text>}
        </g>;
      }
      const pointsAttr = screenPts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const [lx, ly] = screenPts[0];
      if (contour.kind === 'polygon') {
        return <g key={contour.id} data-surgical-contour={contour.id}>
          <polygon points={pointsAttr} fill={contour.fill ?? 'none'} stroke="#000" strokeWidth={3.2} opacity={0.55} />
          <polygon points={pointsAttr} fill={contour.fill ?? 'none'} stroke={contour.color} strokeWidth={1.6} strokeDasharray={contour.dashed ? '5 4' : undefined} />
          {contour.label && <text x={lx + 6} y={ly - 6} fill={contour.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{contour.label}</text>}
        </g>;
      }
      return <g key={contour.id} data-surgical-contour={contour.id}>
        <polyline points={pointsAttr} fill="none" stroke="#000" strokeWidth={3.2} opacity={0.55} />
        <polyline points={pointsAttr} fill="none" stroke={contour.color} strokeWidth={1.6} strokeDasharray={contour.dashed ? '6 4' : undefined} />
        {contour.label && <text x={lx + 6} y={ly - 6} fill={contour.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{contour.label}</text>}
      </g>;
    })}
  </g>;
}
