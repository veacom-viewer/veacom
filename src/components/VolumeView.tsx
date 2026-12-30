import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import * as THREE from 'three';
import type { Annotation, Plane, Vec3, ViewState, Volume, VolumeViewProps } from '../model';
import { segmentationTexture, type SegmentationTexture } from '../imaging/segmentation';
import { storedUnit } from '../imaging/annotations';
import Viewport from './Viewport';
import { getPlaneFrame, isProjection, screenMapping, screenToWorld, sliceAtWorld, sliceCount, sourceFrameSeries, worldToScreen, type PlaneFrame } from '../imaging/geometry';
import {
  carveSphere, createPaddingMask, extractStlAsync, fullCrop, indexToPatient, patientToIndex,
  pickSurface, restoreCarve, annotationToVoiKey, buildVoiMaskAsync, buildVisibleRegionMaskAsync, interpolateVoiOutline,
  type CropBounds, type VoiSelection, type VoiKey,
} from '../imaging/volume3d';
import { buildDisplayVolume, coarseGrid, downsampleLabelSubbox, fullToDisplayCoord, syncDisplayMaskBox } from '../imaging/volumeBricks';
import { MAX_SEGMENT_COLORS, rayMarchFragment, rayMarchVertex } from '../imaging/volumeRayMarch';
import { residencyManager } from '../domain/residencyManager';
import { LoaderCircle, X } from './icons';
import { errorMessage, LocalizedError } from '../i18n';
import { useTranslation } from '../i18n/react';
import { focusOnMount } from '../ui/navigation';
import { warningTexts } from '../i18n/core';
import { usage, type GestureHandle } from '../usage/tracker';
import { InnerEarPanel } from './InnerEarPanel';
import type { CochleaScene } from '../imaging/cochleaScene';
import { findEars, runInnerEar, SEARCH_MM, type Ears, type InnerEarResult, type InnerEarStage } from '../ui/innerEar3d';
import { holdsBothEars } from '../imaging/earFinder';
import { axisView, innerEarDrawing, WALL_MARKS, type InnerEarDrawing } from '../ui/innerEarScene';
import { ease } from '../ui/cameraView';

type InteractionMode = 'orbit' | 'burr' | 'pick';
type Stroke = Uint32Array[];
interface Marker { x: number; y: number; visible: boolean; outsideCrop: boolean; }
/** The view cut at a slice, in patient mm: a point of the slice, the unit direction in which the view goes on, and the values
 * drawn black and white on the cut. */
interface SliceCut { point: Vec3; away: Vec3; window: [number, number] }
interface SurgerySession {
  mask: Uint8Array;
  crop: CropBounds;
  threshold: number;
  ramp: number;
  fine: boolean;
  mode: InteractionMode;
  diameter: number;
  undo: () => void;
  restore: () => void;
  requestRender: (interactive?: boolean) => void;
  /** Puts the linked point's marker in its place over the picture already drawn. */
  showPoint: () => void;
  /** Cuts the view at a slice, or shows it whole again. */
  setCut: (cut: SliceCut | null) => void;
  resetCamera: (position?: 'front' | 'side' | 'top') => void;
  applySelection: (mask: Uint8Array | null, crop: CropBounds) => void;
  showSegmentations: (texture: SegmentationTexture | null) => void;
  /** Aims the camera at the middle of the crop, at a distance that shows all of it. */
  frameCrop: () => void;
  /** The inner ear (research): its drawing, in front of the volume, replacing and disposing the last; null removes it. */
  setInnerEar: (drawing: InnerEarDrawing | null) => void;
  /** Whether the inner ear shows, how much bone shows behind it (0 none, 1 all), and whether its surface is glass rather
   * than the cast. */
  innerEarLook: (look: { shown?: boolean; bone?: number; glass?: boolean }) => void;
  /** Aims the camera down the cochlea's axis from the apex, at the axis 1.6 mm above the round window's level. */
  lookDownAxis: (frame: CochleaScene['frame']) => void;
}
/** A word placed beside the inner ear's drawing, in canvas pixels. */
interface EarLabel { key: string; x: number; y: number }
/** Where a frame is seen from: the camera's place, and the way back from the picture into the volume. */
interface Eye { position: THREE.Vector3; inverse: THREE.Matrix4 }
/** The research inner-ear model in this view: not run, running, waiting for the reader to pick an ear, failed with a
 * reason, or drawn (and shown or hidden). */
type InnerEarState = { phase: 'idle' } | { phase: 'running'; stage: InnerEarStage; ears?: Ears } | { phase: 'choosing'; ears: Ears }
  | { phase: 'failed'; message: string; searched: boolean; ears?: Ears } | { phase: 'ready'; result: InnerEarResult; shown: boolean; ears?: Ears };
/** Shares of the canvas' resolution a moving view is drawn at: the first that keeps up with the hand. At rest it is whole. */
const MOVING_SCALES = [1, 0.7, 0.5, 0.35];
/** The longest a moving view's frame may take, in milliseconds, before the next is drawn at a lower share. */
const MOVING_FRAME_MS = 40;
/** The 3D view's background, as the ray march writes it. */
const BACKGROUND_RGB = [0.025, 0.035, 0.045] as const;
/** How much of the bone shows behind the inner ear while its switch is on: dimmed, so the meshes in front read. */
const EAR_BONE = 0.3;
/** The longest each inner-ear word runs, in characters (English or Turkish), for keeping words apart. */
const LABEL_CHARACTERS: Partial<Record<string, number>> = { roundWindow: 22, A: 11, B: 11 };
/** Failures after the model ran: the cochlea may lie outside the cube it searched. */
const SEARCH_FAILURES = new Set<string>(['innerEar.noOutline', 'innerEar.noCochlea', 'innerEar.noValues']);

/** The lowest and highest value of a volume, apart from its padding. */
function scalarRange(volume: Volume, mask: Uint8Array): [number, number] | null {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < volume.data.length; i++) {
    const value = volume.data[i];
    if (Number.isFinite(value) && mask[i] !== 3) { min = Math.min(min, value); max = Math.max(max, value); }
  }
  return min <= max ? [min, max] : null;
}

function affineFor(volume: Volume, center: THREE.Vector3) {
  const { direction: d, spacing: s, origin: o } = volume.series;
  return new THREE.Matrix4().set(
    d[0] * s[0], d[1] * s[1], d[2] * s[2], o[0] - center.x,
    d[3] * s[0], d[4] * s[1], d[5] * s[2], o[1] - center.y,
    d[6] * s[0], d[7] * s[1], d[8] * s[2], o[2] - center.z,
    0, 0, 0, 1,
  );
}

/** Where a slice lies: its middle and the way it faces. */
type SlicePlane = Pick<PlaneFrame, 'center' | 'normal'>;
const samePlane = (a: SlicePlane, b: SlicePlane) => [0, 1, 2].every(axis => a.center[axis] === b.center[axis] && a.normal[axis] === b.normal[axis]);

/** The view cut at a slice, in the greys of the pane that shows it: what lies behind the slice as the pane sees it stays,
 * or what lies in front of it. */
function sliceCut({ center, normal }: SlicePlane, { windowCenter, windowWidth, inverted }: ViewState, side: 'behind' | 'front'): SliceCut {
  const [black, white] = [windowCenter - windowWidth / 2, windowCenter + windowWidth / 2];
  return { point: center, away: side === 'behind' ? normal : normal.map(value => -value) as Vec3, window: inverted ? [white, black] : [black, white] };
}

function voxelDiagonal(volume: Volume) {
  const matrix = affineFor(volume, new THREE.Vector3(...volume.series.origin));
  let diagonal = 0;
  for (let corner = 0; corner < 8; corner += 1) {
    const point = new THREE.Vector3(...([0, 1, 2].map(axis => (corner & (1 << axis)) ? 1 : -1) as Vec3));
    diagonal = Math.max(diagonal, point.applyMatrix4(matrix).length());
  }
  return diagonal;
}

function VoiEditor({ volume, initialView, annotations, disabled, onApply }: {
  volume: Volume; initialView?: ViewState; annotations: Annotation[]; disabled: boolean;
  onApply: (selection: VoiSelection) => Promise<void>;
}) {
  const { t } = useTranslation();
  const initialPlane = initialView?.plane ?? 'axial';
  const initialMode = initialView?.mode ?? 'mpr';
  const [view, setView] = useState<ViewState>(() => ({ plane: initialPlane, slice: initialView?.slice ?? 0, mode: initialMode, windowMode: initialView?.windowMode ?? 'dicom',
    windowCenter: initialView?.windowCenter ?? volume.series.windowCenter, windowWidth: initialView?.windowWidth ?? volume.series.windowWidth,
    zoom: 1, pan: [0, 0], rotation: 0, flipX: false, flipY: false, inverted: false }));
  const [selection, setSelection] = useState<VoiSelection>({ plane: initialPlane, mode: initialMode, keys: [] });
  const [tool, setTool] = useState<'rectangle' | 'ellipse' | 'polygon' | 'freehand' | 'window'>('ellipse');
  const [message, setMessage] = useState('');
  const [importId, setImportId] = useState('');
  const previewRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<[number, number]>([1, 1]);
  const freehand = useRef<Vec3[] | null>(null);
  const [freehandDraft, setFreehandDraft] = useState<Vec3[]>([]);
  const count = sliceCount(volume.series, view);
  const mapping = screenMapping(volume.series, view, ...size);
  const preview = selection.keys.length ? interpolateVoiOutline(volume, selection, view.slice) : null;
  const outline = freehandDraft.length ? freehandDraft : preview?.outline ?? [];
  const pointString = outline.map(point => worldToScreen(mapping, point).join(',')).join(' ');
  const planeMode = view.mode ?? 'mpr';
  const available = annotations.filter(annotation => (annotation.mode ?? 'mpr') === planeMode && annotation.plane === view.plane && ['rectangle', 'ellipse', 'polygon'].includes(annotation.type));
  const patchView = (patch: Partial<ViewState>) => setView(previous => {
    const next = { ...previous, ...patch };
    if (next.mode === 'source' && next.windowMode !== 'manual' && patch.slice !== undefined) {
      const frame = sourceFrameSeries(volume.series, next.slice);
      next.windowCenter = frame.windowCenter; next.windowWidth = frame.windowWidth;
    }
    return next;
  });

  useEffect(() => {
    const host = previewRef.current;
    if (!host) return;
    const resize = { frame: 0 };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resize.frame);
      resize.frame = requestAnimationFrame(() => {
        const rect = host.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) setSize(previous => previous[0] === rect.width && previous[1] === rect.height ? previous : [rect.width, rect.height]);
      });
    });
    observer.observe(host); return () => { observer.disconnect(); cancelAnimationFrame(resize.frame); };
  }, []);

  const addKey = (key: VoiKey) => {
    setSelection(previous => ({ plane: view.plane, mode: view.mode, keys: [...previous.keys.filter(other => other.slice !== key.slice), key].sort((a, b) => a.slice - b.slice) }));
    setMessage(t('voi.keyConfirmed', { number: key.slice + 1 }));
  };
  const acceptDrawing = (annotation: Annotation) => {
    try { addKey(annotationToVoiKey(volume, annotation)); }
    catch (caught) { setMessage(errorMessage(caught)); }
  };
  const changePlane = (plane: Plane | 'source') => {
    const point = getPlaneFrame(volume.series, view).center;
    const next: ViewState = { ...view, mode: plane === 'source' ? 'source' : 'mpr', plane: plane === 'source' ? 'axial' : plane, oblique: undefined, zoom: 1, pan: [0, 0] };
    next.slice = sliceAtWorld(volume.series, next, point);
    if (next.mode === 'source' && next.windowMode !== 'manual') {
      const frame = sourceFrameSeries(volume.series, next.slice); next.windowCenter = frame.windowCenter; next.windowWidth = frame.windowWidth;
    }
    setSelection({ plane: next.plane, mode: next.mode, keys: [] }); setImportId(''); setView(next);
    setMessage(t('voi.newPlane'));
  };
  const confirm = () => { if (preview && preview.kind !== 'key') addKey({ slice: view.slice, outline: preview.outline, plane: view.plane, mode: view.mode, sourceFrame: view.mode === 'source' ? view.slice : undefined }); };
  const eventPoint = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect(); return screenToWorld(mapping, event.clientX - rect.left, event.clientY - rect.top);
  };
  const startFreehand = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (tool !== 'freehand' || disabled || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    freehand.current = [eventPoint(event)]; setFreehandDraft(freehand.current);
  };
  const moveFreehand = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!freehand.current) return;
    event.preventDefault(); event.stopPropagation(); const point = eventPoint(event);
    const previous = worldToScreen(mapping, freehand.current.at(-1)!); const next = worldToScreen(mapping, point);
    if (Math.hypot(next[0] - previous[0], next[1] - previous[1]) < 2) return;
    freehand.current.push(point); setFreehandDraft([...freehand.current]);
  };
  const finishFreehand = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!freehand.current) return;
    event.preventDefault(); event.stopPropagation();
    const points = freehand.current; freehand.current = null; setFreehandDraft([]);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (event.type !== 'pointercancel' && points.length >= 3) acceptDrawing({ id: 'voi-freehand', type: 'polygon', plane: view.plane, slice: view.slice, points, mode: view.mode, sourceFrame: view.mode === 'source' ? view.slice : undefined });
  };
  return <aside aria-label={t('voi.editor')} className="v3d-editor">
    <div className="v3d-toolbar compact">
      <strong>{t('voi.title')}</strong>
      <select data-action="voi-plane" aria-label={t('voi.plane')} value={view.mode === 'source' ? 'source' : view.plane} disabled={disabled} onChange={event => changePlane(event.target.value as Plane | 'source')}>
        <option value="source">{t('voi.acquiredFrames')}</option>
        {(['axial', 'coronal', 'sagittal'] as const).map(plane => <option key={plane} value={plane}>{t(`planeLower.${plane}` as const)}</option>)}
      </select>
      <select data-action="voi-shape" aria-label={t('voi.shape')} value={tool} disabled={disabled} onChange={event => setTool(event.target.value as typeof tool)}>
        <option value="ellipse">{t('voi.ellipse')}</option><option value="rectangle">{t('voi.rectangle')}</option><option value="polygon">{t('voi.polygon')}</option><option value="freehand">{t('voi.freehand')}</option><option value="window">{t('voi.windowLevel')}</option>
      </select>
    </div>
    <div ref={previewRef} data-testid="voi-slice-preview" style={{ position: 'relative', flex: '1 1 auto', minHeight: 190, pointerEvents: disabled ? 'none' : 'auto' }}
      onPointerDownCapture={startFreehand} onPointerMoveCapture={moveFreehand} onPointerUpCapture={finishFreehand} onPointerCancelCapture={finishFreehand}
      onKeyDownCapture={event => { if (event.key === 'Enter' && tool !== 'polygon' && preview?.kind !== 'key') { event.preventDefault(); event.stopPropagation(); confirm(); } }}>
      <Viewport volume={volume} view={view} tool={tool === 'freehand' ? 'pan' : tool} annotations={[]} active crosshair={null}
        onActivate={() => {}} onViewChange={patchView}
        onAnnotationsChange={items => { const drawn = items.at(-1); if (drawn) acceptDrawing(drawn); }} onCrosshairChange={() => {}} />
      <svg width="100%" height="100%" viewBox={`0 0 ${size[0]} ${size[1]}`} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
        {outline.length > 1 && <polygon data-testid="voi-outline" points={pointString} fill="#44cde415" stroke="#54dbec" strokeWidth={2}
          strokeDasharray={!freehandDraft.length && preview?.kind !== 'key' ? '6 4' : undefined} />}
      </svg>
    </div>
    <div className="v3d-toolbar compact">
      <label>{t('voi.slice')} <input data-action="voi-slice-input" aria-label={t('voi.sliceInput')} type="number" min={1} max={count} value={view.slice + 1} disabled={disabled}
        onChange={event => patchView({ slice: Math.max(0, Math.min(count - 1, Math.round(Number(event.target.value)) - 1)) })} style={{ width: 65 }} /> / {count}</label>
      <input data-action="voi-slice-slider" aria-label={t('voi.sliceSlider')} type="range" min={0} max={count - 1} value={view.slice} disabled={disabled} onChange={event => patchView({ slice: Number(event.target.value) })} style={{ flex: 1, minWidth: 60 }} />
      <button data-action="voi-confirm" type="button" className="secondary-button compact" disabled={disabled || !preview || preview.kind === 'key'} onClick={confirm}>{t('voi.confirmSlice')}</button>
      <button data-action="voi-remove-key" type="button" className="secondary-button compact" disabled={disabled || preview?.kind !== 'key'} onClick={() => setSelection(previous => ({ ...previous, keys: previous.keys.filter(key => key.slice !== view.slice) }))}>{t('voi.removeKey')}</button>
    </div>
    <div className="v3d-hint">{t('voi.legend')}{tool === 'polygon' ? t('voi.polygonHint') : tool === 'freehand' ? t('voi.freehandHint') : t('voi.dragHint')}</div>
    <div className="v3d-toolbar compact" style={{ maxHeight: 75, overflow: 'auto' }}>
      {selection.keys.map(key => <button data-action="voi-key" key={key.slice} className="secondary-button compact" onClick={() => patchView({ slice: key.slice })}>{t('voi.keyButton', { number: key.slice + 1 })}</button>)}
      {!selection.keys.length && <span className="v3d-muted">{t('voi.noKeys')}</span>}
    </div>
    {!!available.length && <div className="v3d-toolbar compact">
      <select data-action="voi-roi" aria-label={t('voi.existingRoi')} value={importId} onChange={event => setImportId(event.target.value)} disabled={disabled} style={{ flex: 1, minWidth: 0 }}>
        <option value="">{t('voi.chooseRoi')}</option>{available.map(annotation => <option key={annotation.id} value={annotation.id}>{t('voi.roiOption', { type: t(`assessment.roiType.${annotation.type as 'ellipse' | 'rectangle' | 'polygon'}` as const), number: annotation.slice + 1 })}</option>)}
      </select>
      <button data-action="voi-use-roi" type="button" className="secondary-button compact" disabled={disabled || !importId} onClick={() => { const annotation = available.find(item => item.id === importId); if (annotation) { acceptDrawing(annotation); patchView({ slice: annotation.sourceFrame ?? annotation.slice }); } }}>{t('voi.useRoi')}</button>
    </div>}
    <div className="v3d-toolbar compact">
      <button data-action="voi-reconstruct" className="primary-button compact" disabled={disabled || selection.keys.length < 2} onClick={() => void onApply(selection)}>{t('voi.reconstruct')}</button>
      <button data-action="voi-clear" type="button" className="secondary-button compact" disabled={disabled || !selection.keys.length} onClick={() => { setSelection({ plane: view.plane, mode: view.mode, keys: [] }); setMessage(t('voi.keysCleared')); }}>{t('voi.clearKeys')}</button>
      <span className="v3d-muted">{message}</span>
    </div>
  </aside>;
}

/** The burr's pointer: a ring with an empty middle, so the spot being cut is not covered. */
const BURR_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="7" fill="none" stroke="#000" stroke-width="3.5" stroke-opacity=".7"/><circle cx="12" cy="12" r="7" fill="none" stroke="#fff" stroke-width="1.5"/></svg>')}") 12 12, crosshair`;

export default function VolumeView({ volume, crosshair, onCrosshairChange, onClose, annotations = [], initialView, viewportSize, segmentations, research = false }: VolumeViewProps) {
  const { locale, t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<SurgerySession | null>(null);
  // The 2D chrome becomes inert while this view is open, so focus moves here (and back to the 3D button on close).
  const exportRef = useRef<AbortController | null>(null);
  const readCrosshair = useEffectEvent(() => crosshair);
  // The points marked in this view so far.
  const [marks, setMarks] = useState(0);
  const pickPoint = useEffectEvent((point: Vec3, carving?: boolean) => { setMarks(count => count + 1); onCrosshairChange(point, carving); });
  const [mode, setMode] = useState<InteractionMode>('orbit');
  const [threshold, setThreshold] = useState(volume.series.modality === 'CT' ? 300 : volume.series.windowCenter);
  const [range, setRange] = useState<[number, number]>([-1000, 3000]);
  const [diameter, setDiameter] = useState(2);
  const [fine, setFine] = useState(false);
  const [crop, setCrop] = useState<CropBounds>(() => ({ min: [0, 0, 0], max: volume.series.dimensions.map(n => Math.max(0, n - 1)) as Vec3 }));
  const [showCrop, setShowCrop] = useState(false);
  const [showSelection, setShowSelection] = useState(false);
  const [selectionLabel, setSelectionLabel] = useState('');
  const [undoCount, setUndoCount] = useState(0);
  const [removedCount, setRemovedCount] = useState(0);
  const [depth, setDepth] = useState<number | null>(null);
  const [cutSide, setCutSide] = useState<'behind' | 'front' | null>(null);
  // The slice the cut goes through, and the pane's slice and the points marked here when that was settled.
  const [cutAt, setCutAt] = useState<{ plane: SlicePlane; pane: SlicePlane; marks: number } | null>(null);
  const [marker, setMarker] = useState<Marker>({ x: 0, y: 0, visible: false, outsideCrop: false });
  const [rendererName, setRendererName] = useState<string | null>(null);
  const [displayLevel, setDisplayLevel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState('');
  // The inner ear (research, the cochlea feature): the model's run, its drawing's look and the words placed beside it.
  const innerEarRef = useRef<AbortController | null>(null);
  const [innerEar, setInnerEar] = useState<InnerEarState>({ phase: 'idle' });
  const [boneShown, setBoneShown] = useState(true);
  const [glass, setGlass] = useState(false);
  const [earLabels, setEarLabels] = useState<EarLabel[]>([]);
  const minimumDiameter = voxelDiagonal(volume);
  const pane = initialView && !isProjection(volume.series, initialView) ? getPlaneFrame(volume.series, initialView) : null;
  // The cut follows the pane's slice, except to the slice that a point marked in this view brings up there.
  if (cutSide && pane && (cutAt?.marks !== marks || !samePlane(cutAt.pane, pane))) {
    setCutAt({ plane: cutAt && cutAt.marks !== marks ? cutAt.plane : pane, pane, marks });
  }
  const cut = cutSide && cutAt && pane && initialView ? sliceCut(cutAt.plane, initialView, cutSide) : null;
  const segmentTexture = segmentations?.length ? segmentationTexture(volume.series, segmentations) : null;
  const legend = (segmentations ?? []).flatMap(overlay => segmentTexture && overlay.labels ? overlay.labels.segments : []);
  const canRender = volume.series.canReconstruct && (volume.series.components ?? 1) === 1;

  useEffect(() => {
    const canvas = canvasRef.current, host = hostRef.current;
    if (!canvas || !host || !canRender) return;
    const drawing = { disposed: false, requestId: 0, settledTimer: 0, firstFrame: false };
    let renderer: THREE.WebGLRenderer | null = null;
    let observer: ResizeObserver | null = null;
    let scalarTexture: THREE.Data3DTexture | null = null;
    let maskTexture: THREE.Data3DTexture | null = null;
    let maskUploadSource: THREE.Data3DTexture | null = null;
    const noMask = new THREE.Data3DTexture(new Uint8Array(1), 1, 1, 1);
    const materials: THREE.ShaderMaterial[] = [];
    let geometry: THREE.PlaneGeometry | null = null;
    let labelTexture: THREE.Data3DTexture | null = null;
    let coarseTexture: THREE.Data3DTexture | null = null;
    let removeEvents = () => {};
    let disposeEar = () => {};
    // A camera move under way (the inner ear's "Down the axis"): stopped by the reader's own drag, wheel or close.
    let stopEase = () => {};
    let unregisterResidency = () => {};
    let gpuBytes = 0;
    delete canvas.dataset.renderer; delete canvas.dataset.renderBackend; delete canvas.dataset.displayPrecision; delete canvas.dataset.displayLevel;
    setRendererName(null); setDisplayLevel(null);
    setError(null); setStatus(''); setDepth(null); setUndoCount(0); setRemovedCount(0); setExporting(false); setSelectionLabel('');
    setMode('orbit'); setFine(false); setDiameter(2); setMarker({ x: 0, y: 0, visible: false, outsideCrop: false });
    setInnerEar({ phase: 'idle' }); setEarLabels([]); setBoneShown(true); setGlass(false);
    function initializeScene(canvas: HTMLCanvasElement, host: HTMLDivElement) {
      const selectedCrop = fullCrop(volume);
      setCrop(selectedCrop);
      const dimensions = volume.series.dimensions;
      if ((volume.series.components ?? 1) !== 1) throw new Error(t('view3d.rgb'));
      if (dimensions.some(n => !Number.isInteger(n) || n < 2) || volume.data.length !== dimensions[0] * dimensions[1] * dimensions[2]) {
        throw new Error(t('view3d.minimumSamples'));
      }
      if (volume.series.spacing.some(n => !Number.isFinite(n) || n <= 0) || volume.series.direction.length !== 9 || volume.series.direction.some(n => !Number.isFinite(n))) {
        throw new Error(t('view3d.invalidGeometry'));
      }
      renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const maxTexture = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
      if (!Number.isInteger(maxTexture) || maxTexture < 2) throw new Error(t('view3d.gpuLimit', { limit: maxTexture }));
      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
      const reportedRenderer = String(debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      canvas.dataset.renderBackend = 'webgl2-volume-raymarch';
      renderer.debug.onShaderError = (context, program, vertex, fragment) => {
        const message = context.getProgramInfoLog(program) || context.getShaderInfoLog(fragment) || context.getShaderInfoLog(vertex) || t('view3d.unknownShaderError');
        setError(t('view3d.shaderError', { message }));
      };
      const mask = createPaddingMask(volume), hasPadding = mask.includes(3);
      const isDouble = volume.data instanceof Float64Array;
      const isFloat = volume.data instanceof Float32Array || isDouble;
      const isSigned = volume.data instanceof Int16Array;
      const linear = isFloat && !!gl.getExtension('OES_texture_float_linear');
      // The GPU filters whole numbers only as fractions of their type's largest, which for 16 bits takes an extension. The
      // lowest signed one, -32768, then reads as -32767.
      const largest = isFloat ? 1 : isSigned ? 32767 : volume.data instanceof Uint16Array ? 65535 : 255;
      const fractions = largest === 255 || (largest > 1 && !!gl.getExtension('EXT_texture_norm16'));
      if (isDouble) {
        for (let i = 0; i < volume.data.length; i++) {
          const value = volume.data[i];
          if (mask[i] !== 3 && Number.isFinite(value) && !Number.isFinite(Math.fround(value))) throw new Error(t('view3d.float64Range'));
        }
      }
      const display = buildDisplayVolume(volume, mask, maxTexture);
      const displayDims = display.dimensions;
      const coarse = coarseGrid(display.data, display.mask, displayDims, hasPadding);
      const [kx, ky, kz]: Vec3 = [
        displayDims[0] / dimensions[0],
        displayDims[1] / dimensions[1],
        displayDims[2] / dimensions[2],
      ];
      gpuBytes = display.data.byteLength + display.mask.byteLength + coarse.data.byteLength;
      residencyManager.requestSpace('gpu-3d', gpuBytes);
      unregisterResidency = residencyManager.registerPool({
        id: 'gpu-3d',
        budgetBytes: gpuBytes,
        priority: 4,
        bytes: () => gpuBytes,
        evict: () => 0,
      });
      residencyManager.pin('gpu-3d', volume.series.id, gpuBytes);
      canvas.dataset.displayPrecision = isDouble ? 'float32-display-float64-source' : volume.data.constructor.name;
      canvas.dataset.displayLevel = display.stride.join('x');
      setDisplayLevel(display.downsampled ? display.stride.join('×') : null);
      scalarTexture = new THREE.Data3DTexture(display.data, ...displayDims);
      scalarTexture.format = isFloat || fractions ? THREE.RedFormat : THREE.RedIntegerFormat;
      scalarTexture.type = isFloat ? THREE.FloatType : isSigned ? THREE.ShortType : volume.data instanceof Uint16Array ? THREE.UnsignedShortType : THREE.UnsignedByteType;
      scalarTexture.internalFormat = isFloat ? 'R32F' : fractions ? null : isSigned ? 'R16I' : 'R16UI';
      scalarTexture.normalized = fractions && largest > 255;
      scalarTexture.minFilter = linear || fractions ? THREE.LinearFilter : THREE.NearestFilter;
      scalarTexture.magFilter = scalarTexture.minFilter;
      scalarTexture.unpackAlignment = 1;
      scalarTexture.needsUpdate = true;
      coarseTexture = new THREE.Data3DTexture(coarse.data, ...coarse.dimensions);
      coarseTexture.format = THREE.RGFormat;
      coarseTexture.type = THREE.FloatType;
      coarseTexture.internalFormat = 'RG32F';
      coarseTexture.minFilter = THREE.NearestFilter;
      coarseTexture.magFilter = THREE.NearestFilter;
      coarseTexture.unpackAlignment = 1;
      coarseTexture.needsUpdate = true;
      noMask.format = THREE.RedFormat; noMask.unpackAlignment = 1; noMask.needsUpdate = true;
      /** Sends the whole mask to the GPU. Until a voxel is masked nothing reads it, and it stays off the GPU. */
      function sendMask() {
        if (!maskTexture) {
          maskTexture = new THREE.Data3DTexture(display.mask, ...displayDims);
          maskTexture.format = THREE.RedFormat;
          maskTexture.type = THREE.UnsignedByteType;
          maskTexture.minFilter = THREE.NearestFilter;
          maskTexture.magFilter = THREE.NearestFilter;
          maskTexture.unpackAlignment = 1;
          uniforms.uMask.value = maskTexture;
        }
        maskTexture.needsUpdate = true;
      }
      // An unbound source lets Three upload a box from the existing display mask,
      // without copying the mask or sending the full volume after every touch.
      maskUploadSource = new THREE.Data3DTexture(display.mask, ...displayDims);
      const center = new THREE.Vector3(...indexToPatient(volume.series, dimensions.map(n => (n - 1) / 2) as Vec3));
      const affine = affineFor(volume, center);
      if (Math.abs(affine.determinant()) < 1e-12) throw new Error(t('view3d.singular'));
      const worldToIndex = affine.clone().invert();
      if (display.downsampled) {
        const fullToDisplay = new THREE.Matrix4().set(
          kx, 0, 0, 0.5 * (kx - 1),
          0, ky, 0, 0.5 * (ky - 1),
          0, 0, kz, 0.5 * (kz - 1),
          0, 0, 0, 1,
        );
        worldToIndex.multiplyMatrices(fullToDisplay, worldToIndex.clone());
      }
      let radius = 1;
      for (let corner = 0; corner < 8; corner += 1) {
        const index = dimensions.map((n, axis) => (corner & (1 << axis)) ? n - 0.5 : -0.5) as Vec3;
        radius = Math.max(radius, new THREE.Vector3(...index).applyMatrix4(affine).length());
      }
      const camera = new THREE.PerspectiveCamera(35, 1, Math.max(0.01, radius / 1000), radius * 50);
      camera.up.set(0, 0, 1);
      let distance = radius * 3.2, azimuth = 0, elevation = 0;
      const target = new THREE.Vector3();
      const scene = new THREE.Scene();
      const found = (display.data === volume.data ? coarse.range : scalarRange(volume, mask)) ?? [0, 1];
      const scalarMin = found[0], scalarMax = Math.max(found[0] + 1, found[1]);
      setRange(volume.series.modality === 'CT' ? [Math.min(-1000, scalarMin), Math.max(1000, Math.min(3000, scalarMax))] : [scalarMin, scalarMax]);
      const initialThreshold = volume.series.modality === 'CT' ? Math.min(scalarMax, 300) : scalarMin + (scalarMax - scalarMin) * 0.3;
      setThreshold(initialThreshold);
      const displaySpacing = Math.min(volume.series.spacing[0] / kx, volume.series.spacing[1] / ky, volume.series.spacing[2] / kz);
      const uniforms = {
        uVolume: { value: scalarTexture }, uMask: { value: noMask }, uCoarse: { value: coarseTexture },
        uDimensions: { value: new THREE.Vector3(...displayDims) },
        uCoarseDimensions: { value: new THREE.Vector3(...coarse.dimensions) },
        uCropMin: { value: new THREE.Vector3() }, uCropMax: { value: new THREE.Vector3() },
        // Where a sample can meet a carved or left-out voxel: nowhere to begin with.
        uCarvedMin: { value: new THREE.Vector3(1e9, 1e9, 1e9) }, uCarvedMax: { value: new THREE.Vector3(-1e9, -1e9, -1e9) },
        uInverseViewProjection: { value: new THREE.Matrix4() },
        uWorldToIndex: { value: worldToIndex },
        uCameraPosition: { value: new THREE.Vector3() },
        uThreshold: { value: initialThreshold }, uRamp: { value: 150 },
        uStep: { value: displaySpacing }, uIndexStep: { value: 1 },
        uLabels: { value: null as THREE.Data3DTexture | null }, uHasLabels: { value: false },
        uLabelMin: { value: new THREE.Vector3() }, uLabelSize: { value: new THREE.Vector3(1, 1, 1) },
        uLabelColors: { value: Array.from({ length: MAX_SEGMENT_COLORS }, () => new THREE.Vector3()) },
        uCutPlane: { value: [0, 0, 1, 0] }, uCutWindow: { value: [0, 1] },
      };
      function showSegmentations(texture: SegmentationTexture | null) {
        labelTexture?.dispose();
        const displayLabels = texture && display.downsampled
          ? downsampleLabelSubbox(texture.labels, texture.min, texture.size, dimensions, displayDims)
          : texture;
        labelTexture = new THREE.Data3DTexture(displayLabels?.labels ?? new Uint8Array(1), ...(displayLabels?.size ?? [1, 1, 1]));
        labelTexture.format = THREE.RedFormat;
        labelTexture.type = THREE.UnsignedByteType;
        labelTexture.minFilter = THREE.NearestFilter;
        labelTexture.magFilter = THREE.NearestFilter;
        labelTexture.unpackAlignment = 1;
        labelTexture.needsUpdate = true;
        uniforms.uLabels.value = labelTexture;
        uniforms.uHasLabels.value = Boolean(texture);
        uniforms.uLabelMin.value.set(...(displayLabels?.min ?? [0, 0, 0]));
        uniforms.uLabelSize.value.set(...(displayLabels?.size ?? [1, 1, 1]));
        texture?.colors.slice(0, MAX_SEGMENT_COLORS - 1).forEach((rgb, index) => uniforms.uLabelColors.value[index + 1].set(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255));
      }
      if (hasPadding) sendMask();
      const program = (filtered: boolean, cut: boolean) => {
        const material = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, uniforms, vertexShader: rayMarchVertex, depthTest: false, depthWrite: false,
          fragmentShader: rayMarchFragment({ sampler: isFloat || fractions ? 'sampler3D' : isSigned ? 'isampler3D' : 'usampler3D', largest: fractions ? largest : 1, filtered, cut }) });
        materials.push(material);
        return material;
      };
      // At rest the values between voxels are worked out exactly; while the view moves the GPU's filter finds them, several
      // times quicker. Decimal values without padding are filtered at rest too.
      const programs = (cut: boolean) => {
        const atRest = program(linear && !hasPadding, cut);
        return { atRest, moving: (linear && hasPadding) || fractions ? program(true, cut) : atRest };
      };
      const whole = programs(false);
      let halved: typeof whole | null = null;
      geometry = new THREE.PlaneGeometry(2, 2);
      const quad = new THREE.Mesh(geometry, whole.atRest);
      quad.frustumCulled = false;
      scene.add(quad);
      // The inner ear (research): meshes in patient mm drawn after the volume with the same camera, in front of it (no depth
      // is shared), so the bone behind is dimmed by a quad of the background's colour or not drawn at all.
      const earScene = new THREE.Scene(), earPlace = new THREE.Group();
      earPlace.position.copy(center).negate();
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.35), rimLight = new THREE.DirectionalLight(0xbcd4ff, 0.55);
      earScene.add(new THREE.HemisphereLight(0xffffff, 0x30343c, 1.15), keyLight, keyLight.target, rimLight, rimLight.target, earPlace);
      const background = new THREE.Color().setRGB(...BACKGROUND_RGB, THREE.SRGBColorSpace);
      const dimGeometry = new THREE.PlaneGeometry(2, 2), dimMaterial = new THREE.MeshBasicMaterial({ color: background, transparent: true, depthTest: false, depthWrite: false });
      const dimScene = new THREE.Scene(), dimCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      dimCamera.position.z = 0.5;
      dimScene.add(new THREE.Mesh(dimGeometry, dimMaterial));
      const ear = { drawing: null as InnerEarDrawing | null, shown: true, bone: EAR_BONE, glass: false };
      const lightRight = new THREE.Vector3(), lightUp = new THREE.Vector3();
      disposeEar = () => { ear.drawing?.dispose(); ear.drawing = null; dimGeometry.dispose(); dimMaterial.dispose(); };
      const history: Stroke[] = [];
      let historyBytes = 0, removed = 0, interactive = false;
      // The programs that are ready to draw, and the frame the GPU is drawing.
      const compiled = new Set<THREE.ShaderMaterial>();
      const pace = { scale: 0, sync: null as WebGLSync | null, sentAt: 0, moving: false, late: false };
      // The last frame sent to the GPU, and the one before it, which stays on screen until that is done.
      const seenFrom = { last: null as Eye | null, before: null as Eye | null };
      let stroke: Stroke | null = null, strokeDepth: number | null = null, strokeBytes = 0;
      const inverseViewProjection = new THREE.Matrix4();
      const indexToWorld = worldToIndex.clone().invert();
      let sliced: SliceCut | null = null;
      const worldPoint = new THREE.Vector3();
      let renderWidth = 0, renderHeight = 0, renderRatio = 0;

      function updateCamera() {
        camera.position.set(
          target.x + Math.sin(azimuth) * Math.cos(elevation) * distance,
          target.y - Math.cos(azimuth) * Math.cos(elevation) * distance,
          target.z + Math.sin(elevation) * distance,
        );
        camera.lookAt(target); camera.updateMatrixWorld();
        inverseViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();
        uniforms.uInverseViewProjection.value.copy(inverseViewProjection);
        uniforms.uCameraPosition.value.copy(camera.position);
      }

      function updateMarker(width: number, height: number) {
        const point = readCrosshair();
        if (!point) { setMarker(previous => previous.visible ? { ...previous, visible: false } : previous); return; }
        const index = patientToIndex(volume.series, point);
        const outsideCrop = index.some((v, axis) => v < session.crop.min[axis] - 0.5 || v > session.crop.max[axis] + 0.5)
          || mask[(Math.round(index[2]) * dimensions[1] + Math.round(index[1])) * dimensions[0] + Math.round(index[0])] === 2;
        worldPoint.set(...point).sub(center).project(camera);
        const next = { x: (worldPoint.x + 1) * width / 2, y: (1 - worldPoint.y) * height / 2,
          visible: !outsideCrop && worldPoint.z >= -1 && worldPoint.z <= 1 && Math.abs(worldPoint.x) < 1 && Math.abs(worldPoint.y) < 1, outsideCrop };
        setMarker(previous => previous.x === next.x && previous.y === next.y && previous.visible === next.visible && previous.outsideCrop === next.outsideCrop ? previous : next);
      }

      /** Where the inner ear's words go on the canvas: the anchors in front of the camera and inside the view; a word that
       * would cover one placed before it is left out. A and B lie inside the cast, so their words go with it; the round
       * window and the wall's angles lie on its surface and keep theirs, as on the research demo's cast. */
      function updateEarLabels(width: number, height: number, shown: boolean) {
        const next: EarLabel[] = [], boxes: Array<[number, number, number, number]> = [];
        if (shown && ear.drawing) {
          const { anchors } = ear.drawing;
          const points: Array<[string, Vec3 | null | undefined]> = [['roundWindow', anchors.roundWindow], ['A', anchors.A], ['B', anchors.B],
            ...WALL_MARKS.map((degrees): [string, Vec3 | undefined] => [`wall${degrees}`, anchors.wall[degrees]])];
          for (const [key, point] of points) {
            if (!point || (!ear.glass && (key === 'A' || key === 'B'))) continue;
            worldPoint.set(...point).sub(center).project(camera);
            if (worldPoint.z < -1 || worldPoint.z > 1 || Math.abs(worldPoint.x) > 1 || Math.abs(worldPoint.y) > 1) continue;
            const x = Math.round((worldPoint.x + 1) * width / 2), y = Math.round((1 - worldPoint.y) * height / 2);
            // The word's box as .v3d-ear-label draws it (centred, above the point), from a generous width per character.
            const half = ((LABEL_CHARACTERS[key] ?? 5) * 7 + 14) / 2, box: [number, number, number, number] = [x - half, y - 29, x + half, y - 7];
            if (boxes.some(other => box[0] < other[2] && other[0] < box[2] && box[1] < other[3] && other[1] < box[3])) continue;
            boxes.push(box); next.push({ key, x, y });
          }
        }
        setEarLabels(previous => previous.length === next.length && previous.every((label, index) => label.key === next[index].key && label.x === next[index].x && label.y === next[index].y) ? previous : next);
      }

      /** Some drivers take seconds over the first compile: it runs beside the page, and a program draws once it is ready. */
      function compile({ moving, atRest }: typeof whole) {
        for (const material of new Set([moving, atRest])) {
          quad.material = material;
          void renderer?.compileAsync(scene, camera).then(() => { compiled.add(material); if (!drawing.disposed) requestRender(interactive); });
        }
      }

      function render() {
        drawing.requestId = 0;
        const { atRest, moving } = sliced && halved && compiled.has(halved.moving) ? halved : whole;
        const material = interactive || !compiled.has(atRest) ? moving : atRest;
        if (drawing.disposed || !renderer || !compiled.has(material)) return;
        if (gpuBusy()) { drawing.requestId = requestAnimationFrame(render); return; }
        quad.material = material;
        try { drawFrame(renderer); } catch (caught) { setError(errorMessage(caught)); }
        seenFrom.before = seenFrom.last; seenFrom.last = { position: camera.position.clone(), inverse: inverseViewProjection.clone() };
        pace.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); pace.sentAt = performance.now(); pace.moving = interactive; pace.late = false;
        gl.flush();
      }

      const atLastFrame = () => pace.sync !== null && gl.getSyncParameter(pace.sync, gl.SYNC_STATUS) === gl.UNSIGNALED;
      /** Where the picture on screen was seen from. Null until the GPU is done with the first one. */
      const onScreen = () => atLastFrame() ? seenFrom.before : seenFrom.last;
      /** Whether the GPU is still at the last frame. The next one waits for it: frames sent ahead of a busy GPU only come
       * later after the hand. A moving view whose frame took too long goes on at a lower share of the resolution. */
      function gpuBusy(): boolean {
        if (!pace.sync) return false;
        if (atLastFrame()) { pace.late = true; return true; }
        gl.deleteSync(pace.sync); pace.sync = null;
        const took = performance.now() - pace.sentAt;
        if (pace.moving && pace.late && took > MOVING_FRAME_MS) {
          const wanted = MOVING_SCALES[pace.scale] * Math.sqrt(MOVING_FRAME_MS / took), next = MOVING_SCALES.findIndex(scale => scale <= wanted);
          pace.scale = next < 0 ? MOVING_SCALES.length - 1 : next;
        }
        return false;
      }

      function drawFrame(renderer: THREE.WebGLRenderer) {
        const { width, height } = host.getBoundingClientRect(), ratio = (window.devicePixelRatio || 1) * (interactive ? MOVING_SCALES[pace.scale] : 1);
        if (width < 1 || height < 1) return;
        if (width !== renderWidth || height !== renderHeight || ratio !== renderRatio) {
          renderWidth = width; renderHeight = height; renderRatio = ratio;
          renderer.setPixelRatio(ratio); renderer.setSize(Math.floor(width), Math.floor(height), false);
          camera.aspect = width / height; camera.updateProjectionMatrix();
        }
        updateCamera();
        uniforms.uCropMin.value.set(
          fullToDisplayCoord(session.crop.min[0] - 0.5, dimensions[0], displayDims[0]),
          fullToDisplayCoord(session.crop.min[1] - 0.5, dimensions[1], displayDims[1]),
          fullToDisplayCoord(session.crop.min[2] - 0.5, dimensions[2], displayDims[2]),
        );
        uniforms.uCropMax.value.set(
          fullToDisplayCoord(session.crop.max[0] + 0.5, dimensions[0], displayDims[0]),
          fullToDisplayCoord(session.crop.max[1] + 0.5, dimensions[1], displayDims[1]),
          fullToDisplayCoord(session.crop.max[2] + 0.5, dimensions[2], displayDims[2]),
        );
        uniforms.uThreshold.value = session.threshold;
        uniforms.uRamp.value = session.ramp;
        uniforms.uIndexStep.value = interactive ? 1.5 : session.fine ? 0.5 : 1;
        uniforms.uStep.value = displaySpacing * uniforms.uIndexStep.value;
        const earShown = ear.drawing !== null && ear.shown;
        if (!earShown || ear.bone > 0) renderer.render(scene, camera);
        else { renderer.setClearColor(background, 1); renderer.clear(); }
        if (earShown) {
          renderer.autoClear = false;
          if (ear.bone < 1) { dimMaterial.opacity = 1 - ear.bone; renderer.render(dimScene, dimCamera); }
          renderer.clearDepth();
          // A key light above and right of the eye and a rim light behind the target, as the demo lights the ear.
          lightRight.setFromMatrixColumn(camera.matrixWorld, 0); lightUp.setFromMatrixColumn(camera.matrixWorld, 1);
          keyLight.position.copy(camera.position).addScaledVector(lightUp, distance * 0.6).addScaledVector(lightRight, distance * 0.4);
          keyLight.target.position.copy(target);
          rimLight.position.copy(target).multiplyScalar(2).sub(camera.position);
          rimLight.target.position.copy(target);
          renderer.render(earScene, camera);
          renderer.autoClear = true;
        }
        updateMarker(width, height);
        updateEarLabels(width, height, earShown);
        if (!drawing.firstFrame) { drawing.firstFrame = true; setRendererName(reportedRenderer); requestAnimationFrame(reportReady); }
      }

      /** The end of the "open 3D" task in usage timings, and what the desktop checks wait for: the first picture is on screen. */
      function reportReady() {
        if (drawing.disposed) return;
        if (!onScreen()) { requestAnimationFrame(reportReady); return; }
        canvas.dataset.renderer = reportedRenderer; usage.milestone('view3d-ready');
      }

      function requestRender(isInteractive = false) {
        // Each new movement tries the next finer picture again.
        if (isInteractive && !interactive) pace.scale = Math.max(0, pace.scale - 1);
        interactive = isInteractive;
        if (!drawing.requestId) drawing.requestId = requestAnimationFrame(render);
        clearTimeout(drawing.settledTimer);
        if (isInteractive) drawing.settledTimer = window.setTimeout(() => requestRender(false), 120);
      }

      function finishStroke() {
        if (stroke?.length) {
          history.push(stroke);
          historyBytes += stroke.reduce((sum, part) => sum + part.byteLength, 0);
          while (history.length > 100 || (historyBytes > 32 * 1024 * 1024 && history.length > 1)) {
            historyBytes -= history.shift()!.reduce((sum, part) => sum + part.byteLength, 0);
          }
          setUndoCount(history.length);
        }
        stroke = null; strokeDepth = null; strokeBytes = 0;
      }

      /** Has the ray march read the mask in the box `[min, max]` of display voxels and two around it, which its samples and
       * their shading reach. */
      function markCarved(min: THREE.Vector3, max: THREE.Vector3) {
        const low = uniforms.uCarvedMin.value, high = uniforms.uCarvedMax.value;
        low.set(Math.min(low.x, min.x - 2), Math.min(low.y, min.y - 2), Math.min(low.z, min.z - 2));
        high.set(Math.max(high.x, max.x + 2), Math.max(high.y, max.y + 2), Math.max(high.z, max.z + 2));
      }
      function clearCarved() { uniforms.uCarvedMin.value.setScalar(1e9); uniforms.uCarvedMax.value.setScalar(-1e9); }

      function uploadMask(changes: Stroke) {
        const min = new THREE.Vector3(...dimensions), max = new THREE.Vector3(-1, -1, -1);
        const row = dimensions[0], plane = row * dimensions[1];
        for (const part of changes) for (const index of part) {
          const z = Math.floor(index / plane), y = Math.floor(index / row) % dimensions[1], x = index % row;
          min.x = Math.min(min.x, x); min.y = Math.min(min.y, y); min.z = Math.min(min.z, z);
          max.x = Math.max(max.x, x); max.y = Math.max(max.y, y); max.z = Math.max(max.z, z);
        }
        if (max.x < 0) return;
        if (display.downsampled) {
          const box = syncDisplayMaskBox(mask, dimensions, display.mask, displayDims,
            [min.x, min.y, min.z], [max.x, max.y, max.z]);
          min.set(...box.min); max.set(...box.max);
        }
        markCarved(min, max);
        if (!maskTexture) { sendMask(); return; }
        renderer!.copyTextureToTexture(maskUploadSource!, maskTexture, new THREE.Box3(min, max.addScalar(1)), min);
      }

      const session: SurgerySession = {
        mask, crop: selectedCrop, threshold: initialThreshold,
        ramp: volume.series.modality === 'CT' ? 150 : Math.max(1, (scalarMax - scalarMin) * 0.12),
        fine: false, mode: 'orbit', diameter: 2,
        requestRender,
        showPoint() { if (drawing.firstFrame) updateMarker(renderWidth, renderHeight); },
        setCut(next) {
          const before = sliced;
          sliced = next;
          if (!next) { if (before) requestRender(); return; }
          if (!halved) { halved = programs(true); compile(halved); }
          // The plane as the display volume's voxels have it: its value at the first voxel, and the change along each side.
          const away = new THREE.Vector3(...next.away), at = away.dot(new THREE.Vector3(...next.point).sub(center));
          const from = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyMatrix4(indexToWorld).dot(away) - at, first = from(0, 0, 0);
          const plane = [from(1, 0, 0) - first, from(0, 1, 0) - first, from(0, 0, 1) - first, first];
          const same = before && [...plane, ...next.window].every((value, i) => value === [...uniforms.uCutPlane.value, ...uniforms.uCutWindow.value][i]);
          uniforms.uCutPlane.value = plane; uniforms.uCutWindow.value = next.window;
          if (!before || before.away.some((value, axis) => Math.abs(value - next.away[axis]) > 1e-3)) faceCut(away);
          else if (!same) requestRender(true);
        },
        undo() {
          if (exportRef.current) return;
          // Undo while the burr is held takes back the stroke so far; what the burr removes after it is a stroke of
          // its own, so it can be undone too.
          const carving = stroke !== null;
          finishStroke();
          if (carving) stroke = [];
          const last = history.pop();
          if (!last) return;
          for (const part of last) { restoreCarve(mask, part); removed -= part.length; historyBytes -= part.byteLength; }
          uploadMask(last); setUndoCount(history.length); setRemovedCount(removed); setDepth(null); requestRender();
        },
        restore() {
          if (exportRef.current) return;
          for (let i = 0; i < mask.length; i++) if (mask[i] === 1) mask[i] = 0;
          if (display.downsampled) {
            syncDisplayMaskBox(mask, dimensions, display.mask, displayDims,
              [0, 0, 0], [dimensions[0] - 1, dimensions[1] - 1, dimensions[2] - 1]);
          }
          history.length = 0; historyBytes = 0; removed = 0; stroke = null; strokeDepth = null; strokeBytes = 0;
          sendMask(); setUndoCount(0); setRemovedCount(0); setDepth(null); requestRender();
        },
        applySelection(selectionMask, selectedBounds) {
          for (let i = 0; i < mask.length; i++) if (mask[i] !== 3) mask[i] = selectionMask?.[i] ? 2 : 0;
          if (display.downsampled) {
            syncDisplayMaskBox(mask, dimensions, display.mask, displayDims,
              [0, 0, 0], [dimensions[0] - 1, dimensions[1] - 1, dimensions[2] - 1]);
          }
          history.length = 0; historyBytes = 0; removed = 0; stroke = null; strokeDepth = null; strokeBytes = 0;
          session.crop = selectedBounds; setCrop(selectedBounds);
          clearCarved();
          if (selectionMask) markCarved(new THREE.Vector3(), new THREE.Vector3(...displayDims));
          if (selectionMask || maskTexture) sendMask();
          setUndoCount(0); setRemovedCount(0); setDepth(null); requestRender();
        },
        showSegmentations(texture) { showSegmentations(texture); requestRender(); },
        resetCamera(position = 'front') {
          usage.touch('scene');
          azimuth = position === 'side' ? Math.PI / 2 : 0;
          elevation = position === 'top' ? Math.PI / 2 - 0.001 : 0;
          session.frameCrop();
        },
        frameCrop() {
          // The whole volume frames as before; a crop, such as the region around a segmentation, fills the view.
          const { min, max } = session.crop;
          const middle = new THREE.Vector3(...indexToPatient(volume.series, min.map((value, axis) => (value + max[axis]) / 2) as Vec3));
          let half = 1;
          for (let corner = 0; corner < 8; corner += 1) {
            const index = [0, 1, 2].map(axis => (corner & (1 << axis)) ? max[axis] + 0.5 : min[axis] - 0.5) as Vec3;
            half = Math.max(half, new THREE.Vector3(...indexToPatient(volume.series, index)).distanceTo(middle));
          }
          target.copy(middle).sub(center); distance = Math.max(radius * 0.15, Math.min(radius * 3.2, half * 3.2));
          requestRender();
        },
        setInnerEar(next) {
          if (ear.drawing) { earPlace.remove(ear.drawing.group); ear.drawing.dispose(); }
          ear.drawing = next;
          if (next) { next.setGlass(ear.glass); earPlace.add(next.group); }
          requestRender();
        },
        innerEarLook(look) {
          if (look.shown !== undefined) ear.shown = look.shown;
          if (look.bone !== undefined) ear.bone = look.bone;
          if (look.glass !== undefined) { ear.glass = look.glass; ear.drawing?.setGlass(look.glass); }
          requestRender();
        },
        lookDownAxis(frame) {
          usage.touch('scene');
          // The hand-over's view: along the axis towards the base, at the axis 1.6 mm up from the round window's level,
          // from 24 mm away, which shows about 15 mm across. Eased there as the example ears' views are (ui/cameraView.ts).
          moveCamera(axisView(frame.z), new THREE.Vector3(...frame.origin).addScaledVector(new THREE.Vector3(...frame.z).normalize(), 1.6).sub(center),
            Math.max(radius * 0.15, Math.min(radius * 20, 24)));
        },
      };
      sessionRef.current = session;

      function moveCamera(goal: { azimuth: number; elevation: number }, aim = target.clone(), far = distance) {
        const start = { azimuth, elevation, distance, target: target.clone() };
        const turn = Math.atan2(Math.sin(goal.azimuth - start.azimuth), Math.cos(goal.azimuth - start.azimuth));
        stopEase();
        stopEase = ease(t => {
          azimuth = start.azimuth + turn * t; elevation = start.elevation + (goal.elevation - start.elevation) * t;
          distance = start.distance * (far / start.distance) ** t; target.lerpVectors(start.target, aim, t);
          requestRender(true);
        });
      }

      /** Turns the view, the shortest way, until the cut is seen from 40° beside straight on; one that is seen well stays. */
      function faceCut(away: THREE.Vector3) {
        updateCamera();
        const towards = away.clone().multiplyScalar(-1), from = camera.position.clone().sub(target).normalize(), facing = from.dot(towards);
        if (facing > 0.6) { requestRender(true); return; }
        const beside = from.addScaledVector(towards, -facing);
        if (beside.length() < 0.05) beside.set(0, -1, 0).addScaledVector(towards, towards.y);
        const goal = beside.normalize().multiplyScalar(Math.sin(40 * Math.PI / 180)).addScaledVector(towards, Math.cos(40 * Math.PI / 180));
        moveCamera(axisView(goal.toArray()));
      }

      function pointerRay(event: PointerEvent) {
        // Into the picture on screen: after a turn or a zoom the next may not be drawn yet.
        const { position, inverse } = onScreen()!;
        const rect = canvas.getBoundingClientRect();
        const point = new THREE.Vector3(2 * (event.clientX - rect.left) / rect.width - 1, 1 - 2 * (event.clientY - rect.top) / rect.height, 1).applyMatrix4(inverse);
        const direction = point.sub(position).normalize();
        const origin = position.clone().add(center);
        return { origin: origin.toArray(), direction: direction.toArray() };
      }

      /** The surface a ray meets first, in what the cut leaves of the view. */
      function surfaceOn({ origin, direction }: { origin: Vec3; direction: Vec3 }, maskValue?: number) {
        const along = (vector: Vec3) => sliced ? vector.reduce((sum, value, axis) => sum + value * sliced!.away[axis], 0) : 0;
        const side = sliced ? along(origin) - along(sliced.point) : 0, rate = along(direction);
        const from = rate > 0 ? Math.max(0, -side / rate) : 0, to = rate < 0 ? -side / rate : side < 0 && rate === 0 ? -1 : Infinity;
        const start = origin.map((value, axis) => value + direction[axis] * from) as Vec3;
        const hit = pickSurface(volume, start, direction, session.threshold, session.crop, mask, maskValue);
        return hit && from + hit.distance <= to ? { ...hit, distance: from + hit.distance } : null;
      }

      /** Marks or carves the surface under the pointer. True when there is one. */
      function touchSurface(event: PointerEvent, carve: boolean): boolean {
        // Nothing is under the pointer before the first picture is on screen.
        if (!onScreen() || (exportRef.current && carve)) return false;
        const ray = pointerRay(event);
        const hit = surfaceOn(ray);
        if (!hit) { setDepth(null); return false; }
        const original = surfaceOn(ray, 2);
        setDepth(original ? Math.max(0, hit.distance - original.distance) : null);
        if (!carve) { pickPoint(hit.point); return true; }
        const brushRadius = Math.max(session.diameter, minimumDiameter) / 2;
        if (strokeDepth === null) strokeDepth = hit.distance;
        if (hit.distance > strokeDepth + brushRadius) return true;
        const reach = Math.min(hit.distance, strokeDepth) + brushRadius * 0.5;
        const centerPoint = ray.origin.map((n, axis) => n + ray.direction[axis] * reach) as Vec3;
        const changed = carveSphere(volume, mask, centerPoint, brushRadius, session.crop);
        if (changed.length) {
          if (strokeBytes + changed.byteLength > 32 * 1024 * 1024) {
            restoreCarve(mask, changed); setStatus(t('view3d.strokeLimit')); return true;
          }
          stroke?.push(changed); strokeBytes += changed.byteLength; removed += changed.length;
          uploadMask([changed]); setRemovedCount(removed);
          const after = surfaceOn(ray);
          setDepth(original && after ? Math.max(0, after.distance - original.distance) : null);
        }
        pickPoint(centerPoint, true);
        requestRender(true);
        return true;
      }

      let pointer: { id: number; x: number; y: number; button: number; burrX: number; burrY: number } | null = null;
      let pickFrame = 0;
      // Usage timings: each press to release is one action (a burr stroke, a pick, a rotation or a pan).
      let gesture: { handle: GestureHandle; id: string; moved: boolean; startX: number; startY: number } | null = null;
      const pointerDown = (event: PointerEvent) => {
        if (pointer) return;
        stopEase();
        event.preventDefault(); canvas.focus(); canvas.setPointerCapture(event.pointerId);
        const id = event.button === 0 && session.mode === 'burr' ? 'view3d-burr' : event.button === 0 && session.mode === 'pick' ? 'view3d-pick'
          : event.button === 1 || event.shiftKey ? 'view3d-pan' : 'view3d-rotate';
        gesture = { handle: usage.begin(id, event.pointerType === 'touch' ? 'touch' : 'drag'), id, moved: false, startX: event.clientX, startY: event.clientY };
        pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, button: event.button, burrX: event.clientX, burrY: event.clientY };
        if (event.button === 0 && session.mode === 'burr') { stroke = []; strokeDepth = null; strokeBytes = 0; touchSurface(event, true); }
        else if (event.button === 0 && session.mode === 'pick') touchSurface(event, false);
      };
      const pointerMove = (event: PointerEvent) => {
        if (!pointer || pointer.id !== event.pointerId) return;
        const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
        if (gesture && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 2) gesture.moved = true;
        if (pointer.button === 0 && session.mode === 'burr') {
          if (Math.hypot(event.clientX - pointer.burrX, event.clientY - pointer.burrY) >= 3) {
            touchSurface(event, true); pointer.burrX = event.clientX; pointer.burrY = event.clientY;
          }
        } else if (pointer.button === 0 && session.mode === 'pick') {
          // Held down, the picked point follows the pointer, at most once a frame, as clicks would place it.
          const at = { clientX: event.clientX, clientY: event.clientY };
          if (!pickFrame) pickFrame = requestAnimationFrame(() => { pickFrame = 0; if (session.mode === 'pick') touchSurface(at as PointerEvent, false); });
        } else if (pointer.button === 1 || event.shiftKey) {
          updateCamera();
          const scale = 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / Math.max(1, canvas.clientHeight);
          const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
          const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
          target.addScaledVector(right, -dx * scale).addScaledVector(up, dy * scale); requestRender(true); usage.touch('scene');
        } else if (pointer.button === 2 || session.mode === 'orbit') {
          azimuth -= dx * 0.008; elevation = Math.max(-1.55, Math.min(1.55, elevation + dy * 0.008)); requestRender(true); usage.touch('scene');
        }
        pointer.x = event.clientX; pointer.y = event.clientY;
      };
      const pointerUp = (event: PointerEvent) => {
        if (pointer?.id !== event.pointerId) return;
        if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
        // While the view turns with the pointer, a still left click marks the point, as one in a pane does.
        const marked = event.type === 'pointerup' && gesture?.id === 'view3d-rotate' && !gesture.moved && !event.shiftKey && pointer.button === 0 && touchSurface(event, false);
        // A pick still waiting for its frame is made where the press ends, unless the mode has changed since. Left waiting, it
        // could run during the next press.
        if (pickFrame && event.type === 'pointerup' && session.mode === 'pick') touchSurface(event, false);
        cancelAnimationFrame(pickFrame); pickFrame = 0;
        pointer = null; finishStroke(); requestRender(false);
        // Without movement a rotation or pan is just a click; a pick or a burr touch is the action itself.
        if (gesture) gesture.handle.end(gesture.moved ? {} : { input: event.pointerType === 'touch' ? 'touch' : 'mouse', ...(marked ? { id: 'view3d-pick' } : gesture.id === 'view3d-rotate' || gesture.id === 'view3d-pan' ? { id: 'view3d-click' } : {}) });
        gesture = null;
      };
      const wheel = (event: WheelEvent) => {
        event.preventDefault(); stopEase(); usage.action('view3d-zoom', 'wheel', { burst: true }); usage.touch('scene');
        distance = Math.max(radius * 0.15, Math.min(radius * 20, distance * Math.exp(event.deltaY * 0.001))); requestRender(true);
      };
      const keyDown = (event: KeyboardEvent) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); usage.action('volume-undo', 'key'); session.undo(); }
        if (event.key.toLowerCase() === 'r') { usage.action('view3d-reset-camera', 'key'); session.resetCamera(); }
      };
      const contextMenu = (event: Event) => event.preventDefault();
      const contextLost = (event: Event) => { event.preventDefault(); setError(t('view3d.contextLost')); };
      canvas.addEventListener('pointerdown', pointerDown);
      canvas.addEventListener('pointermove', pointerMove);
      canvas.addEventListener('pointerup', pointerUp);
      canvas.addEventListener('pointercancel', pointerUp);
      canvas.addEventListener('wheel', wheel, { passive: false });
      canvas.addEventListener('keydown', keyDown);
      canvas.addEventListener('contextmenu', contextMenu);
      canvas.addEventListener('webglcontextlost', contextLost);
      removeEvents = () => {
        canvas.removeEventListener('pointerdown', pointerDown); canvas.removeEventListener('pointermove', pointerMove); cancelAnimationFrame(pickFrame);
        canvas.removeEventListener('pointerup', pointerUp); canvas.removeEventListener('pointercancel', pointerUp);
        canvas.removeEventListener('wheel', wheel); canvas.removeEventListener('keydown', keyDown);
        canvas.removeEventListener('contextmenu', contextMenu); canvas.removeEventListener('webglcontextlost', contextLost);
      };
      observer = new ResizeObserver(() => requestRender());
      observer.observe(host);
      compile(whole);
    }
    try { initializeScene(canvas, host); } catch (caught) { setError(errorMessage(caught)); }
    return () => {
      exportRef.current?.abort(); exportRef.current = null;
      innerEarRef.current?.abort(); innerEarRef.current = null; stopEase();
      drawing.disposed = true; sessionRef.current = null; cancelAnimationFrame(drawing.requestId); clearTimeout(drawing.settledTimer);
      observer?.disconnect(); removeEvents(); disposeEar(); unregisterResidency();
      scalarTexture?.dispose(); coarseTexture?.dispose(); maskTexture?.dispose(); maskUploadSource?.dispose(); noMask.dispose(); labelTexture?.dispose(); materials.forEach(material => material.dispose()); geometry?.dispose(); renderer?.dispose();
    };
  }, [volume]);

  // The scene changed, so an action here is not reported as one that changed nothing (src/usage).
  useEffect(() => { usage.touch('scene'); }, [mode, threshold, diameter, fine, crop, showCrop, showSelection, cutSide, removedCount, undoCount, exporting]);
  useEffect(() => { sessionRef.current?.showPoint(); }, [crosshair]);
  useEffect(() => { sessionRef.current?.setCut(cut); }, [volume, cut]);
  useEffect(() => { sessionRef.current?.showSegmentations(segmentTexture); }, [volume, segmentTexture]);

  function changeMode(value: InteractionMode) {
    setMode(value);
    if (sessionRef.current) sessionRef.current.mode = value;
  }
  function changeDiameter(value: number) {
    setDiameter(value);
    if (sessionRef.current) sessionRef.current.diameter = value;
  }
  function changeThreshold(value: number) {
    setThreshold(value);
    const session = sessionRef.current;
    if (session && session.threshold !== value) { session.threshold = value; session.requestRender(true); }
  }
  function changeFine(value: boolean) {
    setFine(value);
    const session = sessionRef.current;
    if (session && session.fine !== value) { session.fine = value; session.requestRender(); }
  }
  function changeCrop(bounds: CropBounds, frame = false) {
    setCrop(bounds);
    const session = sessionRef.current;
    if (!session) return;
    session.crop = bounds;
    if (frame) session.frameCrop(); else session.requestRender();
  }

  function runVolumeOperation(errorKey: 'view3d.stlFailed' | 'view3d.selectionFailed', work: (signal: AbortSignal) => Promise<void>) {
    const controller = new AbortController();
    exportRef.current = controller; setExporting(true);
    return work(controller.signal).catch(error => {
      if (!controller.signal.aborted) setStatus(t(errorKey, { error: errorMessage(error) }));
    }).finally(() => {
      if (exportRef.current === controller) { exportRef.current = null; setExporting(false); }
    });
  }

  const exportSurface = async () => {
    const session = sessionRef.current;
    if (!session || exportRef.current) return;
    setStatus(t('view3d.extracting'));
    await runVolumeOperation('view3d.stlFailed', async signal => {
      const data = await extractStlAsync(volume, session.threshold, session.crop, session.mask, {
        signal, onProgress: (fraction: number) => setStatus(t('view3d.extractingPercent', { percent: Math.round(fraction * 100) })),
      });
      if (signal.aborted) return;
      if (data.byteLength === 84) { setStatus(t('view3d.noSurface')); return; }
      const filename = `veacom-${volume.series.modality.toLowerCase()}-surface.stl`;
      if (window.veacom) {
        const path = await window.veacom.saveFile(filename, data);
        setStatus(path ? t('view3d.saved', { count: (data.byteLength - 84) / 50 }) : t('view3d.exportCancelled'));
      } else {
        const url = URL.createObjectURL(new Blob([data], { type: 'model/stl' }));
        const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus(t('view3d.exported', { count: (data.byteLength - 84) / 50 }));
      }
    });
  };

  /** Runs the research model on the crop (the whole volume unless cropped), then draws what it found, down the axis. On a
   * crop wide enough for both ears the ear finder looks for them first, and the reader picks the ear to outline. */
  const findInnerEar = async () => {
    const session = sessionRef.current;
    if (!session || innerEarRef.current) return;
    if (!holdsBothEars(volume, session.crop)) { await outlineEar(session); return; }
    const controller = new AbortController();
    innerEarRef.current = controller;
    session.setInnerEar(null);
    setInnerEar({ phase: 'running', stage: 'model' });
    try {
      const found = await findEars(volume, { signal: controller.signal, crop: session.crop,
        onStage: stage => { if (!controller.signal.aborted) setInnerEar({ phase: 'running', stage }); } });
      if (sessionRef.current === session) setInnerEar({ phase: 'choosing', ears: { found } });
    } catch (error) {
      if (sessionRef.current === session) setInnerEar(controller.signal.aborted ? { phase: 'idle' } : { phase: 'failed', message: errorMessage(error), searched: false });
    } finally {
      if (innerEarRef.current === controller) innerEarRef.current = null;
    }
  };
  /** Outlines the inner ear about the scan's middle, or about the cochlea of `ears` the reader picked. A Cancel goes back to
   * the choice of ear, which the finder made once. */
  const outlineEar = async (session: SurgerySession, ears?: Ears) => {
    const controller = new AbortController();
    innerEarRef.current = controller;
    session.setInnerEar(null);
    setInnerEar({ phase: 'running', stage: 'model', ears });
    try {
      const result = await runInnerEar(volume, { signal: controller.signal, crop: session.crop, ear: ears?.side && ears.found[ears.side].point,
        onStage: stage => { if (!controller.signal.aborted) setInnerEar({ phase: 'running', stage, ears }); } });
      if (sessionRef.current !== session) return;
      session.innerEarLook({ shown: true, bone: boneShown ? EAR_BONE : 0, glass });
      session.setInnerEar(innerEarDrawing(result.surface, result.scene));
      session.lookDownAxis(result.scene.frame);
      setInnerEar({ phase: 'ready', result, shown: true, ears });
    } catch (error) {
      if (sessionRef.current === session) setInnerEar(controller.signal.aborted ? (ears ? { phase: 'choosing', ears: { found: ears.found } } : { phase: 'idle' })
        : { phase: 'failed', message: errorMessage(error), searched: !ears && error instanceof LocalizedError && SEARCH_FAILURES.has(error.messageKey), ears });
    } finally {
      if (innerEarRef.current === controller) innerEarRef.current = null;
    }
  };
  const chooseEar = (side: 'right' | 'left') => {
    const session = sessionRef.current, ears = innerEar.phase === 'idle' ? undefined : innerEar.ears;
    if (session && ears && !innerEarRef.current) void outlineEar(session, { found: ears.found, side });
  };
  const toggleInnerEar = () => {
    if (innerEar.phase === 'ready') {
      sessionRef.current?.innerEarLook({ shown: !innerEar.shown });
      setInnerEar({ ...innerEar, shown: !innerEar.shown });
    } else if (innerEar.phase !== 'running') void findInnerEar();
  };
  const changeBone = (shown: boolean) => { setBoneShown(shown); sessionRef.current?.innerEarLook({ bone: shown ? EAR_BONE : 0 }); };
  const changeGlass = (next: boolean) => { setGlass(next); sessionRef.current?.innerEarLook({ glass: next }); };
  /** The word beside one of the inner ear's anchors. */
  const earLabelText = (key: string): string => {
    if (innerEar.phase !== 'ready') return '';
    const { scene } = innerEar.result;
    if (key === 'roundWindow') return t('innerEar.roundWindow');
    // A line the scene does not hold has no anchor to name (ui/innerEarScene.ts), and no length is made up for it.
    if (key === 'A' || key === 'B') { const line = scene[key]; return line ? t('innerEar.line', { name: key, value: line.value_mm.toFixed(2) }) : ''; }
    return `${key.slice(4)}°`;
  };

  const applyVoi = async (selection: VoiSelection | null) => {
    const session = sessionRef.current;
    if (!session || exportRef.current) return;
    if (!selection && (!initialView || !viewportSize)) return;
    await runVolumeOperation('view3d.selectionFailed', async signal => {
      const options = { signal, onProgress: (fraction: number) => setStatus(t('view3d.building', { percent: Math.round(fraction * 100) })) };
      const result = selection ? await buildVoiMaskAsync(volume, selection, options)
        : await buildVisibleRegionMaskAsync(volume, initialView!, viewportSize!, options);
      if (signal.aborted) return;
      session.applySelection(result.mask, result.crop);
      setSelectionLabel(t('view3d.selectionLabel', { source: selection ? t('view3d.keySlices', { count: selection.keys.length }) : t('view3d.visibleRegion'), count: result.insideCount.toLocaleString() }));
      setStatus(t('view3d.reconstructed'));
    });
  };


  const clearSelection = () => {
    if (exportRef.current) return;
    sessionRef.current?.applySelection(null, fullCrop(volume)); setSelectionLabel('');
    setStatus(t('view3d.wholeRestored'));
  };

  const setCropBound = (axis: number, bound: 'min' | 'max', raw: string) => {
    const value = Math.round(Number(raw));
    if (!Number.isFinite(value)) return;
    const previous = sessionRef.current?.crop ?? crop;
    const next = { min: [...previous.min] as Vec3, max: [...previous.max] as Vec3 };
    next[bound][axis] = Math.max(0, Math.min(volume.series.dimensions[axis] - 1, value));
    if (next.min[axis] > next.max[axis]) next[bound === 'min' ? 'max' : 'min'][axis] = next[bound][axis];
    changeCrop(next);
  };
  const cropAroundPoint = () => {
    if (!crosshair) return;
    const index = patientToIndex(volume.series, crosshair).map((v, a) => Math.max(0, Math.min(volume.series.dimensions[a] - 1, v))) as Vec3;
    changeCrop({
      min: index.map((v, a) => Math.max(0, Math.floor(v - 30 / volume.series.spacing[a]))) as Vec3,
      max: index.map((v, a) => Math.min(volume.series.dimensions[a] - 1, Math.ceil(v + 30 / volume.series.spacing[a]))) as Vec3,
    }, true);
    setShowCrop(true);
  };
  const isCropped = crop.min.some(v => v !== 0) || crop.max.some((v, a) => v !== volume.series.dimensions[a] - 1);

  return <section ref={focusOnMount} tabIndex={-1} className="volume-view" aria-label={t('view3d.region')} data-testid="volume-view">
    <div className="v3d-toolbar">
      <strong className="v3d-title" data-tooltip={`${t('view3d.title')} · ${volume.series.description}`}>{t('view3d.title')} <span>· {volume.series.description}</span></strong>
      <div className="v3d-group" role="group" aria-label={t('view3d.title')}>
        <button type="button" className="secondary-button compact" data-testid="volume-view-front" onClick={() => sessionRef.current?.resetCamera('front')}>{t('view3d.front')}</button>
        <button type="button" className="secondary-button compact" data-testid="volume-view-side" onClick={() => sessionRef.current?.resetCamera('side')}>{t('view3d.side')}</button>
        <button type="button" className="secondary-button compact" data-testid="volume-view-top" onClick={() => sessionRef.current?.resetCamera('top')}>{t('view3d.top')}</button>
        {research && innerEar.phase === 'ready' && innerEar.shown && <button type="button" className="secondary-button compact" data-usage-ignore
          onClick={() => sessionRef.current?.lookDownAxis(innerEar.result.scene.frame)}>{t('innerEar.downAxis')}</button>}
      </div>
      {/* Research: kept out of usage data, which names only VEAcom's own actions. */}
      {research && canRender && volume.series.modality === 'CT' && <button type="button" className="secondary-button compact" data-usage-ignore
        aria-pressed={innerEar.phase === 'ready' && innerEar.shown} disabled={innerEar.phase === 'running'} onClick={toggleInnerEar}>{t('innerEar.button')}</button>}
      <button type="button" className="secondary-button compact v3d-close" onClick={onClose} aria-label={t('view3d.close')} data-testid="volume-close"><X size={15} aria-hidden="true" />{t('view3d.closeButton')}<kbd className="button-kbd">Esc</kbd></button>
    </div>
    {!canRender ? <div role="alert" style={{ padding: 24 }}>
      {(volume.series.components ?? 1) !== 1 ? t('view3d.rgb') : t('view3d.noGeometry')}
      {warningTexts(volume.series, locale).map(warning => <p key={warning}>{warning}</p>)}
    </div> : <>
      <div className="v3d-toolbar">
        {(['orbit', 'pick', 'burr'] as const).map(value => <button key={value} data-testid={`volume-mode-${value}`} className="secondary-button compact" aria-pressed={mode === value} onClick={() => changeMode(value)}>{value === 'orbit' ? t('view3d.rotate') : value === 'pick' ? t('view3d.pick') : t('view3d.burr')}</button>)}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{t('view3d.burrDiameter')}
          <select aria-label={t('view3d.burrDiameterLabel')} data-testid="volume-burr-diameter" value={diameter} onChange={event => changeDiameter(Number(event.target.value))}>
            {[1, 2, 3, 5, 8].map(value => <option key={value} value={value}>{value} mm</option>)}
          </select>
        </label>
        <button type="button" className="secondary-button compact" data-testid="volume-undo" data-undo-count={undoCount} disabled={!undoCount || exporting} onClick={() => sessionRef.current?.undo()}>{undoCount ? t('view3d.undoCount', { count: undoCount }) : t('view3d.undo')}</button>
        <button data-action="volume-restore" type="button" className="secondary-button compact" disabled={!removedCount || exporting} onClick={() => sessionRef.current?.restore()}>{t('view3d.restoreBone')}</button>
        {mode === 'burr' && diameter < minimumDiameter && <span className="v3d-warning">{t('view3d.minimumBurr', { diameter: minimumDiameter.toFixed(1) })}</span>}
        <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', fontSize: 12 }} aria-live="polite">{t('view3d.depth', { depth: depth === null ? '—' : `${depth.toFixed(1)} mm` })}</span>
      </div>
      <div style={{ display: 'flex', flex: '1 1 auto', minHeight: 260 }}>
      <div style={{ display: showSelection ? 'block' : 'none', width: '42%', minWidth: 330, maxWidth: 560 }}>
        <VoiEditor key={volume.series.id} volume={volume} initialView={initialView} annotations={annotations} disabled={exporting} onApply={applyVoi} />
      </div>
      {/* The scene and the inner ear's panel (research): side by side while they share 660 px or more, the panel under
          the scene when narrower (styles.css, .scene-area). The panel never covers the scene and is kept out of usage data. */}
      <div className="scene-area"><div className="scene-split">
      <div ref={hostRef} className="v3d-host" style={{ background: '#06090c' }}>
        <canvas ref={canvasRef} data-testid="volume-3d-canvas" tabIndex={0} aria-label={t('view3d.canvas')} style={{ width: '100%', height: '100%', display: 'block', touchAction: 'none', pointerEvents: error ? 'none' : 'auto', cursor: mode === 'orbit' ? 'grab' : mode === 'burr' ? BURR_CURSOR : 'crosshair' }} />
        {marker.visible && mode !== 'burr' && <svg data-testid="volume-linked-marker" aria-label={t('view3d.marker')} width="34" height="34" style={{ position: 'absolute', left: marker.x - 17, top: marker.y - 17, pointerEvents: 'none', overflow: 'visible' }}>
          <circle cx="17" cy="17" r="8" fill="#06100c" fillOpacity="0.65" stroke="#000" strokeWidth="5" />
          <circle cx="17" cy="17" r="8" fill="none" stroke="#4dff8b" strokeWidth="2.5" />
          <path d="M17 0v10M17 24v10M0 17h10M24 17h10" stroke="#4dff8b" strokeWidth="2" />
        </svg>}
        <div className="v3d-canvas-hint">
          {mode === 'burr' ? t('view3d.burrHint') : t('view3d.orbitHint')}
          {legend.length > 0 && <div data-testid="volume-segment-legend" style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 9px', marginTop: 3 }}>{legend.map((segment, index) =>
            <span key={index} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><span style={{ width: 8, height: 8, borderRadius: 2, background: segment.color }} />{segment.label}</span>)}</div>}
          {crosshair && <div>{marker.outsideCrop ? t('view3d.outsideCrop') : t('view3d.markerHint')}</div>}
        </div>
        {earLabels.map(label => <span key={label.key} className="v3d-ear-label" style={{ left: label.x, top: label.y }}>{earLabelText(label.key)}</span>)}
        {!rendererName && !error && <div className="centered-loading" style={{ position: 'absolute', inset: 0 }}><LoaderCircle /> {t('loading.volume3d')}</div>}
        {error && <div role="alert" className="v3d-error">{error}</div>}
      </div>
      {research && innerEar.phase !== 'idle' && <aside className="anatomy-panel" data-usage-ignore aria-label={t('innerEar.panel')}>
        <p className="anatomy-notice">{t('innerEar.notice')}</p>
        {innerEar.ears && <div className="v3d-inner-ear-side">
          <span className="anatomy-name">{t('innerEar.ear')}</span>
          <div className="v3d-group" role="group" aria-label={t('innerEar.ear')}>
            {(['right', 'left'] as const).map(side => <button key={side} type="button" className="secondary-button compact" aria-pressed={innerEar.ears?.side === side}
              disabled={innerEar.phase === 'running'} onClick={() => chooseEar(side)}>{t(side === 'right' ? 'innerEar.right' : 'innerEar.left')}</button>)}
          </div>
        </div>}
        {innerEar.phase === 'choosing' && <p>{t('innerEar.choose')}</p>}
        {innerEar.phase === 'running' && <p className="v3d-inner-ear-stage" role="status">{t(`innerEar.stage.${innerEar.stage}`)}
          <button type="button" className="secondary-button compact" onClick={() => innerEarRef.current?.abort()}>{t('common.cancel')}</button></p>}
        {innerEar.phase === 'failed' && <p role="alert" className="v3d-warning">{innerEar.message}{innerEar.searched && ` ${t('innerEar.searchHint', { radius: (SEARCH_MM / 2).toFixed(1) })}`}</p>}
        {innerEar.phase === 'ready' && <InnerEarPanel result={innerEar.result} ears={innerEar.ears} boneShown={boneShown} onBone={changeBone} glass={glass} onGlass={changeGlass} />}
      </aside>}
      </div></div>
      </div>
      <div className="v3d-toolbar">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 240px' }}>{t('view3d.threshold')}
          <input data-action="volume-threshold" aria-label={t('view3d.thresholdLabel')} type="range" disabled={exporting} min={range[0]} max={range[1]} step={1} value={threshold} onChange={event => changeThreshold(Number(event.target.value))} style={{ flex: 1 }} />
          <output style={{ minWidth: 65, fontSize: 12 }}>{Math.round(threshold)} {storedUnit(volume.series)}</output>
        </label>
        {volume.series.modality === 'CT' && <>
          <button data-action="volume-threshold-bone" type="button" className="secondary-button compact" aria-pressed={Math.round(threshold) === 300} disabled={exporting} onClick={() => changeThreshold(300)}>{t('view3d.bone')}</button>
          <button data-action="volume-threshold-soft" type="button" className="secondary-button compact" aria-pressed={Math.round(threshold) === 50} disabled={exporting} onClick={() => changeThreshold(50)}>{t('view3d.softTissue')}</button>
        </>}
        <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 12 }}><input data-action="volume-fine" type="checkbox" checked={fine} onChange={event => changeFine(event.target.checked)} />{t('view3d.fineSampling')}</label>
        <button type="button" className="secondary-button compact" data-testid="volume-crop" aria-expanded={showCrop} onClick={() => setShowCrop(value => !value)}>{t('view3d.crop')}{isCropped ? ' •' : ''}</button>
        <button data-action="volume-select" type="button" className="secondary-button compact" aria-expanded={showSelection} onClick={() => setShowSelection(value => !value)}>{t('view3d.selectVolume')}</button>
        <button data-action="volume-visible-region" type="button" className="secondary-button compact" disabled={exporting || !initialView || !viewportSize} onClick={() => void applyVoi(null)}>{t('view3d.visibleRegionButton')}</button>
        <button data-action="volume-cut" type="button" className="secondary-button compact" aria-pressed={cut !== null} disabled={!pane} data-tooltip={pane ? undefined : t('projection.slabWhy')}
          onClick={() => { setCutAt(null); setCutSide(cutSide ? null : 'behind'); }}>{t('view3d.cut')}</button>
        <button data-action="volume-cut-side" type="button" className="secondary-button compact" disabled={!cut} onClick={() => setCutSide(cutSide === 'behind' ? 'front' : 'behind')}>{t('view3d.cutSide')}</button>
        {!!selectionLabel && <button data-action="volume-clear-selection" type="button" className="secondary-button compact" disabled={exporting} onClick={clearSelection}>{t('view3d.clearSelection')}</button>}
        <button type="button" className="secondary-button compact" data-testid="volume-export-stl" disabled={exporting || !!error} onClick={() => void exportSurface()}>{exporting ? t('view3d.extractingButton') : t('view3d.exportStl')}</button>
      </div>
      {showCrop && <div className="v3d-toolbar" style={{ fontSize: 12 }}>
        <span>{t('view3d.voxelBounds')}</span>
        {(['I', 'J', 'K'] as const).map((axis, i) => <label key={axis} style={{ display: 'flex', gap: 5, alignItems: 'center' }}>{axis}
          <input data-action="volume-crop-bound" aria-label={t('view3d.cropMinimum', { axis })} type="number" disabled={exporting} value={crop.min[i]} min={0} max={volume.series.dimensions[i] - 1} onChange={event => setCropBound(i, 'min', event.target.value)} style={{ width: 62 }} />
          {t('view3d.to')} <input data-action="volume-crop-bound" aria-label={t('view3d.cropMaximum', { axis })} type="number" disabled={exporting} value={crop.max[i]} min={0} max={volume.series.dimensions[i] - 1} onChange={event => setCropBound(i, 'max', event.target.value)} style={{ width: 62 }} />
        </label>)}
        <button data-action="volume-crop-reset" type="button" className="secondary-button compact" disabled={exporting} onClick={() => changeCrop(fullCrop(volume))}>{selectionLabel ? t('view3d.resetCrop') : t('view3d.wholeVolume')}</button>
        <button type="button" className="secondary-button compact" data-testid="volume-crop-around-point" disabled={!crosshair || exporting} onClick={cropAroundPoint}>{t('view3d.aroundPoint')}</button>
        {isCropped && <span className="v3d-warning">{t('view3d.openBoundaries')}</span>}
      </div>}
      <div role="status" className="v3d-status">
        <span data-tooltip={rendererName || undefined} tabIndex={rendererName ? 0 : undefined}>{status || (rendererName || error ? '' : t('view3d.initializing'))}</span>
        {displayLevel && <span data-display-level={displayLevel}>{t('view3d.displayDownsampled', { level: displayLevel })}</span>}
        {!!selectionLabel && <span>{selectionLabel}</span>}
        <span style={{ marginLeft: 'auto' }} data-testid="volume-removed" data-removed-voxels={removedCount}>{t('view3d.removed', { count: removedCount.toLocaleString() })}</span>
      </div>
    </>}
  </section>;
}

export { VolumeView };
