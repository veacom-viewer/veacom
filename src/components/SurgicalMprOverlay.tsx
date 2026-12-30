// Renders synchronized 3D-to-2D MPR cross-section contours (cutting planes, axes, landmarks, IM nail cylinders,
// and bone/canal meshes) over a 2D Viewport pane from `surgicalSceneStore`.
import { useSyncExternalStore } from 'react';
import type { Series, ViewState } from '../model';
import type { ScreenMapping } from '../imaging/geometry';
import { surgicalSceneKey, useSurgicalPrimitives } from '../ui/scene3d/surgicalSceneStore';
import { buildSurgicalOverlayShapes, type SurgicalOverlayViewStore } from '../ui/scene3d/surgicalMprOverlay';

const noopSubscribe = () => () => {};

export function SurgicalMprOverlay({ series, view, mapping, viewStore, dimensions }: {
  series: Series;
  view: ViewState;
  mapping: ScreenMapping;
  viewStore?: SurgicalOverlayViewStore;
  dimensions?: readonly [number, number];
}) {
  const scopeKey = surgicalSceneKey(series);
  const primitives = useSurgicalPrimitives(scopeKey);
  const liveView = useSyncExternalStore(
    listener => (viewStore ? viewStore.subscribePlacement(listener) : noopSubscribe()),
    () => (viewStore ? viewStore.get() : view),
  );
  const shapes = buildSurgicalOverlayShapes(series, liveView, primitives, mapping, dimensions, Boolean(viewStore));
  if (!shapes.length) return null;

  return <g data-testid="surgical-mpr-overlay" pointerEvents="none">
    {shapes.map(shape => {
      if (shape.kind === 'path') {
        return <g key={shape.id} data-surgical-contour={shape.id}>
          <path d={shape.d} fill="none" stroke="#000" strokeWidth={3.2} opacity={0.55} />
          <path d={shape.d} fill={shape.fill} fillRule={shape.fillRule} stroke={shape.color} strokeWidth={1.6} strokeDasharray={shape.dashed ? '5 4' : undefined} />
          {shape.label && <text x={shape.labelX + 6} y={shape.labelY - 6} fill={shape.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{shape.label}</text>}
        </g>;
      }
      if (shape.kind === 'point') {
        return <g key={shape.id} data-surgical-contour={shape.id}>
          <circle cx={shape.x} cy={shape.y} r={shape.radiusPx} fill="none" stroke="#000" strokeWidth={3.5} opacity={0.65} />
          <circle cx={shape.x} cy={shape.y} r={shape.radiusPx} fill={shape.color} fillOpacity={0.25} stroke={shape.color} strokeWidth={1.6} />
          {shape.label && <text x={shape.x + shape.radiusPx + 5} y={shape.y + 4} fill={shape.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{shape.label}</text>}
        </g>;
      }
      if (shape.kind === 'polygon') {
        return <g key={shape.id} data-surgical-contour={shape.id}>
          <polygon points={shape.pointsAttr} fill="none" stroke="#000" strokeWidth={3.2} opacity={0.55} />
          <polygon points={shape.pointsAttr} fill={shape.fill} stroke={shape.color} strokeWidth={1.6} strokeDasharray={shape.dashed ? '5 4' : undefined} />
          {shape.label && <text x={shape.labelX + 6} y={shape.labelY - 6} fill={shape.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{shape.label}</text>}
        </g>;
      }
      return <g key={shape.id} data-surgical-contour={shape.id}>
        <polyline points={shape.pointsAttr} fill="none" stroke="#000" strokeWidth={3.2} opacity={0.55} />
        <polyline points={shape.pointsAttr} fill="none" stroke={shape.color} strokeWidth={1.6} strokeDasharray={shape.dashed ? '6 4' : undefined} />
        {shape.label && <text x={shape.labelX + 6} y={shape.labelY - 6} fill={shape.color} fontSize={11} fontWeight={600} stroke="#000" strokeWidth={2.5} paintOrder="stroke">{shape.label}</text>}
      </g>;
    })}
  </g>;
}
