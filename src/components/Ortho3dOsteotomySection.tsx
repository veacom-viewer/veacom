// Stage 2 & 3 interactive 3D Osteotomy & IM Nail section inside Ortho3dPanel:
// extracts watertight dual-shell bone + medullary canal via the Step 3 Rust/WASM kernel, runs exact 1- or 2-level
// plane splits, provides 6-DOF cut-and-swing controls with 3D gizmos and live 2D MPR sync, evaluates live IM nail
// cortical breach / Poller-screw guidance via BVH SDF, runs Single-Cut vs. Bifocal RPM auto-planning, and exports
// sanitized post-op STL surfaces.
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Vec3, Volume } from '../model';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import {
  extractCanalCenterline, extractSurgicalDualShell, querySurgicalMeshSdf, releaseSurgicalMeshes, splitSurgicalMesh,
} from '../api';
import { selectOsteotomyBone } from '../imaging/surgical/boneSelection';
import { hasFragmentMotion, prepareOsteotomyExport, saveOsteotomyExport } from '../imaging/surgical/osteotomyExport';
import type { CanalCenterline, SurgicalTriMesh } from '../imaging/surgical/meshCodec';
import { cutCorticalContour } from '../imaging/surgical/cutContour';
import type { Ortho3dLandmarks, Ortho3dSide } from '../imaging/surgical/ortho3d';
import {
  catalogNailLength, changeNailModelPose, defaultNailForBone, findImNailSpec, IM_NAIL_CATALOG, imNailLengthMm, imNailTipAtLength,
} from '../imaging/surgical/imNails';
import {
  evaluateImNailFit, evaluateOsteotomyPlan, hasContinuousCanal, isolateDiaphysealStations,
  projectPostOpAlignment, solveSingleVsBifocalRpm, type ImNailFitEvaluation, type OsteotomyBone, type OsteotomyCutSpec,
  type RpmCandidatePlan, type RpmFeasibilityResult,
} from '../imaging/surgical/osteotomy3d';
import { awaitMeshReply, splitOsteotomyCortex, type OsteotomyFragments } from '../imaging/surgical/osteotomySplit';
import { sub3, unit3 } from '../imaging/surgical/se3';
import {
  orientOsteotomyPlaneNormal, OSTEOTOMY_3D_LAYER_ID, OsteotomySceneLayer, type OsteotomyFragmentView,
} from '../ui/scene3d/osteotomyScene';
import { surgicalSceneKey } from '../ui/scene3d/surgicalSceneStore';
import type { SurgerySession } from './VolumeView';

interface ExtractedBoneSession {
  readonly cortexHandle: number;
  readonly endosteumHandle: number;
  readonly periosteumHandle: number;
  readonly cortexMesh: SurgicalTriMesh;
  readonly endosteumMesh: SurgicalTriMesh;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly triangleCount: number;
  readonly watertight: boolean;
  readonly unsmoothed: boolean;
  readonly centerline: CanalCenterline | null;
}

const MESH_REPLY_TIMEOUT_MS = 120_000;

function canalDistanceQuery(generation: number | undefined, handle: number, current: () => boolean, timeoutMessage: string) {
  return async (points: readonly Vec3[]) => {
    if (!current()) throw new DOMException('The plan changed.', 'AbortError');
    const reply = await awaitMeshReply(querySurgicalMeshSdf(generation, { handle, points }), MESH_REPLY_TIMEOUT_MS, timeoutMessage);
    if (!current()) throw new DOMException('The plan changed.', 'AbortError');
    return reply.hits;
  };
}

interface NailFitReply {
  readonly split: OsteotomyFragments;
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly specId: string;
  readonly diameterMm: number;
  readonly entry: Vec3;
  readonly tip: Vec3;
  readonly result: ImNailFitEvaluation | null;
}

function defaultNailBoundsFromSession(bone: ExtractedBoneSession): { entry: Vec3; tip: Vec3 } {
  const cl = bone.centerline;
  if (cl && cl.stations.length >= 2) {
    const shaft = isolateDiaphysealStations(cl);
    return { entry: shaft[0].point, tip: shaft[shaft.length - 1].point };
  }
  const cx = 0.5 * (bone.boundsMin[0] + bone.boundsMax[0]);
  const cy = 0.5 * (bone.boundsMin[1] + bone.boundsMax[1]);
  const zSpan = Math.max(20, bone.boundsMax[2] - bone.boundsMin[2]);
  return {
    entry: [cx, cy, bone.boundsMax[2] - zSpan * 0.12],
    tip: [cx, cy, bone.boundsMin[2] + zSpan * 0.12],
  };
}

function makeDefaultCut(id: string, bone: ExtractedBoneSession, fracFromTop: number): OsteotomyCutSpec {
  const cl = bone.centerline;
  let origin: Vec3;
  let normal: Vec3 = [0, 0, 1];
  if (cl && cl.stations.length >= 3) {
    const ordered = isolateDiaphysealStations(cl);
    const idx = Math.max(1, Math.min(ordered.length - 2, Math.round(fracFromTop * (ordered.length - 1))));
    origin = ordered[idx].point;
    const prev = ordered[Math.max(0, idx - 2)].point;
    const next = ordered[Math.min(ordered.length - 1, idx + 2)].point;
    // Normal points proximally (+Z).
    normal = unit3(sub3(prev, next)) ?? [0, 0, 1];
  } else {
    origin = [
      0.5 * (bone.boundsMin[0] + bone.boundsMax[0]),
      0.5 * (bone.boundsMin[1] + bone.boundsMax[1]),
      bone.boundsMax[2] - fracFromTop * (bone.boundsMax[2] - bone.boundsMin[2]),
    ];
  }
  return {
    id,
    origin,
    normal,
    coronalDeg: 0,
    sagittalDeg: 0,
    axialDeg: 0,
    translationMm: [0, 0, 0],
    wedgeMode: 'neutral',
  };
}

function orderCutsProximalFirst(cuts: readonly OsteotomyCutSpec[]): OsteotomyCutSpec[] {
  return [...cuts].sort((a, b) => b.origin[2] - a.origin[2]);
}

/** The corrections and position of two cuts; the contour is measured, not planned. */
function isSameCut(a: OsteotomyCutSpec, b: OsteotomyCutSpec): boolean {
  return JSON.stringify({ ...a, corticalContour: undefined }) === JSON.stringify({ ...b, corticalContour: undefined });
}

const DEFAULT_THRESHOLD_HU = 325;

export function Ortho3dOsteotomySection({ volume, sessionRef, sceneReady, stageActive, onPlanChange, side, landmarks, boneDimmed, onStatus }: {
  volume: Volume;
  sessionRef: RefObject<SurgerySession | null>;
  sceneReady: boolean;
  stageActive: boolean;
  onPlanChange: (hasPlan: boolean) => void;
  side: Ortho3dSide;
  landmarks: Ortho3dLandmarks;
  boneDimmed: boolean;
  onStatus: (message: string) => void;
}) {
  const { t } = useTranslation();
  const scopeKey = surgicalSceneKey(volume.series);

  const [bone, setBone] = useState<OsteotomyBone>('femur');
  const [thresholdHu, setThresholdHu] = useState(DEFAULT_THRESHOLD_HU);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [exporting, setExporting] = useState(false);
  const [extracted, setExtracted] = useState<ExtractedBoneSession | null>(null);
  const [splitState, setSplitState] = useState<OsteotomyFragments | null>(null);
  const [cuts, setCuts] = useState<OsteotomyCutSpec[]>([]);
  const [selectedCutIndex, setSelectedCutIndex] = useState(0);
  const [startingCut, setStartingCut] = useState<OsteotomyCutSpec | null>(null);

  const [hideUncutCt, setHideUncutCt] = useState(true);
  const [showGhost, setShowGhost] = useState(true);
  const [showCanal, setShowCanal] = useState(true);

  const [solvedRpm, setRpmResult] = useState<RpmFeasibilityResult | null>(null);
  const [showNail, setShowNail] = useState(false);
  // The bone and its first cut appear by themselves, so only a change to them is a plan the user could lose.
  const hasPlan = extracted !== null && (showNail || cuts.length !== 1 || !startingCut || !isSameCut(cuts[0], startingCut));
  useEffect(() => { onPlanChange(hasPlan); }, [hasPlan, onPlanChange]);
  const [nailSpecId, setNailSpecId] = useState(() => defaultNailForBone('femur').id);
  const [nailDiameterMm, setNailDiameterMm] = useState(() => defaultNailForBone('femur').defaultDiameterMm);
  const [nailEntry, setNailEntry] = useState<Vec3>([0, 0, 100]);
  const [nailTip, setNailTip] = useState<Vec3>([0, 0, -100]);
  const activeNailSpec = findImNailSpec(nailSpecId);
  const currentNailLength = imNailLengthMm(nailEntry, nailTip, activeNailSpec.anteriorBowRadiusMm);
  const catalogLength = catalogNailLength(activeNailSpec, currentNailLength);
  const rpmResult = solvedRpm?.nailSpecId === nailSpecId && solvedRpm.nailDiameterMm === nailDiameterMm
    && solvedRpm.nailLengthMm !== undefined && Math.abs(solvedRpm.nailLengthMm - currentNailLength) < 1e-6
    ? solvedRpm : null;
  const [fitReply, setFitReply] = useState<NailFitReply | null>(null);
  const [fitAttempt, setFitAttempt] = useState(0);
  const hasCurrentSplit = splitState !== null && !busy;
  const currentFit = hasCurrentSplit && showNail && fitReply?.split === splitState && fitReply.cuts === cuts
    && fitReply.specId === nailSpecId && fitReply.diameterMm === nailDiameterMm
    && fitReply.entry === nailEntry && fitReply.tip === nailTip ? fitReply : null;
  const nailFit = currentFit?.result ?? null;

  const layerRef = useRef<OsteotomySceneLayer | null>(null);
  const liveDragRef = useRef<HTMLDivElement>(null);
  const opEpochRef = useRef(0);
  const splitHandlesRef = useRef<readonly number[]>([]);
  const activeHandlesRef = useRef<Set<number>>(new Set());

  const evaluation = evaluateOsteotomyPlan(cuts);
  const activeCut = cuts.at(selectedCutIndex);

  // Release any outstanding Rust/WASM mesh handles cleanly.
  const releaseTrackedHandles = (handles?: readonly number[]) => {
    const gen = volume.series.engineGeneration;
    const toFree = handles ? handles.filter(h => activeHandlesRef.current.has(h)) : [...activeHandlesRef.current];
    if (toFree.length === 0) return;
    for (const h of toFree) activeHandlesRef.current.delete(h);
    void releaseSurgicalMeshes(gen, { handles: toFree }).catch(() => {});
  };
  const releaseAllOnUnmount = useEffectEvent(() => releaseTrackedHandles());
  const initialBoneOpacity = useEffectEvent(() => (boneDimmed ? 0.65 : 1));

  const changeBone = (nextBone: OsteotomyBone) => {
    if (nextBone === bone) return;
    opEpochRef.current += 1;
    releaseTrackedHandles();
    setBone(nextBone);
    setThresholdHu(DEFAULT_THRESHOLD_HU);
    setExtracted(null);
    setSplitState(null);
    setCuts([]);
    setRpmResult(null);
    setFitReply(null);
    setShowNail(false);
    setErrorText('');
    onStatus('');
    const def = defaultNailForBone(nextBone);
    setNailSpecId(def.id);
    setNailDiameterMm(def.defaultDiameterMm);
  };

  // Run sequential watertight Rust/WASM plane splits for 1 or 2 cuts, freeing previous split handles.
  const runSplits = async (
    boneSession: ExtractedBoneSession,
    nextCuts: readonly OsteotomyCutSpec[],
    epoch: number,
  ): Promise<OsteotomyFragments | null> => {
    const gen = volume.series.engineGeneration;
    releaseTrackedHandles(splitHandlesRef.current);
    splitHandlesRef.current = [];
    setSplitState(null);
    setErrorText('');
    const release = (handles: number[]) => { void releaseSurgicalMeshes(gen, { handles }).catch(() => {}); };
    const current = () => epoch === opEpochRef.current;
    if (nextCuts.length === 0) {
      const intact = { handles: [], meshes: [boneSession.cortexMesh], loopCounts: [] };
      setSplitState(intact);
      return intact;
    }
    try {
      const ordered = orderCutsProximalFirst(nextCuts);
      const contours = new Map<string, readonly Vec3[]>();
      let sourceMesh = boneSession.cortexMesh;
      const split = await splitOsteotomyCortex(boneSession.cortexHandle, ordered,
        async (handle, origin, normal) => {
          const cut = ordered[contours.size];
          contours.set(cut.id, cutCorticalContour(sourceMesh, origin, normal));
          const result = await awaitMeshReply(
            splitSurgicalMesh(gen, { handle, origin, normal, buildBvh: false, includeGeometry: true }),
            MESH_REPLY_TIMEOUT_MS, t('ortho3d.ost.operationTimedOut'),
            late => release([late.meta.positiveHandle, late.meta.negativeHandle]),
          );
          if (result.negative) sourceMesh = result.negative;
          return result;
        }, release, current, t('ortho3d.ost.cutMissed'));
      if (!split) return null;
      if (!current()) {
        release([...split.handles]);
        return null;
      }
      for (const handle of split.handles) activeHandlesRef.current.add(handle);
      splitHandlesRef.current = split.handles;
      setCuts(latest => latest.map(cut => {
        const corticalContour = contours.get(cut.id);
        return corticalContour ? { ...cut, corticalContour, wedgeMode: corticalContour.length ? cut.wedgeMode : 'neutral' } : cut;
      }));
      setSplitState(split);
      return split;
    } catch (caught) {
      if (current()) setErrorText(caught instanceof Error ? caught.message : String(caught));
      return null;
    }
  };

  const handleExtractBone = async () => {
    const epoch = ++opEpochRef.current;
    setBusy(true);
    setErrorText('');
    onStatus('');
    releaseTrackedHandles();
    setExtracted(null);
    setSplitState(null);
    setRpmResult(null);
    setFitReply(null);
    setCuts([]);

    const gen = volume.series.engineGeneration;
    try {
      const selection = await selectOsteotomyBone(volume, side, bone, landmarks, thresholdHu, () => epoch === opEpochRef.current);
      if (epoch !== opEpochRef.current) return;
      setThresholdHu(selection.thresholdHu);
      const baseOpts = {
        ...selection,
        includeCortex: true,
        smoothMaxDispMm: 0.25,
        targetTriangles: 120_000,
        buildBvh: true,
        includeGeometry: true,
      };
      const extract = (smoothIterations: number) => awaitMeshReply(
        extractSurgicalDualShell(volume.series, { ...baseOpts, smoothIterations }),
        MESH_REPLY_TIMEOUT_MS, t('ortho3d.ost.operationTimedOut'), late => {
          const { periosteumHandle, endosteumHandle, cortexHandle } = late.meta;
          void releaseSurgicalMeshes(gen, { handles: [periosteumHandle, endosteumHandle, ...(cortexHandle === undefined ? [] : [cortexHandle])] }).catch(() => {});
        },
      );
      let ext;
      let unsmoothed = false;
      try {
        ext = await extract(4);
      } catch (smoothErr) {
        // Real clinical CTs with thin osteopenic trabecular bridges can trigger the strict no-intersection
        // smoother guard; retry once with smoothIterations=0 to return the exact watertight marching-tetrahedra bone.
        const msg = smoothErr instanceof Error ? smoothErr.message : String(smoothErr);
        if (!msg.includes('Unable to smooth the mesh without a surface intersection') || epoch !== opEpochRef.current) throw smoothErr;
        ext = await extract(0);
        unsmoothed = true;
      }
      const baseHandles = [
        ext.meta.periosteumHandle,
        ext.meta.endosteumHandle,
        ...(ext.meta.cortexHandle !== undefined ? [ext.meta.cortexHandle] : []),
      ];
      if (epoch !== opEpochRef.current) {
        void releaseSurgicalMeshes(gen, { handles: baseHandles }).catch(() => {});
        return;
      }
      for (const h of baseHandles) activeHandlesRef.current.add(h);

      const cortexHandle = ext.meta.cortexHandle;
      const cortexMesh = ext.cortex;
      const endosteumMesh = ext.endosteum ?? { positions: new Float32Array(0), indices: new Uint32Array(0) };
      if (cortexHandle === undefined || !cortexMesh?.indices.length || !ext.meta.cortex) {
        releaseTrackedHandles(baseHandles);
        setErrorText(t('ortho3d.ost.emptyMesh'));
        return;
      }

      let centerline: CanalCenterline | null = null;
      if (ext.meta.endosteum.triangleCount > 20) {
        try {
          centerline = await awaitMeshReply(extractCanalCenterline(gen, {
            handle: ext.meta.endosteumHandle,
            stepMm: 3.0,
            trimMm: 8.0,
          }), MESH_REPLY_TIMEOUT_MS, t('ortho3d.ost.operationTimedOut'));
        } catch {
          centerline = null;
        }
      }
      if (epoch !== opEpochRef.current) return;

      const topo = ext.meta.cortex;
      const boneSession: ExtractedBoneSession = {
        cortexHandle,
        endosteumHandle: ext.meta.endosteumHandle,
        periosteumHandle: ext.meta.periosteumHandle,
        cortexMesh,
        endosteumMesh,
        boundsMin: topo.boundsMin,
        boundsMax: topo.boundsMax,
        triangleCount: topo.triangleCount,
        watertight: topo.watertight,
        unsmoothed,
        centerline,
      };
      setExtracted(boneSession);

      const defaultNail = defaultNailForBone(bone);
      setNailSpecId(defaultNail.id);
      setNailDiameterMm(defaultNail.defaultDiameterMm);
      const nb = defaultNailBoundsFromSession(boneSession);
      setNailEntry(nb.entry);
      setNailTip(nb.tip);

      const boneCenter: Vec3 = [
        0.5 * (topo.boundsMin[0] + topo.boundsMax[0]),
        0.5 * (topo.boundsMin[1] + topo.boundsMax[1]),
        0.5 * (topo.boundsMin[2] + topo.boundsMax[2]),
      ];
      const boneSpan = Math.max(
        140,
        topo.boundsMax[2] - topo.boundsMin[2],
        topo.boundsMax[0] - topo.boundsMin[0],
      );
      if (layerRef.current) sessionRef.current?.focusAxis(boneCenter, [0, -1, 0], boneSpan * 1.45, 160);

      const initialCut = makeDefaultCut('cut-1', boneSession, 0.5);
      setCuts([initialCut]);
      setStartingCut(initialCut);
      setSelectedCutIndex(0);
      const split = await runSplits(boneSession, [initialCut], epoch);
      if (!split || epoch !== opEpochRef.current) return;

      if (centerline && hasContinuousCanal(centerline) && centerline.stations.length >= 6) {
        try {
          const rpm = await solveSingleVsBifocalRpm({
            centerline,
            nailDiameterMm: defaultNail.defaultDiameterMm,
            nailSpecId: defaultNail.id,
            nailLengthMm: imNailLengthMm(nb.entry, nb.tip, defaultNail.anteriorBowRadiusMm),
            endosteumMesh: boneSession.endosteumMesh,
            queryEndosteumSdf: canalDistanceQuery(gen, boneSession.endosteumHandle, () => epoch === opEpochRef.current,
              t('ortho3d.ost.operationTimedOut')),
          });
          if (epoch === opEpochRef.current) setRpmResult(rpm);
        } catch {
          if (epoch === opEpochRef.current) setErrorText(t('ortho3d.ost.rpmFailed'));
        }
      }
      if (epoch === opEpochRef.current) onStatus(t('ortho3d.ost.extractedStatus', { count: topo.triangleCount.toLocaleString() }));
    } catch (caught) {
      if (epoch === opEpochRef.current) {
        setErrorText(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  const handleRunRpm = async () => {
    if (!extracted?.centerline || !hasContinuousCanal(extracted.centerline) || extracted.centerline.stations.length < 6) return;
    const epoch = opEpochRef.current;
    setBusy(true);
    setRpmResult(null);
    setErrorText('');
    try {
      const rpm = await solveSingleVsBifocalRpm({
        centerline: extracted.centerline,
        nailDiameterMm,
        nailSpecId,
        nailLengthMm: currentNailLength,
        endosteumMesh: extracted.endosteumMesh,
        queryEndosteumSdf: canalDistanceQuery(volume.series.engineGeneration, extracted.endosteumHandle,
          () => epoch === opEpochRef.current, t('ortho3d.ost.operationTimedOut')),
      });
      if (epoch === opEpochRef.current) setRpmResult(rpm);
    } catch (caught) {
      if (epoch === opEpochRef.current) setErrorText(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  const applyRpmCandidate = async (candidate: RpmCandidatePlan) => {
    if (!extracted || !hasCurrentSplit || !candidate.feasible || !rpmResult
      || ![rpmResult.noCut, rpmResult.singleCut, rpmResult.bifocal].includes(candidate)) return;
    const epoch = ++opEpochRef.current;
    setBusy(true);
    setErrorText('');
    const ordered = orderCutsProximalFirst(candidate.cuts);
    setCuts(ordered);
    setSelectedCutIndex(0);
    setNailEntry(candidate.nailEntry);
    setNailTip(candidate.nailTip);
    setShowNail(true);
    try {
      const split = await runSplits(extracted, ordered, epoch);
      if (split && epoch === opEpochRef.current) {
        onStatus(t(ordered.length === 0 ? 'ortho3d.ost.appliedNoCut'
          : ordered.length === 2 ? 'ortho3d.ost.appliedBifocal' : 'ortho3d.ost.appliedSingle'));
      }
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  const setCutCount = async (count: 1 | 2) => {
    if (!extracted) return;
    const epoch = ++opEpochRef.current;
    setBusy(true);
    let nextCuts: OsteotomyCutSpec[];
    if (count === 1) {
      nextCuts = cuts.length > 0 ? [cuts[0]] : [makeDefaultCut('cut-1', extracted, 0.5)];
    } else {
      const c1 = makeDefaultCut('cut-1', extracted, 0.34);
      const c2 = makeDefaultCut('cut-2', extracted, 0.66);
      nextCuts = [c1, c2];
    }
    setCuts(nextCuts);
    setSelectedCutIndex(0);
    try {
      await runSplits(extracted, nextCuts, epoch);
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  const updateActiveCut = (patch: Partial<OsteotomyCutSpec>) => {
    setCuts(prev => prev.map((cut, i) => (i === selectedCutIndex ? { ...cut, ...patch, directRotation: undefined } : cut)));
  };

  const resetCorrections = () => {
    setCuts(prev => prev.map(cut => ({
      ...cut,
      coronalDeg: 0,
      sagittalDeg: 0,
      axialDeg: 0,
      translationMm: [0, 0, 0],
      directRotation: undefined,
    })));
  };

  // Shift cut plane level along shaft Z and re-split the bone watertightly.
  const moveCutPlane = async (cutIndex: number, origin: Vec3, normal: Vec3) => {
    if (!extracted) return;
    const proximal = bone === 'femur' ? landmarks.hipCentre : landmarks.tibialKnee;
    const distal = bone === 'femur' ? landmarks.kneeCentre : landmarks.ankleCentre;
    const boneAxis = proximal && distal ? unit3(sub3(proximal, distal)) : null;
    const oriented = orientOsteotomyPlaneNormal(normal, origin, extracted.centerline, boneAxis);
    if (!oriented) {
      setErrorText(t('ortho3d.ost.longitudinalCut'));
      return;
    }
    const epoch = ++opEpochRef.current;
    const selectedId = cuts[selectedCutIndex]?.id;
    const updated = orderCutsProximalFirst(
      cuts.map((cut, i) => i === cutIndex ? { ...cut, origin, normal: oriented } : cut),
    );
    setSelectedCutIndex(Math.max(0, updated.findIndex(cut => cut.id === selectedId)));
    setCuts(updated);
    setBusy(true);
    try {
      await runSplits(extracted, updated, epoch);
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  // Extract each bone once without being asked; a failure waits for the button.
  const extractAutomatically = useEffectEvent(() => { if (!extracted && !busy) void handleExtractBone(); });
  useEffect(() => {
    if (stageActive && sceneReady) extractAutomatically();
  }, [stageActive, sceneReady, bone, scopeKey]);

  const handleCutPlaneLive = useEffectEvent((idx: number, origin: Vec3) => {
    if (liveDragRef.current) {
      liveDragRef.current.textContent = `${t('ortho3d.ost.cutLabel', { index: idx + 1 })} · Z ${origin[2].toFixed(1)} mm`;
    }
  });
  const handleCutPlaneCommit = useEffectEvent((idx: number, origin: Vec3, normal: Vec3) => {
    if (liveDragRef.current) liveDragRef.current.textContent = '';
    void moveCutPlane(idx, origin, normal);
  });
  const handleHingeLive = useEffectEvent((idx: number, coronalDeg: number) => {
    if (liveDragRef.current) {
      liveDragRef.current.textContent = `${t('ortho3d.ost.cutLabel', { index: idx + 1 })} · ${coronalDeg >= 0 ? '+' : ''}${coronalDeg.toFixed(1)}°`;
    }
  });
  const handleHingeCommit = useEffectEvent((idx: number, coronalDeg: number) => {
    if (liveDragRef.current) liveDragRef.current.textContent = '';
    setCuts(prev => prev.map((c, i) => (i === idx ? { ...c, coronalDeg: Math.round(coronalDeg * 2) / 2, directRotation: undefined } : c)));
  });
  const handleNailLive = useEffectEvent((entry: Vec3, tip: Vec3) => {
    if (liveDragRef.current) {
      const len = imNailLengthMm(entry, tip, activeNailSpec.anteriorBowRadiusMm);
      liveDragRef.current.textContent = `IM ${nailDiameterMm} × ${len.toFixed(0)} mm`;
    }
  });
  const handleNailCommit = useEffectEvent((entry: Vec3, tip: Vec3) => {
    if (liveDragRef.current) liveDragRef.current.textContent = '';
    setNailEntry(entry);
    setNailTip(tip);
  });

  // The worker also owns meshes when the viewer has no WebGL context.
  useEffect(() => () => {
    opEpochRef.current += 1;
    releaseAllOnUnmount();
  }, []);

  // The scene comes and goes independently of this plan.
  useEffect(() => {
    const session = sessionRef.current;
    if (!stageActive || !sceneReady || !session) return;
    const layer = new OsteotomySceneLayer({
      scopeKey,
      boneOpacity: initialBoneOpacity(),
      onCutPlaneDragLive: (idx, o) => handleCutPlaneLive(idx, o),
      onCutPlaneCommit: (idx, o, n) => handleCutPlaneCommit(idx, o, n),
      onHingeAngleDragLive: (idx, deg) => handleHingeLive(idx, deg),
      onHingeAngleCommit: (idx, deg) => handleHingeCommit(idx, deg),
      onNailTrajectoryLive: (a, b) => handleNailLive(a, b),
      onNailTrajectoryCommit: (a, b) => handleNailCommit(a, b),
      onDragCancel: () => { if (liveDragRef.current) liveDragRef.current.textContent = ''; },
    });
    layerRef.current = layer;
    session.setLayer(layer.layer);
    return () => {
      if (layerRef.current === layer) layerRef.current = null;
      if (session.getLayer(OSTEOTOMY_3D_LAYER_ID) === layer.layer) {
        session.removeLayer(OSTEOTOMY_3D_LAYER_ID);
      }
    };
  }, [stageActive, sceneReady, scopeKey, sessionRef]);

  // Evaluate IM nail fit via Rust/WASM BVH SDF whenever nail or osteotomy poses change.
  useEffect(() => {
    if (!stageActive || !showNail || !hasCurrentSplit || !extracted?.endosteumMesh.indices.length) return;
    let active = true;
    const inputs = { split: splitState, cuts, specId: nailSpecId, diameterMm: nailDiameterMm, entry: nailEntry, tip: nailTip };
    const spec = findImNailSpec(nailSpecId);
    const timer = window.setTimeout(() => {
      void evaluateImNailFit({
        entry: nailEntry, tip: nailTip, diameterMm: nailDiameterMm,
        anteriorBowRadiusMm: spec.anteriorBowRadiusMm,
        cuts,
        fragmentTransforms: evaluateOsteotomyPlan(cuts).fragmentTransforms,
        endosteumMesh: extracted.endosteumMesh,
        queryEndosteumSdf: canalDistanceQuery(volume.series.engineGeneration, extracted.endosteumHandle,
          () => active, t('ortho3d.ost.operationTimedOut')),
        tightMarginMm: spec.recommendedClearanceMm,
      }).then(result => {
        if (active) setFitReply({ ...inputs, result });
      }, () => {
        if (active) setFitReply({ ...inputs, result: null });
      });
    }, 25);
    return () => { active = false; window.clearTimeout(timer); };
  }, [fitAttempt, stageActive, showNail, hasCurrentSplit, splitState, extracted, nailSpecId, nailDiameterMm, nailEntry, nailTip, cuts, volume.series.engineGeneration, t]);

  // Build fragment views for STL export; mirror inside the Three.js sync effect to keep effect deps clean.
  const fragments: OsteotomyFragmentView[] = splitState
    ? splitState.meshes.map((mesh, i) => ({
      id: `frag-${i}`,
      mesh,
      transform: evaluation.fragmentTransforms[i] ?? evaluation.fragmentTransforms[evaluation.fragmentTransforms.length - 1],
    }))
    : [];

  useEffect(() => {
    const layer = layerRef.current;
    if (!stageActive || !sceneReady || !layer) return;
    const syncEval = evaluateOsteotomyPlan(cuts);
    const syncFragments: OsteotomyFragmentView[] = splitState
      ? splitState.meshes.map((mesh, i) => ({
        id: `frag-${i}`,
        mesh,
        transform: syncEval.fragmentTransforms[i] ?? syncEval.fragmentTransforms[syncEval.fragmentTransforms.length - 1],
      }))
      : [];
    const effectiveBoneOpacity = splitState ? (hideUncutCt ? 0 : 0.2) : (boneDimmed ? 0.65 : 1);
    layer.sync({
      cuts,
      selectedCutIndex,
      evaluation: syncEval,
      fragments: syncFragments,
      ghostMesh: extracted?.cortexMesh ?? null,
      showGhost,
      endosteumMesh: extracted?.endosteumMesh ?? null,
      showCanal: showCanal && hasCurrentSplit,
      centerline: extracted?.centerline ?? null,
      nail: showNail && extracted && hasCurrentSplit ? {
        visible: true,
        specId: nailSpecId,
        diameterMm: nailDiameterMm,
        entry: nailEntry,
        tip: nailTip,
        fit: nailFit,
      } : null,
      boneOpacity: effectiveBoneOpacity,
    });
    sessionRef.current?.updateLayer(OSTEOTOMY_3D_LAYER_ID, { boneOpacity: effectiveBoneOpacity });
    sessionRef.current?.requestRender();
  }, [
    stageActive, sceneReady, extracted, splitState, hasCurrentSplit, cuts, selectedCutIndex, hideUncutCt, boneDimmed, showGhost, showCanal,
    showNail, nailSpecId, nailDiameterMm, nailEntry, nailTip, nailFit, sessionRef,
  ]);

  const corrected = hasFragmentMotion(fragments);
  const bridge = window.veacom;
  const canExport = hasCurrentSplit && !!bridge && !!extracted?.watertight && fragments.length === cuts.length + 1;
  const exportRevision = useRef(0);
  useLayoutEffect(() => {
    exportRevision.current++;
  }, [cuts, extracted, splitState, stageActive]);
  const handleExportPostOpStl = async () => {
    if (!canExport || exporting) return;
    setExporting(true);
    const epoch = opEpochRef.current;
    const revision = exportRevision.current;
    const isCurrent = () => epoch === opEpochRef.current && revision === exportRevision.current;
    try {
      const prepared = prepareOsteotomyExport(extracted.cortexMesh, fragments, cuts);
      const notice = await saveOsteotomyExport(prepared, `veacom-osteotomy-${side.toLowerCase()}-${bone}`, fragments.length, bridge, isCurrent);
      if (notice && isCurrent()) onStatus(t(notice.key, notice.params));
    } finally {
      setExporting(false);
    }
  };

  // Pre-op vs Post-op Stage 1 alignment comparison when landmarks exist.
  const alignmentDiff = hasCurrentSplit && Object.keys(landmarks).length > 0 && cuts.length > 0
    ? projectPostOpAlignment(side, landmarks, cuts, evaluation, bone)
    : null;
  const activeCutEval = hasCurrentSplit ? evaluation.cuts.at(selectedCutIndex) : undefined;
  const beforeLength = alignmentDiff?.preOp.lengths.limbMm;
  const afterLength = alignmentDiff?.postOp.lengths.limbMm;
  const limbDelta = beforeLength != null && afterLength != null ? afterLength - beforeLength : null;
  const lengthDelta = limbDelta ?? evaluation.totalLengthDeltaMm;
  const changeNailLength = (newLenMm: number) => {
    const tip = imNailTipAtLength(nailEntry, nailTip, newLenMm, activeNailSpec.anteriorBowRadiusMm);
    if (tip) setNailTip(tip);
  };
  const changeNailModel = (id: string) => {
    const next = findImNailSpec(id);
    const pose = changeNailModelPose(activeNailSpec, next, nailEntry, nailTip);
    if (!pose) return;
    setNailEntry(pose.entry);
    setNailTip(pose.tip);
    setNailSpecId(next.id);
    if (!next.diametersMm.includes(nailDiameterMm)) setNailDiameterMm(next.defaultDiameterMm);
  };

  const zMin = extracted ? Math.round(extracted.boundsMin[2] + 10) : -200;
  const zMax = extracted ? Math.round(extracted.boundsMax[2] - 10) : 200;
  const canal = extracted?.centerline;
  const canalInterrupted = !!canal && !hasContinuousCanal(canal);
  const displayMinCanalR = canal?.minRadiusMm;

  if (!stageActive) return null;

  return <div className="ortho3d-ost" data-testid="ortho3d-osteotomy">
    <section className="ortho3d-card">
      <div className="ortho3d-row">
        <div className="v3d-group" role="group" aria-label={t('ortho3d.ost.bone')}>
          {(['femur', 'tibia'] as const).map(item => (
            <button key={item} type="button" className="secondary-button compact" data-action="ortho3d-ost-bone"
              aria-pressed={bone === item} disabled={busy} onClick={() => changeBone(item)}>
              {t(item === 'femur' ? 'ortho3d.ost.femur' : 'ortho3d.ost.tibia')}
            </button>
          ))}
        </div>
        <button type="button" className="primary-button compact" data-action="ortho3d-ost-extract"
          disabled={busy} onClick={() => void handleExtractBone()}>
          {busy ? t('ortho3d.ost.working') : extracted ? t('ortho3d.ost.reextract') : t('ortho3d.ost.extract')}
        </button>
      </div>
      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.threshold', { hu: thresholdHu })}</span>
        <input type="range" min={100} max={900} step={25} value={thresholdHu} disabled={busy}
          data-action="ortho3d-ost-threshold" onChange={e => setThresholdHu(Number(e.target.value))} />
      </label>
      {extracted && thresholdHu > DEFAULT_THRESHOLD_HU && <p className="field-help">{t('ortho3d.ost.thresholdHelp')}</p>}
      {extracted?.unsmoothed && <p className="field-help">{t('ortho3d.ost.unsmoothed')}</p>}
      {extracted && <div className="ortho3d-meta">
        <span>{t('ortho3d.ost.meshStats', {
          tris: extracted.triangleCount.toLocaleString(),
          canal: canalInterrupted ? t('ortho3d.ost.canalInterrupted') : displayMinCanalR != null ? `${(displayMinCanalR * 2).toFixed(1)} mm` : t('caliper.unavailable'),
        })}</span>
        <div className="ortho3d-toggles">
          <label><input type="checkbox" data-action="ortho3d-ost-hide-ct" checked={hideUncutCt} onChange={e => setHideUncutCt(e.target.checked)} /> {t('ortho3d.ost.hideCt')}</label>
          <label><input type="checkbox" data-action="ortho3d-ost-ghost" checked={showGhost} onChange={e => setShowGhost(e.target.checked)} /> {t('ortho3d.ost.ghost')}</label>
          <label><input type="checkbox" data-action="ortho3d-ost-canal" checked={showCanal} onChange={e => setShowCanal(e.target.checked)} /> {t('ortho3d.ost.canal')}</label>
        </div>
      </div>}
      {!extracted && !busy && <p className="field-help">{t('ortho3d.ost.introHint')}</p>}
      {extracted && cuts.length > 0 && !splitState && !busy && <button type="button" className="secondary-button compact"
        data-action="ortho3d-ost-retry-split" onClick={() => {
          const epoch = ++opEpochRef.current;
          setBusy(true);
          void runSplits(extracted, cuts, epoch).finally(() => { if (opEpochRef.current === epoch) setBusy(false); });
        }}>{t('ortho3d.ost.retrySplit')}</button>}
      {errorText && <div className="ortho3d-alert is-breach" role="alert">{errorText}</div>}
    </section>

    <div ref={liveDragRef} className="ortho3d-live" aria-live="polite" />

    {extracted && (!canal || (!canalInterrupted && canal.stations.length < 6)) && <p role="status">{t('ortho3d.ost.rpmMissingCenterline')}</p>}
    {canalInterrupted && <p role="status">{t('ortho3d.ost.rpmInterrupted')}</p>}
    {extracted?.centerline && !canalInterrupted && extracted.centerline.stations.length >= 6 && <section className="ortho3d-card" data-testid="ortho3d-rpm-card">
      <div className="ortho3d-row">
        <h3>{t('ortho3d.ost.rpmTitle')}</h3>
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-rpm"
          disabled={busy} onClick={() => void handleRunRpm()}>
          {t('ortho3d.ost.rpmRecalc')}
        </button>
      </div>
      {rpmResult && <>
        <div className={`ortho3d-alert ${rpmResult.rule === 'no-feasible-candidate' ? 'is-breach' : (rpmResult.rule === 'bifocal-feasible' || rpmResult.rule === 'verification-incomplete') ? 'is-tight' : 'is-safe'}`}>
          {t(`ortho3d.ost.rpmRule.${rpmResult.rule}` as MessageKey, {
            clearance: rpmResult.recommended?.minClearanceMm?.toFixed(2) ?? '',
            nail: rpmResult.nailDiameterMm,
            implant: t(activeNailSpec.labelMessage as MessageKey),
            length: catalogLength ?? currentNailLength.toFixed(2),
          })}
        </div>
        <div className="ortho3d-rpm-grid">
          {([
            [rpmResult.noCut, 'ortho3d-ost-apply-no-cut', 'ortho3d.ost.applyNoCut'],
            [rpmResult.singleCut, 'ortho3d-ost-apply-single', 'ortho3d.ost.applySingle'],
            [rpmResult.bifocal, 'ortho3d-ost-apply-bifocal', 'ortho3d.ost.applyBifocal'],
          ] as const).map(([candidate, action, label]) => {
            const clearance = candidate.verification === 'unverified'
              ? t('ortho3d.ost.fitNotVerified')
              : `${candidate.feasible ? '+' : ''}${candidate.minClearanceMm.toFixed(1)} mm`;
            return <button key={action} type="button" className="secondary-button compact" data-action={action}
              disabled={!hasCurrentSplit || !candidate.feasible} onClick={() => void applyRpmCandidate(candidate)}>
              {t(label)} ({clearance})
            </button>;
          })}
        </div>
      </>}
    </section>}

    {extracted && <section className="ortho3d-card" data-testid="ortho3d-cut-controls">
      <div className="ortho3d-row">
        <h3>{t('ortho3d.ost.cutSection')}</h3>
        <div className="v3d-group" role="group">
          <button type="button" className="secondary-button compact" data-action="ortho3d-ost-cut-count"
            aria-pressed={cuts.length === 1} disabled={busy} onClick={() => void setCutCount(1)}>
            {t('ortho3d.ost.oneCut')}
          </button>
          <button type="button" className="secondary-button compact" data-action="ortho3d-ost-cut-count"
            aria-pressed={cuts.length === 2} disabled={busy} onClick={() => void setCutCount(2)}>
            {t('ortho3d.ost.twoCuts')}
          </button>
        </div>
      </div>

      {activeCut && <>
      {cuts.length > 1 && <div className="ortho3d-tabs" role="group">
        {cuts.map((c, idx) => (
          <button key={c.id} type="button" data-action="ortho3d-ost-select-cut"
            aria-pressed={selectedCutIndex === idx} onClick={() => setSelectedCutIndex(idx)}>
            {t('ortho3d.ost.cutLabel', { index: idx + 1 })}
          </button>
        ))}
      </div>}

      <div className="ortho3d-row">
        <span className="ortho3d-sublabel">{t('ortho3d.ost.wedgeMode')}</span>
        <div className="v3d-group" role="group">
          {(['neutral', 'opening', 'closing'] as const).map(wm => (
            <button key={wm} type="button" className="secondary-button compact" data-action="ortho3d-ost-wedge"
              aria-pressed={activeCut.wedgeMode === wm} disabled={wm !== 'neutral' && !activeCut.corticalContour?.length}
              onClick={() => updateActiveCut({ wedgeMode: wm })}>
              {t(`ortho3d.ost.wedge.${wm}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.cutLevel', { z: activeCut.origin[2].toFixed(0) })}</span>
        <input type="range" min={zMin} max={zMax} step={2} value={Math.round(activeCut.origin[2])} disabled={busy}
          data-action="ortho3d-ost-cut-z"
          onChange={e => {
            const z = Number(e.target.value);
            const nextOrigin: Vec3 = [activeCut.origin[0], activeCut.origin[1], z];
            void moveCutPlane(selectedCutIndex, nextOrigin, activeCut.normal);
          }} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.coronal', { deg: activeCut.coronalDeg.toFixed(1) })}</span>
        <input type="range" min={-35} max={35} step={0.5} value={activeCut.coronalDeg}
          data-action="ortho3d-ost-coronal"
          onChange={e => updateActiveCut({ coronalDeg: Number(e.target.value) })} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.sagittal', { deg: activeCut.sagittalDeg.toFixed(1) })}</span>
        <input type="range" min={-35} max={35} step={0.5} value={activeCut.sagittalDeg}
          data-action="ortho3d-ost-sagittal"
          onChange={e => updateActiveCut({ sagittalDeg: Number(e.target.value) })} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.axial', { deg: activeCut.axialDeg.toFixed(1) })}</span>
        <input type="range" min={-45} max={45} step={0.5} value={activeCut.axialDeg}
          data-action="ortho3d-ost-axial"
          onChange={e => updateActiveCut({ axialDeg: Number(e.target.value) })} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.shiftMl', { mm: activeCut.translationMm[0].toFixed(1) })}</span>
        <input type="range" min={-20} max={20} step={0.5} value={activeCut.translationMm[0]}
          data-action="ortho3d-ost-shift-ml"
          onChange={e => updateActiveCut({ translationMm: [Number(e.target.value), activeCut.translationMm[1], activeCut.translationMm[2]] })} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.shiftAp', { mm: activeCut.translationMm[1].toFixed(1) })}</span>
        <input type="range" min={-20} max={20} step={0.5} value={activeCut.translationMm[1]}
          data-action="ortho3d-ost-shift-ap"
          onChange={e => updateActiveCut({ translationMm: [activeCut.translationMm[0], Number(e.target.value), activeCut.translationMm[2]] })} />
      </label>

      <label className="ortho3d-slider">
        <span>{t('ortho3d.ost.shiftAxial', { mm: activeCut.translationMm[2].toFixed(1) })}</span>
        <input type="range" min={-20} max={20} step={0.5} value={activeCut.translationMm[2]}
          data-action="ortho3d-ost-shift-axial"
          onChange={e => updateActiveCut({ translationMm: [activeCut.translationMm[0], activeCut.translationMm[1], Number(e.target.value)] })} />
      </label>

      {activeCutEval && <div className="ortho3d-summary-grid" data-testid="ortho3d-cut-summary">
        <span>{t('ortho3d.ost.angleReadout', { deg: activeCutEval.angularCorrectionDeg.toFixed(1) })}</span>
        <span>{activeCut.corticalContour?.length && activeCutEval.wedgeGapMm !== null
          ? t('ortho3d.ost.wedgeGap', { mm: activeCutEval.wedgeGapMm.toFixed(1) })
          : t('ortho3d.ost.wedgeUnavailable')}</span>
        <span>{t(limbDelta === null ? 'ortho3d.ost.distalCutShift' : 'ortho3d.ost.lengthDelta',
          { mm: `${lengthDelta >= 0 ? '+' : ''}${lengthDelta.toFixed(1)}` })}</span>
      </div>}

      </>}
      <div className="ortho3d-row">
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-zero" disabled={!activeCut} onClick={resetCorrections}>
          {t('ortho3d.ost.zeroAngles')}
        </button>
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-export-stl"
          disabled={!canExport || exporting} onClick={() => void handleExportPostOpStl()}>
          {t(corrected ? 'ortho3d.ost.exportFragmentStls' : 'ortho3d.ost.exportStl')}
        </button>
      </div>
      {corrected && <p className="field-help">{t('ortho3d.ost.fragmentExportNote')}</p>}
    </section>}

    {extracted && <section className="ortho3d-card" data-testid="ortho3d-nail-card">
      <div className="ortho3d-row">
        <h3>{t('ortho3d.ost.nailSection')}</h3>
        <label className="anatomy-row">
          <span className="anatomy-name">{t('ortho3d.ost.showNail')}</span>
          <input type="checkbox" role="switch" data-action="ortho3d-ost-nail-toggle" checked={showNail} onChange={e => {
            const next = e.target.checked;
            setShowNail(next);
            if (!next) setFitReply(null);
          }} />
        </label>
      </div>

      {showNail && <>
        <div className="ortho3d-nail-selects">
          <select aria-label={t('ortho3d.ost.nailModel')} data-action="ortho3d-ost-nail-spec"
            value={nailSpecId} disabled={busy} onChange={e => changeNailModel(e.target.value)}>
            {IM_NAIL_CATALOG.filter(spec => spec.bone === bone).map(spec => (
              <option key={spec.id} value={spec.id}>{t(spec.labelMessage as MessageKey)}</option>
            ))}
          </select>
          <select aria-label={t('ortho3d.ost.nailDiameter')} data-action="ortho3d-ost-nail-diameter"
            value={nailDiameterMm} disabled={busy} onChange={e => setNailDiameterMm(Number(e.target.value))}>
            {activeNailSpec.diametersMm.map(d => (
              <option key={d} value={d}>Ø {d} mm</option>
            ))}
          </select>
          <select aria-label={t('ortho3d.ost.nailLength')} data-action="ortho3d-ost-nail-length"
            value={catalogLength ?? 'custom'} disabled={busy} onChange={e => changeNailLength(Number(e.target.value))}>
            {catalogLength === undefined && <option value="custom">
              {Number.isFinite(currentNailLength) ? t('ortho3d.ost.customNailLength', { mm: currentNailLength.toFixed(2) }) : t('caliper.unavailable')}
            </option>}
            {activeNailSpec.lengthsMm.map(l => (
              <option key={l} value={l}>{l} mm</option>
            ))}
          </select>
        </div>

        {!nailFit && <p className="field-help" role="status">{t(
          hasCurrentSplit && extracted.endosteumMesh.indices.length > 0 && !currentFit ? 'ortho3d.ost.fitPending' : 'ortho3d.ost.fitUnavailable',
        )}</p>}
        {currentFit && !nailFit && <button type="button" className="secondary-button compact" data-action="ortho3d-ost-retry-fit"
          onClick={() => { setFitReply(null); setFitAttempt(n => n + 1); }}>{t('measurement.retry')}</button>}
        {nailFit && <div className={`ortho3d-alert ${!nailFit.feasible ? 'is-breach' : nailFit.tightStationCount > 0 ? 'is-tight' : 'is-safe'}`} data-testid="ortho3d-nail-status">
          {!nailFit.feasible
            ? t('ortho3d.ost.nailBreach', { breach: nailFit.maxBreachMm.toFixed(2), stations: nailFit.breachStationCount })
            : nailFit.tightStationCount > 0
              ? t('ortho3d.ost.nailTight', { clearance: nailFit.minClearanceMm.toFixed(2) })
              : t('ortho3d.ost.nailSafe', { clearance: nailFit.minClearanceMm.toFixed(2) })}
          {!!nailFit.unverifiedIntervalCount && <p>{t('ortho3d.ost.partialFit', { count: nailFit.unverifiedIntervalCount })}</p>}
        </div>}
        {nailFit?.pollerScrew && <p className="field-help">
          {t('ortho3d.ost.pollerHint', { s: nailFit.pollerScrew.stationSMm.toFixed(0), clearance: nailFit.pollerScrew.clearanceMm.toFixed(1) })}
        </p>}
      </>}
    </section>}

    {alignmentDiff && <section className="ortho3d-card">
      <h3>{t('ortho3d.ost.postOpAlignment')}</h3>
      <table className="ortho3d-table">
        <thead>
          <tr>
            <th scope="col">{t('ortho3d.metric')}</th>
            <th scope="col">{t('ortho3d.ost.preOp')}</th>
            <th scope="col">{t('ortho3d.ost.postOp')}</th>
          </tr>
        </thead>
        <tbody>
          {(['hka', 'femoralAnteversion', 'tibialTorsion', 'posteriorTibialSlope', 'mLDFA', 'MPTA'] as const).map(key => {
            const pre = alignmentDiff.preOp.metrics[key];
            const post = alignmentDiff.postOp.metrics[key];
            if (!pre || !post) return null;
            return <tr key={key}>
              <th scope="row">{t(`ortho3d.metric.${key}` as MessageKey)}</th>
              <td>{pre.value.toFixed(1)}°</td>
              <td>{post.value.toFixed(1)}°</td>
            </tr>;
          })}
        </tbody>
      </table>
    </section>}
  </div>;
}
