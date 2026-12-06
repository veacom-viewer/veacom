// Stage 1 Ortho 3D CT alignment panel beside VolumeView: places and drags 3D lower-limb landmarks with surface snap
// or linked 2D MPR crosshair, fits the femoral head 3D sphere, computes SE(3)-invariant rotational/sagittal/coronal
// angles (femoral anteversion, tibial torsion, posterior tibial slope, TT-TG, 3D HKA, mLDFA, MPTA, LDTA), and syncs
// live 2D MPR cross-sections with zero VolumeView React re-renders during 60 fps handle drags.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Vec3, Volume } from '../model';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import {
  computeOrtho3dMeasurements, fitSphere3D, formatOrtho3dSummary, landmarksForWorkflow, ORTHO3D_NORMALS,
  type Ortho3dLandmarkKey, type Ortho3dLandmarks, type Ortho3dMeasurements, type Ortho3dMetricKey,
  type Ortho3dSide, type Ortho3dWorkflow, type SphereFitResult,
} from '../imaging/surgical/ortho3d';
import { ORTHO3D_LAYER_ID, Ortho3dSceneLayer } from '../ui/scene3d/ortho3dScene';
import { surgicalSceneKey } from '../ui/scene3d/surgicalSceneStore';
import type { SurgerySession } from './VolumeView';
import './Ortho3dPanel.css';

interface Ortho3dSnapshot {
  readonly landmarks: Ortho3dLandmarks;
  readonly sphereSamples: readonly Vec3[];
}

const METRIC_ORDER: readonly Ortho3dMetricKey[] = [
  'femoralAnteversion',
  'tibialTorsion',
  'posteriorTibialSlope',
  'ttTg',
  'hka',
  'mLDFA',
  'MPTA',
  'LDTA',
];

const WORKFLOW_METRICS: Record<Ortho3dWorkflow, readonly Ortho3dMetricKey[]> = {
  all: METRIC_ORDER,
  rotation: ['femoralAnteversion', 'tibialTorsion'],
  knee: ['posteriorTibialSlope', 'ttTg'],
  coronal: ['hka', 'mLDFA', 'MPTA', 'LDTA'],
};

const LANDMARK_I18N: Record<Ortho3dLandmarkKey, MessageKey> = {
  hipCentre: 'ortho3d.landmark.hipCentre',
  neckBase: 'ortho3d.landmark.neckBase',
  greaterTrochanter: 'ortho3d.landmark.greaterTrochanter',
  kneeCentre: 'ortho3d.landmark.kneeCentre',
  femoralCondyleMedial: 'ortho3d.landmark.femoralCondyleMedial',
  femoralCondyleLateral: 'ortho3d.landmark.femoralCondyleLateral',
  posteriorCondyleMedial: 'ortho3d.landmark.posteriorCondyleMedial',
  posteriorCondyleLateral: 'ortho3d.landmark.posteriorCondyleLateral',
  trochlearGroove: 'ortho3d.landmark.trochlearGroove',
  tibialKnee: 'ortho3d.landmark.tibialKnee',
  tibialPlateauMedial: 'ortho3d.landmark.tibialPlateauMedial',
  tibialPlateauLateral: 'ortho3d.landmark.tibialPlateauLateral',
  plateauAnterior: 'ortho3d.landmark.plateauAnterior',
  plateauPosterior: 'ortho3d.landmark.plateauPosterior',
  proximalTibialPostMedial: 'ortho3d.landmark.proximalTibialPostMedial',
  proximalTibialPostLateral: 'ortho3d.landmark.proximalTibialPostLateral',
  tibialTubercle: 'ortho3d.landmark.tibialTubercle',
  ankleCentre: 'ortho3d.landmark.ankleCentre',
  plafondMedial: 'ortho3d.landmark.plafondMedial',
  plafondLateral: 'ortho3d.landmark.plafondLateral',
  medialMalleolus: 'ortho3d.landmark.medialMalleolus',
  lateralMalleolus: 'ortho3d.landmark.lateralMalleolus',
};

const METRIC_I18N: Record<Ortho3dMetricKey, MessageKey> = {
  femoralAnteversion: 'ortho3d.metric.femoralAnteversion',
  tibialTorsion: 'ortho3d.metric.tibialTorsion',
  posteriorTibialSlope: 'ortho3d.metric.posteriorTibialSlope',
  ttTg: 'ortho3d.metric.ttTg',
  hka: 'ortho3d.metric.hka',
  mLDFA: 'ortho3d.metric.mLDFA',
  MPTA: 'ortho3d.metric.MPTA',
  LDTA: 'ortho3d.metric.LDTA',
};

function nextUnplaced(workflow: Ortho3dWorkflow, lm: Ortho3dLandmarks, after?: Ortho3dLandmarkKey): Ortho3dLandmarkKey | null {
  const list = landmarksForWorkflow(workflow);
  const start = after ? Math.max(0, list.findIndex(item => item.id === after) + 1) : 0;
  for (let i = start; i < list.length; i++) {
    if (!lm[list[i].id]) return list[i].id;
  }
  for (let i = 0; i < start; i++) {
    if (!lm[list[i].id]) return list[i].id;
  }
  return null;
}

export function Ortho3dPanel({ volume, sessionRef, sceneReady, crosshair, onCrosshairChange, onClose }: {
  volume: Volume;
  sessionRef: RefObject<SurgerySession | null>;
  sceneReady: boolean;
  crosshair: Vec3 | null;
  onCrosshairChange: (point: Vec3) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const scopeKey = surgicalSceneKey(volume.series);
  const [side, setSide] = useState<Ortho3dSide>('R');
  const [workflow, setWorkflow] = useState<Ortho3dWorkflow>('all');
  const [landmarks, setLandmarks] = useState<Ortho3dLandmarks>({});
  const [armed, setArmed] = useState<Ortho3dLandmarkKey | null>('hipCentre');
  const [sphereMode, setSphereMode] = useState(false);
  const [sphereSamples, setSphereSamples] = useState<Vec3[]>([]);
  const [boneDimmed, setBoneDimmed] = useState(true);
  const [history, setHistory] = useState<Ortho3dSnapshot[]>([]);
  const [statusMessage, setStatusMessage] = useState('');

  const layerRef = useRef<Ortho3dSceneLayer | null>(null);
  const liveReadoutRef = useRef<HTMLDivElement>(null);

  const sphereFit: SphereFitResult | null = sphereSamples.length >= 4 ? fitSphere3D(sphereSamples) : null;
  const measurements = computeOrtho3dMeasurements(side, landmarks);
  const visibleSpecs = landmarksForWorkflow(workflow);
  const visibleMetrics = WORKFLOW_METRICS[workflow];

  const pushHistory = (prevLandmarks: Ortho3dLandmarks, prevSamples: readonly Vec3[]) => {
    setHistory(stack => [...stack.slice(-39), { landmarks: prevLandmarks, sphereSamples: prevSamples }]);
  };

  const placePoint = (point: Vec3): boolean => {
    if (sphereMode) {
      pushHistory(landmarks, sphereSamples);
      const nextSamples = [...sphereSamples, point];
      setSphereSamples(nextSamples);
      const fit = fitSphere3D(nextSamples);
      if (fit) {
        setLandmarks(prev => ({ ...prev, hipCentre: fit.center }));
      }
      onCrosshairChange(point);
      return true;
    }
    if (!armed) return false;
    pushHistory(landmarks, sphereSamples);
    const nextLandmarks: Ortho3dLandmarks = { ...landmarks, [armed]: point };
    setLandmarks(nextLandmarks);
    setArmed(nextUnplaced(workflow, nextLandmarks, armed));
    onCrosshairChange(point);
    return true;
  };
  const handleSurfacePlace = useEffectEvent((point: Vec3) => placePoint(point));

  const handleDragLive = useEffectEvent((key: Ortho3dLandmarkKey, _pos: Vec3, live: Ortho3dMeasurements) => {
    const el = liveReadoutRef.current;
    if (!el) return;
    const parts: string[] = [t(LANDMARK_I18N[key])];
    if (live.metrics.femoralAnteversion) parts.push(`AV ${live.metrics.femoralAnteversion.value.toFixed(1)}°`);
    if (live.metrics.tibialTorsion) parts.push(`TT ${live.metrics.tibialTorsion.value.toFixed(1)}°`);
    if (live.metrics.posteriorTibialSlope) parts.push(`Slope ${live.metrics.posteriorTibialSlope.value.toFixed(1)}°`);
    if (live.metrics.ttTg) parts.push(`TT-TG ${live.metrics.ttTg.value.toFixed(1)} mm`);
    if (live.metrics.hka) parts.push(`HKA ${live.metrics.hka.value.toFixed(1)}°`);
    el.textContent = parts.join(' · ');
  });

  const handleDragCommit = useEffectEvent((key: Ortho3dLandmarkKey, position: Vec3) => {
    if (liveReadoutRef.current) liveReadoutRef.current.textContent = '';
    pushHistory(landmarks, sphereSamples);
    setLandmarks(prev => ({ ...prev, [key]: position }));
    onCrosshairChange(position);
  });

  // Mount and dispose the imperative Ortho 3D SceneLayer on VolumeView's SurgerySession.
  useEffect(() => {
    const session = sessionRef.current;
    if (!sceneReady || !session) return;
    const orthoLayer = new Ortho3dSceneLayer({
      scopeKey,
      boneOpacity: 0.65,
      onLandmarkDragLive: (key, pos, live) => handleDragLive(key, pos, live),
      onLandmarkCommit: (key, pos) => handleDragCommit(key, pos),
      onSurfacePlace: pos => handleSurfacePlace(pos),
    });
    layerRef.current = orthoLayer;
    session.setLayer(orthoLayer.layer);
    return () => {
      if (layerRef.current === orthoLayer) layerRef.current = null;
      sessionRef.current?.removeLayer(ORTHO3D_LAYER_ID);
    };
  }, [sceneReady, scopeKey, sessionRef]);

  // Keep 3D handles, axes, arcs, and 2D MPR primitives synced whenever React state commits.
  useEffect(() => {
    const orthoLayer = layerRef.current;
    if (!orthoLayer) return;
    orthoLayer.sync({ side, landmarks, selectedLandmark: armed, sphereFit, sphereSamples });
    sessionRef.current?.requestRender();
  }, [side, landmarks, armed, sphereFit, sphereSamples, sessionRef]);

  useEffect(() => {
    sessionRef.current?.updateLayer(ORTHO3D_LAYER_ID, { boneOpacity: boneDimmed ? 0.65 : 1 });
  }, [boneDimmed, sceneReady, sessionRef]);

  const switchWorkflow = (next: Ortho3dWorkflow) => {
    setWorkflow(next);
    setSphereMode(false);
    setArmed(nextUnplaced(next, landmarks));
  };

  const clearLandmark = (key: Ortho3dLandmarkKey) => {
    if (!landmarks[key]) return;
    pushHistory(landmarks, sphereSamples);
    const next: Ortho3dLandmarks = { ...landmarks };
    delete next[key];
    setLandmarks(next);
    setArmed(key);
  };

  const focusLandmark = (key: Ortho3dLandmarkKey) => {
    const pt = landmarks[key];
    if (!pt) return;
    setArmed(key);
    onCrosshairChange(pt);
    sessionRef.current?.focusAxis(pt, [0, -1, 0], 210, 0);
  };

  const undo = () => {
    const prev = history.at(-1);
    if (!prev) return;
    setHistory(stack => stack.slice(0, -1));
    setLandmarks(prev.landmarks);
    setSphereSamples([...prev.sphereSamples]);
  };

  const resetAll = () => {
    if (!Object.keys(landmarks).length && !sphereSamples.length) return;
    pushHistory(landmarks, sphereSamples);
    setLandmarks({});
    setSphereSamples([]);
    setSphereMode(false);
    setArmed(nextUnplaced(workflow, {}));
    setStatusMessage('');
  };

  const copySummary = async () => {
    const metricNames = Object.fromEntries(
      METRIC_ORDER.map(key => [key, t(METRIC_I18N[key])]),
    ) as Record<Ortho3dMetricKey, string>;
    const text = formatOrtho3dSummary(measurements, {
      header: t('ortho3d.title'),
      sideName: t(side === 'R' ? 'ortho3d.right' : 'ortho3d.left'),
      metricNames,
      femurLength: t('ortho3d.length.femur'),
      tibiaLength: t('ortho3d.length.tibia'),
      limbLength: t('ortho3d.length.limb'),
      normalWord: t('ortho3d.normal'),
      outOfRangeWord: t('ortho3d.outOfRange'),
      emptyNotice: t('ortho3d.emptySummary'),
    });
    try {
      await navigator.clipboard.writeText(text);
      setStatusMessage(t('ortho3d.copied'));
    } catch {
      setStatusMessage(t('ortho3d.copyFailed'));
    }
  };

  const formatRange = (key: Ortho3dMetricKey) => {
    const n = ORTHO3D_NORMALS[key];
    return `${n.low}-${n.high}${n.unit === '°' ? '°' : ' mm'}`;
  };

  const placedCount = visibleSpecs.filter(spec => Boolean(landmarks[spec.id])).length;

  return <aside className="anatomy-panel ortho3d-panel" data-testid="ortho3d-panel" aria-label={t('ortho3d.title')}>
    <div className="ortho3d-head">
      <h2>{t('ortho3d.title')}</h2>
      <button type="button" className="secondary-button compact" data-action="ortho3d-close" onClick={onClose}>{t('view3d.closeButton')}</button>
    </div>

    <div className="ortho3d-row">
      <div className="v3d-group" role="group" aria-label={t('ortho3d.side')}>
        {(['R', 'L'] as const).map(value => (
          <button key={value} type="button" className="secondary-button compact" data-action="ortho3d-side" data-side={value}
            aria-pressed={side === value} onClick={() => setSide(value)}>
            {t(value === 'R' ? 'ortho3d.right' : 'ortho3d.left')}
          </button>
        ))}
      </div>
      <label className="anatomy-row">
        <span className="anatomy-name">{t('ortho3d.dimBone')}</span>
        <input data-action="ortho3d-dim-bone" type="checkbox" role="switch" checked={boneDimmed} onChange={event => setBoneDimmed(event.target.checked)} />
      </label>
    </div>

    <div className="ortho3d-tabs" role="group" aria-label={t('ortho3d.workflow')}>
      {(['all', 'rotation', 'knee', 'coronal'] as const).map(tab => (
        <button key={tab} type="button" data-action="ortho3d-workflow" data-workflow={tab}
          aria-pressed={workflow === tab} onClick={() => switchWorkflow(tab)}>
          {t(`ortho3d.workflow.${tab}` as MessageKey)}
        </button>
      ))}
    </div>

    <div ref={liveReadoutRef} className="ortho3d-live" data-testid="ortho3d-live-readout" aria-live="polite" />

    <section>
      <h3>{t('ortho3d.measurements')}</h3>
      <table className="ortho3d-table" data-testid="ortho3d-values">
        <thead>
          <tr>
            <th scope="col">{t('ortho3d.metric')}</th>
            <th scope="col">{t('ortho3d.value')}</th>
            <th scope="col">{t('ortho3d.range')}</th>
          </tr>
        </thead>
        <tbody>
          {visibleMetrics.map(key => {
            const item = measurements.metrics[key];
            const rowClass = !item ? 'is-missing' : item.verdict !== 'normal' ? 'is-out' : undefined;
            return <tr key={key} className={rowClass} data-metric={key}>
              <th scope="row">
                {t(METRIC_I18N[key])}
                {item?.referenceAxis === 'axial-ct' && <span className="ortho3d-tag">{t('ortho3d.refAxial')}</span>}
              </th>
              <td>{item ? (item.unit === '°' ? `${item.value.toFixed(1)}°` : `${item.value.toFixed(1)} mm`) : '—'}</td>
              <td>{formatRange(key)}</td>
            </tr>;
          })}
          {(workflow === 'all' || workflow === 'coronal') && <>
            <tr data-metric="femurLength" className={measurements.lengths.femurMm === null ? 'is-missing' : undefined}>
              <th scope="row">{t('ortho3d.length.femur')}</th>
              <td>{measurements.lengths.femurMm !== null ? `${measurements.lengths.femurMm.toFixed(1)} mm` : '—'}</td>
              <td>—</td>
            </tr>
            <tr data-metric="tibiaLength" className={measurements.lengths.tibiaMm === null ? 'is-missing' : undefined}>
              <th scope="row">{t('ortho3d.length.tibia')}</th>
              <td>{measurements.lengths.tibiaMm !== null ? `${measurements.lengths.tibiaMm.toFixed(1)} mm` : '—'}</td>
              <td>—</td>
            </tr>
            <tr data-metric="limbLength" className={measurements.lengths.limbMm === null ? 'is-missing' : undefined}>
              <th scope="row">{t('ortho3d.length.limb')}</th>
              <td>{measurements.lengths.limbMm !== null ? `${measurements.lengths.limbMm.toFixed(1)} mm` : '—'}</td>
              <td>—</td>
            </tr>
          </>}
        </tbody>
      </table>
    </section>

    <section>
      <div className="ortho3d-row">
        <h3>{t('ortho3d.landmarksCount', { placed: placedCount, total: visibleSpecs.length })}</h3>
        <button type="button" className="secondary-button compact" data-action="ortho3d-place-crosshair"
          disabled={!crosshair || (!armed && !sphereMode)} onClick={() => { if (crosshair) placePoint(crosshair); }}>
          {t('ortho3d.useCrosshair')}
        </button>
      </div>
      <p className="field-help">
        {sphereMode
          ? t('ortho3d.sphereHint', { count: sphereSamples.length })
          : armed
            ? t('ortho3d.placeHint', { name: t(LANDMARK_I18N[armed]) })
            : t('ortho3d.dragHint')}
      </p>

      {(workflow === 'all' || workflow === 'rotation' || workflow === 'coronal') && <div className="ortho3d-sphere">
        <div className="ortho3d-row">
          <button type="button" className="secondary-button compact" data-action="ortho3d-sphere-toggle"
            aria-pressed={sphereMode} onClick={() => setSphereMode(active => !active)}>
            {t('ortho3d.fitHipSphere')}
          </button>
          {sphereSamples.length > 0 && <button type="button" className="ortho3d-link" data-action="ortho3d-sphere-clear"
            onClick={() => { pushHistory(landmarks, sphereSamples); setSphereSamples([]); }}>
            {t('ortho3d.clearSphere')}
          </button>}
        </div>
        {sphereFit && <span data-testid="ortho3d-sphere-fit">
          {t('ortho3d.sphereResult', { radius: sphereFit.radiusMm.toFixed(1), rms: sphereFit.rmsErrorMm.toFixed(2), count: sphereFit.pointCount })}
        </span>}
      </div>}

      <ul className="ortho3d-landmarks">
        {visibleSpecs.map(spec => {
          const placed = Boolean(landmarks[spec.id]);
          const isArmed = !sphereMode && armed === spec.id;
          return <li key={spec.id} className={isArmed ? 'is-armed' : undefined} data-landmark={spec.id} data-placed={placed ? 'true' : 'false'}>
            <span className="ortho3d-badge">{spec.mark}</span>
            <button type="button" className="ortho3d-lm-button" data-action="ortho3d-landmark"
              onClick={() => { setSphereMode(false); setArmed(spec.id); }}>
              {t(LANDMARK_I18N[spec.id])}
            </button>
            <span className="ortho3d-lm-actions">
              {placed && <button type="button" className="ortho3d-link" data-action="ortho3d-focus" onClick={() => focusLandmark(spec.id)}>{t('ortho3d.go')}</button>}
              {placed && <button type="button" className="ortho3d-link" data-action="ortho3d-clear-landmark" onClick={() => clearLandmark(spec.id)}>{t('ortho3d.clear')}</button>}
            </span>
          </li>;
        })}
      </ul>
    </section>

    <div className="ortho3d-footer">
      <button type="button" className="secondary-button compact" data-action="ortho3d-undo" disabled={!history.length} onClick={undo}>{t('view3d.undo')}</button>
      <button type="button" className="secondary-button compact" data-action="ortho3d-reset" disabled={!Object.keys(landmarks).length && !sphereSamples.length} onClick={resetAll}>{t('ortho3d.reset')}</button>
      <button type="button" className="secondary-button compact" data-action="ortho3d-copy" onClick={() => void copySummary()}>{t('ortho3d.copy')}</button>
      {statusMessage && <span className="ortho3d-status" role="status">{statusMessage}</span>}
    </div>
  </aside>;
}

export default Ortho3dPanel;
