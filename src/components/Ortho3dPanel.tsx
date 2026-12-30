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
  computeOrtho3dMeasurements, formatOrtho3dSummary, landmarksForWorkflow, ORTHO3D_NORMALS,
  type Ortho3dLandmarkKey, type Ortho3dMeasurements, type Ortho3dMetricKey,
  type Ortho3dSide, type Ortho3dWorkflow,
} from '../imaging/surgical/ortho3d';
import { suggestOrtho3dLandmarks } from '../imaging/surgical/autoLandmarks';
import {
  applyOrtho3dClearLandmark, applyOrtho3dClearSphere, applyOrtho3dDragCommit, applyOrtho3dPoint, applyOrtho3dReset,
  applyOrtho3dSuggestions, applyOrtho3dUndo, assessOrtho3dSphere, createInitialOrtho3dDrafts, isSurfacePickedPoint, landmarkSpecOf,
  nextUnplacedLandmark, reconcileDraftForWorkflow, workflowSupportsSphere,
  type Ortho3dDrafts, type Ortho3dPlaceSource, type Ortho3dSideDraft,
} from '../ui/scene3d/ortho3dDraft';
import { ORTHO3D_LAYER_ID, Ortho3dSceneLayer } from '../ui/scene3d/ortho3dScene';
import { surgicalSceneKey } from '../ui/scene3d/surgicalSceneStore';
import { Ortho3dOsteotomySection } from './Ortho3dOsteotomySection';
import type { SurgerySession } from './VolumeView';
import './Ortho3dPanel.css';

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

export function Ortho3dPanel({ volume, sessionRef, sceneReady, crosshair, crosshairSource = 'crosshair-2d', onCrosshairChange, onClose }: {
  volume: Volume;
  sessionRef: RefObject<SurgerySession | null>;
  sceneReady: boolean;
  crosshair: Vec3 | null;
  crosshairSource?: Ortho3dPlaceSource;
  onCrosshairChange: (point: Vec3, fromSurface?: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const scopeKey = surgicalSceneKey(volume.series);
  const [stage, setStage] = useState<'alignment' | 'osteotomy'>('alignment');
  const [side, setSide] = useState<Ortho3dSide>('R');
  const [sideToConfirm, setSideToConfirm] = useState<Ortho3dSide | null>(null);
  const [hasOsteotomyPlan, setHasOsteotomyPlan] = useState(false);
  const [workflow, setWorkflow] = useState<Ortho3dWorkflow>('all');
  const [drafts, setDrafts] = useState<Ortho3dDrafts>(() => createInitialOrtho3dDrafts('all'));
  const [boneDimmed, setBoneDimmed] = useState(true);
  const [statusMessage, setStatusMessage] = useState('');
  const [osteotomyMessage, setOsteotomyMessage] = useState('');

  const [findingSide, setFindingSide] = useState<Ortho3dSide | null>(null);

  const layerRef = useRef<Ortho3dSceneLayer | null>(null);
  const suggestRun = useRef(0);
  const suggestedOnce = useRef<Partial<Record<Ortho3dSide, boolean>>>({});
  const liveReadoutRef = useRef<HTMLDivElement>(null);

  const draft = drafts[side];
  const { landmarks, armed, sphereMode, sphereSamples, suggested, history } = draft;
  const sphereAssessment = assessOrtho3dSphere(sphereSamples);
  const sphereFit = sphereAssessment.fit;
  const measurements = computeOrtho3dMeasurements(side, landmarks);
  const visibleSpecs = landmarksForWorkflow(workflow);
  const visibleMetrics = WORKFLOW_METRICS[workflow];

  const abortActiveDrag = () => {
    layerRef.current?.abortDrag();
    if (liveReadoutRef.current) liveReadoutRef.current.textContent = '';
  };

  const updateCurrentDraft = (updater: (prev: Ortho3dSideDraft) => Ortho3dSideDraft) => {
    setDrafts(prev => ({ ...prev, [side]: updater(prev[side]) }));
  };

  const placePoint = (point: Vec3, source: Ortho3dPlaceSource): boolean => {
    const outcome = applyOrtho3dPoint(draft, workflow, point, source);
    if (!outcome.accepted) {
      if (outcome.reason === 'internal-landmark' && outcome.landmark) {
        setStatusMessage(outcome.landmark === 'hipCentre'
          ? t('ortho3d.internalRejectedHip')
          : t('ortho3d.internalRejected', { name: t(LANDMARK_I18N[outcome.landmark]) }));
      }
      return false;
    }
    abortActiveDrag();
    setStatusMessage(outcome.sphereUnderconstrained ? t('ortho3d.sphereUnderconstrained') : '');
    setDrafts(prev => ({ ...prev, [side]: outcome.draft }));
    onCrosshairChange(point, source === 'surface-3d');
    return true;
  };

  const suggestPoints = async () => {
    const run = ++suggestRun.current;
    const isCurrent = () => run === suggestRun.current;
    setFindingSide(side);
    setStatusMessage('');
    try {
      const points = await suggestOrtho3dLandmarks(volume, side, isCurrent);
      if (!isCurrent()) return;
      suggestedOnce.current[side] = true;
      if (Object.keys(points).length) {
        abortActiveDrag();
        setDrafts(prev => ({ ...prev, [side]: applyOrtho3dSuggestions(prev[side], workflow, points) }));
      } else setStatusMessage(t('ortho3d.suggestNone'));
    } catch (error) {
      if (!isCurrent()) return;
      setStatusMessage(t('ortho3d.suggestFailed', { reason: error instanceof Error ? error.message : String(error) }));
    }
    setFindingSide(null);
  };
  // Runs by itself once per side, and only while the user has placed nothing there.
  const suggestAutomatically = useEffectEvent(() => {
    if (volume.series.modality === 'CT' && !suggestedOnce.current[side] && !history.length) void suggestPoints();
  });
  useEffect(() => {
    if (sceneReady && stage === 'alignment') suggestAutomatically();
    return () => { suggestRun.current += 1; setFindingSide(null); };
  }, [sceneReady, stage, side]);

  const handleSurfacePlace = useEffectEvent((point: Vec3) => placePoint(point, 'surface-3d'));
  const initialBoneOpacity = useEffectEvent(() => (boneDimmed ? 0.65 : 1));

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

  const handleDragCommit = useEffectEvent((key: Ortho3dLandmarkKey, position: Vec3, commitSide: Ortho3dSide) => {
    if (liveReadoutRef.current) liveReadoutRef.current.textContent = '';
    setDrafts(prev => ({ ...prev, [commitSide]: applyOrtho3dDragCommit(prev[commitSide], key, position) }));
    onCrosshairChange(position, landmarkSpecOf(key).surfaceSnap);
  });

  const handleDragCancel = useEffectEvent(() => {
    if (liveReadoutRef.current) liveReadoutRef.current.textContent = '';
  });

  // Mount and dispose the imperative Ortho 3D SceneLayer on VolumeView's SurgerySession while in Alignment stage.
  useEffect(() => {
    const session = sessionRef.current;
    if (!sceneReady || !session || stage !== 'alignment') return;
    const orthoLayer = new Ortho3dSceneLayer({
      scopeKey,
      boneOpacity: initialBoneOpacity(),
      onLandmarkDragLive: (key, pos, live) => handleDragLive(key, pos, live),
      onLandmarkCommit: (key, pos, commitSide) => handleDragCommit(key, pos, commitSide),
      onLandmarkCancel: () => handleDragCancel(),
      onSurfacePlace: pos => handleSurfacePlace(pos),
    });
    layerRef.current = orthoLayer;
    session.setLayer(orthoLayer.layer);
    return () => {
      if (layerRef.current === orthoLayer) layerRef.current = null;
      if (session.getLayer(ORTHO3D_LAYER_ID) === orthoLayer.layer) {
        session.removeLayer(ORTHO3D_LAYER_ID);
      }
    };
  }, [sceneReady, scopeKey, sessionRef, stage]);

  // Sync committed state into the imperative Three.js layer; depends only on state references (never newly allocated derived fits).
  useEffect(() => {
    const orthoLayer = layerRef.current;
    if (!sceneReady || !orthoLayer || stage !== 'alignment') return;
    const fit = assessOrtho3dSphere(sphereSamples).fit;
    orthoLayer.sync({ side, landmarks, selectedLandmark: armed, sphereFit: fit, sphereSamples });
    sessionRef.current?.requestRender();
  }, [sceneReady, scopeKey, side, landmarks, armed, sphereSamples, sessionRef, stage]);

  const changeBoneDimmed = (dimmed: boolean) => {
    setBoneDimmed(dimmed);
    sessionRef.current?.updateLayer(ORTHO3D_LAYER_ID, { boneOpacity: dimmed ? 0.65 : 1 });
  };

  const switchSide = (nextSide: Ortho3dSide) => {
    if (nextSide === side) return;
    setSideToConfirm(null);
    setHasOsteotomyPlan(false);
    setOsteotomyMessage('');
    abortActiveDrag();
    setStatusMessage('');
    setDrafts(prev => {
      const reconciled = reconcileDraftForWorkflow(prev[nextSide], workflow);
      return reconciled === prev[nextSide] ? prev : { ...prev, [nextSide]: reconciled };
    });
    setSide(nextSide);
  };

  const switchWorkflow = (next: Ortho3dWorkflow) => {
    abortActiveDrag();
    setWorkflow(next);
    setStatusMessage('');
    updateCurrentDraft(prev => ({
      ...prev,
      sphereMode: false,
      armed: nextUnplacedLandmark(next, prev.landmarks),
    }));
  };

  const clearLandmark = (key: Ortho3dLandmarkKey) => {
    abortActiveDrag();
    updateCurrentDraft(prev => applyOrtho3dClearLandmark(prev, key));
  };

  const clearSphere = () => {
    abortActiveDrag();
    setStatusMessage('');
    updateCurrentDraft(prev => applyOrtho3dClearSphere(prev));
  };

  const focusLandmark = (key: Ortho3dLandmarkKey) => {
    const pt = landmarks[key];
    if (!pt) return;
    updateCurrentDraft(prev => ({ ...prev, armed: key }));
    onCrosshairChange(pt, landmarkSpecOf(key).surfaceSnap);
    sessionRef.current?.focusAxis(pt, [0, -1, 0], 210, 0);
  };

  const undo = () => {
    abortActiveDrag();
    setStatusMessage('');
    updateCurrentDraft(prev => applyOrtho3dUndo(prev, workflow));
  };

  const resetAll = () => {
    abortActiveDrag();
    setStatusMessage('');
    updateCurrentDraft(prev => applyOrtho3dReset(prev, workflow));
  };

  const copySummary = async () => {
    const metricNames = Object.fromEntries(
      METRIC_ORDER.map(key => [key, t(METRIC_I18N[key])]),
    ) as Record<Ortho3dMetricKey, string>;
    const summary = formatOrtho3dSummary(measurements, {
      header: t('ortho3d.title'),
      sideName: t(side === 'R' ? 'ortho3d.right' : 'ortho3d.left'),
      metricNames,
      femurLength: t('ortho3d.length.femur'),
      tibiaLength: t('ortho3d.length.tibia'),
      limbLength: t('ortho3d.length.limb'),
      normalWord: t('ortho3d.normal'),
      outOfRangeWord: t('ortho3d.outOfRange'),
      axialReferenceLabel: t('ortho3d.refAxial'),
      emptyNotice: t('ortho3d.emptySummary'),
    });
    const text = suggested.length ? `${summary}\n${t('ortho3d.suggestDone', { count: suggested.length })}` : summary;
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
  const armedSpec = armed ? landmarkSpecOf(armed) : null;
  const placementHint = sphereMode
    ? sphereAssessment.status === 'underconstrained'
      ? t('ortho3d.sphereUnderconstrained')
      : t('ortho3d.sphereHint', { count: sphereSamples.length })
    : armedSpec
      ? armedSpec.id === 'hipCentre'
        ? t('ortho3d.placeHintHip')
        : armedSpec.surfaceSnap
          ? t('ortho3d.placeHint', { name: t(LANDMARK_I18N[armedSpec.id]) })
          : t('ortho3d.placeHintInternal', { name: t(LANDMARK_I18N[armedSpec.id]) })
      : t('ortho3d.dragHint');

  return <aside className="anatomy-panel ortho3d-panel" data-testid="ortho3d-panel" aria-label={t('ortho3d.title')}>
    <div className="ortho3d-head">
      <h2>{t('ortho3d.title')}</h2>
      <button type="button" className="secondary-button compact" data-action="ortho3d-close" onClick={onClose}>{t('view3d.closeButton')}</button>
    </div>

    <div className="ortho3d-tabs" role="group" aria-label={t('ortho3d.stage.label')}>
      {(['alignment', 'osteotomy'] as const).map(item => (
        <button key={item} type="button" data-action="ortho3d-stage" data-stage={item}
          aria-pressed={stage === item} onClick={() => {
            if (item === stage) return;
            abortActiveDrag();
            setStatusMessage('');
            setStage(item);
          }}>
          {t(item === 'alignment' ? 'ortho3d.stage.alignment' : 'ortho3d.stage.osteotomy')}
        </button>
      ))}
    </div>

    <div className="ortho3d-row">
      <div className="v3d-group" role="group" aria-label={t('ortho3d.side')}>
        {(['R', 'L'] as const).map(value => (
          <button key={value} type="button" className="secondary-button compact" data-action="ortho3d-side" data-side={value}
            aria-pressed={side === value} onClick={() => {
              if (value === side) setSideToConfirm(null);
              else if (hasOsteotomyPlan) setSideToConfirm(value);
              else switchSide(value);
            }}>
            {t(value === 'R' ? 'ortho3d.right' : 'ortho3d.left')}
          </button>
        ))}
      </div>
      {stage === 'alignment' && <label className="anatomy-row">
        <span className="anatomy-name">{t('ortho3d.dimBone')}</span>
        <input data-action="ortho3d-dim-bone" type="checkbox" role="switch" checked={boneDimmed} onChange={event => changeBoneDimmed(event.target.checked)} />
      </label>}
    </div>

    {sideToConfirm && <div className="ortho3d-card" role="group" aria-label={t('ortho3d.ost.discardSidePlan')}>
      <p>{t('ortho3d.ost.discardSidePlan')}</p>
      <div className="ortho3d-row">
        <button type="button" className="secondary-button compact" onClick={() => setSideToConfirm(null)}>{t('common.cancel')}</button>
        <button type="button" className="secondary-button compact" onClick={() => switchSide(sideToConfirm)}>{t('ortho3d.ost.discardAndSwitch')}</button>
      </div>
    </div>}
    <Ortho3dOsteotomySection
      key={side}
      volume={volume}
      sessionRef={sessionRef}
      sceneReady={sceneReady}
      stageActive={stage === 'osteotomy'}
      onPlanChange={setHasOsteotomyPlan}
      side={side}
      landmarks={landmarks}
      boneDimmed={boneDimmed}
      onStatus={setOsteotomyMessage}
    />
    {stage === 'osteotomy' ? <>
      {osteotomyMessage && <div className="ortho3d-footer">
        <span className="ortho3d-status" role="status">{osteotomyMessage}</span>
      </div>}
    </> : <>

    <div className="ortho3d-tabs" role="group" aria-label={t('ortho3d.workflow')}>
      {(['all', 'rotation', 'knee', 'coronal'] as const).map(tab => (
        <button key={tab} type="button" data-action="ortho3d-workflow" data-workflow={tab}
          aria-pressed={workflow === tab} onClick={() => switchWorkflow(tab)}>
          {t(`ortho3d.workflow.${tab}` as MessageKey)}
        </button>
      ))}
    </div>

    <div ref={liveReadoutRef} className="ortho3d-live" data-testid="ortho3d-live-readout" aria-live="polite" />

    {(findingSide === side || suggested.length > 0) && <p className="field-help" role="status">
      {findingSide === side ? t('ortho3d.suggestRunning') : t('ortho3d.suggestDone', { count: suggested.length })}
    </p>}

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
        {volume.series.modality === 'CT' && placedCount < visibleSpecs.length && <button type="button" className="secondary-button compact" data-action="ortho3d-suggest"
          disabled={findingSide !== null || !sceneReady} onClick={() => void suggestPoints()}>
          {t('ortho3d.suggest')}
        </button>}
        <button type="button" className="secondary-button compact" data-action="ortho3d-place-crosshair"
          disabled={!crosshair || (!armed && !sphereMode)} onClick={() => {
            if (!crosshair) return;
            const effectiveSource: Ortho3dPlaceSource = crosshairSource === 'surface-3d' || isSurfacePickedPoint(crosshair)
              ? 'surface-3d'
              : 'crosshair-2d';
            placePoint(crosshair, effectiveSource);
          }}>
          {t('ortho3d.useCrosshair')}
        </button>
      </div>
      <p className="field-help">{placementHint}</p>

      {workflowSupportsSphere(workflow) && <div className="ortho3d-sphere">
        <div className="ortho3d-row">
          <button type="button" className="secondary-button compact" data-action="ortho3d-sphere-toggle"
            aria-pressed={sphereMode} onClick={() => {
              setStatusMessage('');
              updateCurrentDraft(prev => ({ ...prev, sphereMode: !prev.sphereMode }));
            }}>
            {t('ortho3d.fitHipSphere')}
          </button>
          {sphereSamples.length > 0 && <button type="button" className="ortho3d-link" data-action="ortho3d-sphere-clear"
            onClick={clearSphere}>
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
              onClick={() => {
                setStatusMessage('');
                updateCurrentDraft(prev => ({ ...prev, sphereMode: false, armed: spec.id }));
              }}>
              {t(LANDMARK_I18N[spec.id])}
            </button>
            <span className="ortho3d-lm-actions">
              {suggested.includes(spec.id) && <span className="ortho3d-tag">{t('ortho3d.suggested')}</span>}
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
    </>}
  </aside>;
}

export default Ortho3dPanel;
