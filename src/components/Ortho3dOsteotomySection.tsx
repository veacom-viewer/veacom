// Stage 2 & 3 interactive 3D Osteotomy & IM Nail section inside Ortho3dPanel:
// extracts watertight dual-shell bone + medullary canal via the Step 3 Rust/WASM kernel, runs exact 1- or 2-level
// plane splits, provides 6-DOF cut-and-swing controls with 3D gizmos and live 2D MPR sync, evaluates live IM nail
// cortical breach / Poller-screw guidance via BVH SDF, runs Single-Cut vs. Bifocal RPM auto-planning, and exports
// sanitized post-op STL surfaces.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Vec3, Volume } from '../model';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import {
  extractCanalCenterline, extractSurgicalDualShell, querySurgicalMeshSdf, releaseSurgicalMeshes, splitSurgicalMesh,
} from '../api';
import type { CanalCenterline, SurgicalTriMesh } from '../imaging/surgical/meshCodec';
import type { Ortho3dLandmarks, Ortho3dSide } from '../imaging/surgical/ortho3d';
import { defaultNailForBone, findImNailSpec, IM_NAIL_CATALOG } from '../imaging/surgical/imNails';
import {
  encodeTransformedFragmentsStl, evaluateImNailFit, evaluateOsteotomyPlan, isolateDiaphysealStations,
  projectPostOpAlignment, solveSingleVsBifocalRpm, type ImNailFitEvaluation, type OsteotomyBone, type OsteotomyCutSpec,
  type RpmCandidatePlan, type RpmFeasibilityResult,
} from '../imaging/surgical/osteotomy3d';
import { add3, scale3, sub3, unit3 } from '../imaging/surgical/se3';
import {
  computeSmartBoneCrop, OSTEOTOMY_3D_LAYER_ID, OsteotomySceneLayer, type OsteotomyFragmentView,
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
  readonly centerline: CanalCenterline | null;
}

interface SplitFragmentsState {
  readonly handles: readonly number[];
  readonly meshes: readonly SurgicalTriMesh[];
  readonly loopCounts: readonly number[];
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
  const estDiam = Math.min(bone.boundsMax[0] - bone.boundsMin[0], bone.boundsMax[1] - bone.boundsMin[1]);
  return {
    id,
    origin,
    normal,
    coronalDeg: 0,
    sagittalDeg: 0,
    axialDeg: 0,
    translationMm: [0, 0, 0],
    wedgeMode: 'neutral',
    boneDiameterMm: Math.max(16, Math.min(42, estDiam * 0.6 || 22.5)),
  };
}

function orderCutsProximalFirst(cuts: readonly OsteotomyCutSpec[]): OsteotomyCutSpec[] {
  return [...cuts].sort((a, b) => b.origin[2] - a.origin[2]);
}

export function Ortho3dOsteotomySection({ volume, sessionRef, sceneReady, side, landmarks, boneDimmed, onStatus }: {
  volume: Volume;
  sessionRef: RefObject<SurgerySession | null>;
  sceneReady: boolean;
  side: Ortho3dSide;
  landmarks: Ortho3dLandmarks;
  boneDimmed: boolean;
  onStatus: (message: string) => void;
}) {
  const { t } = useTranslation();
  const scopeKey = surgicalSceneKey(volume.series);

  const [bone, setBone] = useState<OsteotomyBone>('femur');
  const [thresholdHu, setThresholdHu] = useState(325);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [extracted, setExtracted] = useState<ExtractedBoneSession | null>(null);
  const [splitState, setSplitState] = useState<SplitFragmentsState | null>(null);
  const [cuts, setCuts] = useState<OsteotomyCutSpec[]>([]);
  const [selectedCutIndex, setSelectedCutIndex] = useState(0);

  const [hideUncutCt, setHideUncutCt] = useState(true);
  const [showGhost, setShowGhost] = useState(true);
  const [showCanal, setShowCanal] = useState(true);

  const [rpmResult, setRpmResult] = useState<RpmFeasibilityResult | null>(null);
  const [showNail, setShowNail] = useState(false);
  const [nailSpecId, setNailSpecId] = useState(() => defaultNailForBone('femur').id);
  const [nailDiameterMm, setNailDiameterMm] = useState(() => defaultNailForBone('femur').defaultDiameterMm);
  const [nailEntry, setNailEntry] = useState<Vec3>([0, 0, 100]);
  const [nailTip, setNailTip] = useState<Vec3>([0, 0, -100]);
  const [nailFit, setNailFit] = useState<ImNailFitEvaluation | null>(null);

  const layerRef = useRef<OsteotomySceneLayer | null>(null);
  const liveDragRef = useRef<HTMLDivElement>(null);
  const opEpochRef = useRef(0);
  const fitEpochRef = useRef(0);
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
    setExtracted(null);
    setSplitState(null);
    setCuts([]);
    setRpmResult(null);
    setNailFit(null);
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
  ): Promise<SplitFragmentsState | null> => {
    const gen = volume.series.engineGeneration;
    if (nextCuts.length === 0) {
      setSplitState(prev => {
        if (prev) releaseTrackedHandles(prev.handles);
        return null;
      });
      return null;
    }
    const ordered = orderCutsProximalFirst(nextCuts);
    const createdHandles: number[] = [];
    const splitWithFallback = async (handle: number, origin: Vec3, normal: Vec3) => {
      try {
        return await splitSurgicalMesh(gen, { handle, origin, normal, buildBvh: false, includeGeometry: true });
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (!/cap|ear|loop|intersect/i.test(msg)) throw firstErr;
        // Real clinical CTs can land coplanar with a voxel slice or hit bone-kernel trabecular pinholes;
        // nudge 0.37 mm off-grid and fall back to the watertight outer periosteum shell if needed.
        const nudged: Vec3 = [origin[0], origin[1], origin[2] + 0.37];
        try {
          return await splitSurgicalMesh(gen, { handle, origin: nudged, normal, buildBvh: false, includeGeometry: true });
        } catch {
          if (handle !== boneSession.cortexHandle || boneSession.periosteumHandle === handle) throw firstErr;
          return await splitSurgicalMesh(gen, {
            handle: boneSession.periosteumHandle,
            origin: nudged,
            normal,
            buildBvh: false,
            includeGeometry: true,
          });
        }
      }
    };
    try {
      const sp1 = await splitWithFallback(boneSession.cortexHandle, ordered[0].origin, ordered[0].normal);
      createdHandles.push(sp1.meta.positiveHandle, sp1.meta.negativeHandle);
      if (epoch !== opEpochRef.current) {
        void releaseSurgicalMeshes(gen, { handles: createdHandles }).catch(() => {});
        return null;
      }
      if (!sp1.positive || !sp1.negative || sp1.meta.positive.triangleCount === 0 || sp1.meta.negative.triangleCount === 0) {
        void releaseSurgicalMeshes(gen, { handles: createdHandles }).catch(() => {});
        setErrorText(t('ortho3d.ost.cutMissed'));
        return null;
      }

      if (ordered.length === 1) {
        for (const h of createdHandles) activeHandlesRef.current.add(h);
        const nextSplit: SplitFragmentsState = {
          handles: createdHandles,
          meshes: [sp1.positive, sp1.negative],
          loopCounts: [sp1.meta.cutLoopCount],
        };
        setSplitState(prev => {
          if (prev) releaseTrackedHandles(prev.handles);
          return nextSplit;
        });
        setErrorText('');
        return nextSplit;
      }

      // 2-level bifocal split: Cut 2 divides the distal (`negative`) fragment of Cut 1 into middle + distal.
      const sp2 = await splitWithFallback(sp1.meta.negativeHandle, ordered[1].origin, ordered[1].normal);
      createdHandles.push(sp2.meta.positiveHandle, sp2.meta.negativeHandle);
      if (epoch !== opEpochRef.current) {
        void releaseSurgicalMeshes(gen, { handles: createdHandles }).catch(() => {});
        return null;
      }
      if (!sp2.positive || !sp2.negative || sp2.meta.positive.triangleCount === 0 || sp2.meta.negative.triangleCount === 0) {
        void releaseSurgicalMeshes(gen, { handles: createdHandles }).catch(() => {});
        setErrorText(t('ortho3d.ost.cutMissed'));
        return null;
      }
      // Intermediate `sp1.meta.negativeHandle` is superseded by sp2's positive (middle) and negative (distal).
      void releaseSurgicalMeshes(gen, { handles: [sp1.meta.negativeHandle] }).catch(() => {});
      const keptHandles = [sp1.meta.positiveHandle, sp2.meta.positiveHandle, sp2.meta.negativeHandle];
      for (const h of keptHandles) activeHandlesRef.current.add(h);
      const nextSplit: SplitFragmentsState = {
        handles: keptHandles,
        meshes: [sp1.positive, sp2.positive, sp2.negative],
        loopCounts: [sp1.meta.cutLoopCount, sp2.meta.cutLoopCount],
      };
      setSplitState(prev => {
        if (prev) releaseTrackedHandles(prev.handles);
        return nextSplit;
      });
      setErrorText('');
      return nextSplit;
    } catch (caught) {
      if (createdHandles.length) void releaseSurgicalMeshes(gen, { handles: createdHandles }).catch(() => {});
      if (epoch === opEpochRef.current) {
        setErrorText(caught instanceof Error ? caught.message : String(caught));
      }
      return null;
    }
  };

  // Extract 3D dual-shell bone, extract canal centerline, run RPM auto-plan, and create initial cut in one click!
  const handleExtractBone = async () => {
    const epoch = ++opEpochRef.current;
    setBusy(true);
    setErrorText('');
    onStatus('');
    releaseTrackedHandles();
    setExtracted(null);
    setSplitState(null);
    setRpmResult(null);
    setNailFit(null);
    setCuts([]);

    const gen = volume.series.engineGeneration;
    try {
      const crop = computeSmartBoneCrop(volume.series, side, bone, landmarks);
      const baseOpts = {
        thresholdHu,
        crop,
        includeCortex: true,
        smoothMaxDispMm: 0.25,
        targetTriangles: 120_000,
        buildBvh: true,
        includeGeometry: true,
      };
      let ext;
      try {
        ext = await extractSurgicalDualShell(volume.series, { ...baseOpts, smoothIterations: 4 });
      } catch (smoothErr) {
        // Real clinical CTs with thin osteopenic trabecular bridges can trigger the strict no-intersection
        // smoother guard; retry once with smoothIterations=0 to return the exact watertight marching-tetrahedra bone.
        const msg = smoothErr instanceof Error ? smoothErr.message : String(smoothErr);
        if (!/smooth|intersect/i.test(msg)) throw smoothErr;
        ext = await extractSurgicalDualShell(volume.series, { ...baseOpts, smoothIterations: 0 });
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

      const cortexHandle = ext.meta.cortexHandle ?? ext.meta.periosteumHandle;
      const cortexMesh = ext.cortex ?? ext.periosteum;
      const endosteumMesh = ext.endosteum ?? { positions: new Float32Array(0), indices: new Uint32Array(0) };
      if (!cortexMesh || cortexMesh.indices.length === 0) {
        setErrorText(t('ortho3d.ost.emptyMesh'));
        return;
      }

      let centerline: CanalCenterline | null = null;
      if (ext.meta.endosteum.triangleCount > 20) {
        try {
          centerline = await extractCanalCenterline(gen, {
            handle: ext.meta.endosteumHandle,
            stepMm: 3.0,
            trimMm: 8.0,
          });
        } catch {
          centerline = null;
        }
      }
      if (epoch !== opEpochRef.current) return;

      const topo = ext.meta.cortex ?? ext.meta.periosteum;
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
        centerline,
      };
      setExtracted(boneSession);

      const defaultNail = defaultNailForBone(bone);
      setNailSpecId(defaultNail.id);
      setNailDiameterMm(defaultNail.defaultDiameterMm);
      const nb = defaultNailBoundsFromSession(boneSession);
      setNailEntry(nb.entry);
      setNailTip(nb.tip);

      // Frame the 3D camera cleanly on the extracted bone so cut planes and fragments fill the viewport.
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
      sessionRef.current?.focusAxis(boneCenter, [0, -1, 0], boneSpan * 1.45, 160);

      // Immediately place a default mid-shaft cut and split the bone so cut-and-swing works right away!
      const initialCut = makeDefaultCut('cut-1', boneSession, 0.5);
      setCuts([initialCut]);
      setSelectedCutIndex(0);
      await runSplits(boneSession, [initialCut], epoch);
      if (epoch !== opEpochRef.current) return;

      // Also compute Single-Cut vs. Bifocal RPM feasibility automatically when a canal centerline is available.
      if (centerline && centerline.stations.length >= 6) {
        try {
          const rpm = await solveSingleVsBifocalRpm({
            centerline,
            nailDiameterMm: defaultNail.defaultDiameterMm,
            boneDiameterMm: initialCut.boneDiameterMm,
            queryEndosteumSdf: async pts => (await querySurgicalMeshSdf(gen, {
              handle: boneSession.endosteumHandle,
              points: pts,
            })).hits,
          });
          if (epoch === opEpochRef.current) setRpmResult(rpm);
        } catch {
          // Non-fatal: manual osteotomy and IM nail placement remain fully usable.
        }
      }
      onStatus(t('ortho3d.ost.extractedStatus', { count: topo.triangleCount.toLocaleString() }));
    } catch (caught) {
      if (epoch === opEpochRef.current) {
        setErrorText(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  // Re-run RPM feasibility when user clicks Auto-Plan (e.g., after changing nail diameter).
  const handleRunRpm = async () => {
    if (!extracted?.centerline || extracted.centerline.stations.length < 6) return;
    const epoch = opEpochRef.current;
    setBusy(true);
    setErrorText('');
    try {
      const rpm = await solveSingleVsBifocalRpm({
        centerline: extracted.centerline,
        nailDiameterMm,
        boneDiameterMm: cuts[0]?.boneDiameterMm ?? 22.5,
        queryEndosteumSdf: async pts => (await querySurgicalMeshSdf(volume.series.engineGeneration, {
          handle: extracted.endosteumHandle,
          points: pts,
        })).hits,
      });
      if (epoch === opEpochRef.current) setRpmResult(rpm);
    } catch (caught) {
      if (epoch === opEpochRef.current) setErrorText(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

  // Apply either the 1-cut or 2-cut bifocal RPM candidate directly onto the 3D bone and enable the IM nail!
  const applyRpmCandidate = async (candidate: RpmCandidatePlan) => {
    if (!extracted) return;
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
      await runSplits(extracted, ordered, epoch);
      if (epoch === opEpochRef.current) {
        onStatus(candidate.label === 'bifocal' ? t('ortho3d.ost.appliedBifocal') : t('ortho3d.ost.appliedSingle'));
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
    const epoch = ++opEpochRef.current;
    const updated = orderCutsProximalFirst(
      cuts.map((cut, i) => (i === cutIndex ? { ...cut, origin, normal: unit3(normal) ?? cut.normal } : cut)),
    );
    setCuts(updated);
    setBusy(true);
    try {
      await runSplits(extracted, updated, epoch);
    } finally {
      if (epoch === opEpochRef.current) setBusy(false);
    }
  };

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
      const len = Math.hypot(tip[0] - entry[0], tip[1] - entry[1], tip[2] - entry[2]);
      liveDragRef.current.textContent = `IM ${nailDiameterMm} × ${len.toFixed(0)} mm`;
    }
  });
  const handleNailCommit = useEffectEvent((entry: Vec3, tip: Vec3) => {
    if (liveDragRef.current) liveDragRef.current.textContent = '';
    setNailEntry(entry);
    setNailTip(tip);
  });

  // Mount and dispose the imperative 3D Osteotomy SceneLayer, freeing Rust/WASM handles on unmount.
  useEffect(() => {
    const session = sessionRef.current;
    if (!sceneReady || !session) return;
    const layer = new OsteotomySceneLayer({
      scopeKey,
      boneOpacity: initialBoneOpacity(),
      onCutPlaneDragLive: (idx, o) => handleCutPlaneLive(idx, o),
      onCutPlaneCommit: (idx, o, n) => handleCutPlaneCommit(idx, o, n),
      onHingeAngleDragLive: (idx, deg) => handleHingeLive(idx, deg),
      onHingeAngleCommit: (idx, deg) => handleHingeCommit(idx, deg),
      onNailTrajectoryLive: (a, b) => handleNailLive(a, b),
      onNailTrajectoryCommit: (a, b) => handleNailCommit(a, b),
    });
    layerRef.current = layer;
    session.setLayer(layer.layer);
    return () => {
      opEpochRef.current += 1;
      if (layerRef.current === layer) layerRef.current = null;
      if (session.getLayer(OSTEOTOMY_3D_LAYER_ID) === layer.layer) {
        session.removeLayer(OSTEOTOMY_3D_LAYER_ID);
      }
      releaseAllOnUnmount();
    };
  }, [sceneReady, scopeKey, sessionRef]);

  // Evaluate IM nail fit via Rust/WASM BVH SDF whenever nail or osteotomy poses change.
  useEffect(() => {
    if (!showNail || !extracted || extracted.endosteumMesh.indices.length === 0) {
      return;
    }
    const stamp = ++fitEpochRef.current;
    const spec = findImNailSpec(nailSpecId);
    const evalNow = evaluateOsteotomyPlan(cuts);
    const timer = window.setTimeout(() => {
      void evaluateImNailFit({
        entry: nailEntry,
        tip: nailTip,
        diameterMm: nailDiameterMm,
        anteriorBowRadiusMm: spec.anteriorBowRadiusMm,
        stationCount: 160,
        cuts,
        fragmentTransforms: evalNow.fragmentTransforms,
        queryEndosteumSdf: async pts => (await querySurgicalMeshSdf(volume.series.engineGeneration, {
          handle: extracted.endosteumHandle,
          points: pts,
        })).hits,
        tightMarginMm: spec.recommendedClearanceMm,
      }).then(result => {
        if (stamp === fitEpochRef.current) setNailFit(result);
      }).catch(() => {});
    }, 25);
    return () => { window.clearTimeout(timer); };
  }, [showNail, extracted, nailSpecId, nailDiameterMm, nailEntry, nailTip, cuts, volume.series.engineGeneration]);

  // Build fragment views for STL export; mirror inside the Three.js sync effect to keep effect deps clean.
  const fragments: OsteotomyFragmentView[] = splitState
    ? splitState.meshes.map((mesh, i) => ({
      id: `frag-${i}`,
      mesh,
      transform: evaluation.fragmentTransforms[i] ?? evaluation.fragmentTransforms[evaluation.fragmentTransforms.length - 1],
    }))
    : extracted
      ? [{ id: 'intact', mesh: extracted.cortexMesh, transform: evaluation.fragmentTransforms[0] }]
      : [];

  useEffect(() => {
    const layer = layerRef.current;
    if (!sceneReady || !layer) return;
    const syncEval = evaluateOsteotomyPlan(cuts);
    const syncFragments: OsteotomyFragmentView[] = splitState
      ? splitState.meshes.map((mesh, i) => ({
        id: `frag-${i}`,
        mesh,
        transform: syncEval.fragmentTransforms[i] ?? syncEval.fragmentTransforms[syncEval.fragmentTransforms.length - 1],
      }))
      : extracted
        ? [{ id: 'intact', mesh: extracted.cortexMesh, transform: syncEval.fragmentTransforms[0] }]
        : [];
    const effectiveBoneOpacity = extracted ? (hideUncutCt ? 0 : 0.2) : (boneDimmed ? 0.65 : 1);
    layer.sync({
      cuts,
      selectedCutIndex,
      evaluation: syncEval,
      fragments: syncFragments,
      ghostMesh: extracted?.cortexMesh ?? null,
      showGhost,
      endosteumMesh: extracted?.endosteumMesh ?? null,
      showCanal,
      centerline: extracted?.centerline ?? null,
      nail: showNail && extracted ? {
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
    sceneReady, extracted, splitState, cuts, selectedCutIndex, hideUncutCt, boneDimmed, showGhost, showCanal,
    showNail, nailSpecId, nailDiameterMm, nailEntry, nailTip, nailFit, sessionRef,
  ]);

  // Export sanitized post-op STL with all fragments baked into their corrected SE(3) positions.
  const handleExportPostOpStl = () => {
    if (fragments.length === 0) return;
    const stl = encodeTransformedFragmentsStl(fragments);
    const copy = new Uint8Array(stl.byteLength);
    copy.set(stl);
    const blob = new Blob([copy], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `veacom-osteotomy-${side.toLowerCase()}-${bone}.stl`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onStatus(t('ortho3d.ost.stlExported', { kb: Math.round(stl.byteLength / 1024) }));
  };

  // Pre-op vs Post-op Stage 1 alignment comparison when landmarks exist.
  const alignmentDiff = Object.keys(landmarks).length > 0 && cuts.length > 0
    ? projectPostOpAlignment(side, landmarks, cuts, evaluation)
    : null;
  const activeCutEval = evaluation.cuts.at(selectedCutIndex);
  const activeNailSpec = findImNailSpec(nailSpecId);

  const changeNailLength = (newLenMm: number) => {
    const dir = unit3(sub3(nailTip, nailEntry)) ?? [0, 0, -1];
    setNailTip(add3(nailEntry, scale3(dir, newLenMm)));
  };

  const currentNailLength = Math.round(Math.hypot(
    nailTip[0] - nailEntry[0],
    nailTip[1] - nailEntry[1],
    nailTip[2] - nailEntry[2],
  ));

  const zMin = extracted ? Math.round(extracted.boundsMin[2] + 10) : -200;
  const zMax = extracted ? Math.round(extracted.boundsMax[2] - 10) : 200;
  const shaftStations = extracted?.centerline ? isolateDiaphysealStations(extracted.centerline) : [];
  const displayMinCanalR = shaftStations.length > 0
    ? Math.min(...shaftStations.map(s => s.inscribedRadiusMm))
    : (extracted?.centerline?.minRadiusMm ?? null);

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
      {extracted && <div className="ortho3d-meta">
        <span>{t('ortho3d.ost.meshStats', {
          tris: extracted.triangleCount.toLocaleString(),
          canal: displayMinCanalR != null ? `${(displayMinCanalR * 2).toFixed(1)} mm` : '-',
        })}</span>
        <div className="ortho3d-toggles">
          <label><input type="checkbox" data-action="ortho3d-ost-hide-ct" checked={hideUncutCt} onChange={e => setHideUncutCt(e.target.checked)} /> {t('ortho3d.ost.hideCt')}</label>
          <label><input type="checkbox" data-action="ortho3d-ost-ghost" checked={showGhost} onChange={e => setShowGhost(e.target.checked)} /> {t('ortho3d.ost.ghost')}</label>
          <label><input type="checkbox" data-action="ortho3d-ost-canal" checked={showCanal} onChange={e => setShowCanal(e.target.checked)} /> {t('ortho3d.ost.canal')}</label>
        </div>
      </div>}
      {!extracted && !busy && <p className="field-help">{t('ortho3d.ost.introHint')}</p>}
      {errorText && <div className="ortho3d-alert is-breach" role="alert">{errorText}</div>}
    </section>

    <div ref={liveDragRef} className="ortho3d-live" aria-live="polite" />

    {extracted && rpmResult && <section className="ortho3d-card" data-testid="ortho3d-rpm-card">
      <div className="ortho3d-row">
        <h3>{t('ortho3d.ost.rpmTitle')}</h3>
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-rpm"
          disabled={busy} onClick={() => void handleRunRpm()}>
          {t('ortho3d.ost.rpmRecalc')}
        </button>
      </div>
      <div className={`ortho3d-alert ${rpmResult.rule === 'infeasible-canal-too-narrow' ? 'is-breach' : rpmResult.rule === 'bifocal-required' ? 'is-tight' : 'is-safe'}`}>
        {t(`ortho3d.ost.rpmRule.${rpmResult.rule}` as MessageKey, {
          bend: rpmResult.totalBendDeg.toFixed(1),
          breach: rpmResult.singleCut.maxBreachMm.toFixed(1),
          clearance: rpmResult.recommended.minClearanceMm.toFixed(2),
          nail: rpmResult.nailDiameterMm,
        })}
      </div>
      <div className="ortho3d-rpm-grid">
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-apply-single"
          disabled={busy} onClick={() => void applyRpmCandidate(rpmResult.singleCut)}>
          {t('ortho3d.ost.applySingle')} ({rpmResult.singleCut.feasible ? `+${rpmResult.singleCut.minClearanceMm.toFixed(1)}` : `-${rpmResult.singleCut.maxBreachMm.toFixed(1)}`} mm)
        </button>
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-apply-bifocal"
          disabled={busy} onClick={() => void applyRpmCandidate(rpmResult.bifocal)}>
          {t('ortho3d.ost.applyBifocal')} ({rpmResult.bifocal.feasible ? `+${rpmResult.bifocal.minClearanceMm.toFixed(1)}` : `-${rpmResult.bifocal.maxBreachMm.toFixed(1)}`} mm)
        </button>
      </div>
    </section>}

    {extracted && activeCut && <section className="ortho3d-card" data-testid="ortho3d-cut-controls">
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
              aria-pressed={activeCut.wedgeMode === wm} onClick={() => updateActiveCut({ wedgeMode: wm })}>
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
        <span>{t('ortho3d.ost.wedgeGap', { mm: activeCutEval.wedgeGapMm.toFixed(1) })}</span>
        <span>{t('ortho3d.ost.lengthDelta', { mm: `${evaluation.totalLengthDeltaMm >= 0 ? '+' : ''}${evaluation.totalLengthDeltaMm.toFixed(1)}` })}</span>
      </div>}

      <div className="ortho3d-row">
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-zero" onClick={resetCorrections}>
          {t('ortho3d.ost.zeroAngles')}
        </button>
        <button type="button" className="secondary-button compact" data-action="ortho3d-ost-export-stl"
          disabled={fragments.length === 0} onClick={handleExportPostOpStl}>
          {t('ortho3d.ost.exportStl')}
        </button>
      </div>
    </section>}

    {extracted && <section className="ortho3d-card" data-testid="ortho3d-nail-card">
      <div className="ortho3d-row">
        <h3>{t('ortho3d.ost.nailSection')}</h3>
        <label className="anatomy-row">
          <span className="anatomy-name">{t('ortho3d.ost.showNail')}</span>
          <input type="checkbox" role="switch" data-action="ortho3d-ost-nail-toggle" checked={showNail} onChange={e => {
            const next = e.target.checked;
            setShowNail(next);
            if (!next) setNailFit(null);
          }} />
        </label>
      </div>

      {showNail && <>
        <div className="ortho3d-nail-selects">
          <select aria-label={t('ortho3d.ost.nailModel')} data-action="ortho3d-ost-nail-spec"
            value={nailSpecId} onChange={e => {
              const next = findImNailSpec(e.target.value);
              setNailSpecId(next.id);
              if (!next.diametersMm.includes(nailDiameterMm)) setNailDiameterMm(next.defaultDiameterMm);
            }}>
            {IM_NAIL_CATALOG.map(spec => (
              <option key={spec.id} value={spec.id}>{t(spec.labelMessage as MessageKey)}</option>
            ))}
          </select>
          <select aria-label={t('ortho3d.ost.nailDiameter')} data-action="ortho3d-ost-nail-diameter"
            value={nailDiameterMm} onChange={e => setNailDiameterMm(Number(e.target.value))}>
            {activeNailSpec.diametersMm.map(d => (
              <option key={d} value={d}>Ø {d} mm</option>
            ))}
          </select>
          <select aria-label={t('ortho3d.ost.nailLength')} data-action="ortho3d-ost-nail-length"
            value={activeNailSpec.lengthsMm.reduce((best, l) => (Math.abs(l - currentNailLength) < Math.abs(best - currentNailLength) ? l : best), activeNailSpec.defaultLengthMm)}
            onChange={e => changeNailLength(Number(e.target.value))}>
            {activeNailSpec.lengthsMm.map(l => (
              <option key={l} value={l}>{l} mm</option>
            ))}
          </select>
        </div>

        {nailFit && <div className={`ortho3d-alert ${!nailFit.feasible ? 'is-breach' : nailFit.tightStationCount > 0 ? 'is-tight' : 'is-safe'}`} data-testid="ortho3d-nail-status">
          {!nailFit.feasible
            ? t('ortho3d.ost.nailBreach', { breach: nailFit.maxBreachMm.toFixed(2), stations: nailFit.breachStationCount })
            : nailFit.tightStationCount > 0
              ? t('ortho3d.ost.nailTight', { clearance: nailFit.minClearanceMm.toFixed(2) })
              : t('ortho3d.ost.nailSafe', { clearance: nailFit.minClearanceMm.toFixed(2) })}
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
