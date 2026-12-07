//! Medullary endosteal canal centerline and 3D inscribed radius `r(s)` extractor.
//! Slices the watertight endosteal canal shell along its principal longitudinal axis (found by exact 3x3 symmetric
//! Jacobi eigendecomposition), finds each slice's largest closed cross-section centroid, refines the center inside
//! the slice plane by exact 3D BVH signed-distance ascent, and splits the output into contiguous segments whenever
//! solid bone interrupts the lumen so obstructions are never bridged and whole-canal minimums are withheld when
//! coverage is incomplete.

use crate::mesh::bvh::MeshBvh;
use crate::mesh::split::orthonormal_plane_basis;
use crate::mesh::{MeshError, TriMesh};
use serde::Serialize;
use std::collections::HashMap;

/// Hard ceiling on sampled axial stations per centerline call (explicitly validated, never silently truncated).
pub const MAX_CENTERLINE_STATIONS: usize = 4000;
/// Minimum closed cross-section area (mm^2) accepted as a patent canal lumen (~0.11 mm radius, preserving narrowings).
const MIN_LOOP_AREA_MM2: f64 = 0.04;
/// Minimum 3D inscribed radius (mm) accepted for a valid station.
const MIN_INSCRIBED_RADIUS_MM: f64 = 0.05;

/// One sampled axial station along the medullary canal centerline.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanalStation {
    /// Coordinate along the canal's principal sweep axis in patient mm.
    pub s_mm: f64,
    /// Centerline 3D coordinate in patient mm (DICOM LPS).
    pub point: [f64; 3],
    /// Exact 3D inscribed radius (minimum distance to the entire endosteal wall) in mm.
    pub inscribed_radius_mm: f64,
    /// Cross-sectional canal area in the slice plane in mm^2.
    pub area_mm2: f64,
}

/// One uninterrupted contiguous segment of a medullary canal.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanalSegment {
    pub start_s_mm: f64,
    pub end_s_mm: f64,
    pub stations: Vec<CanalStation>,
    pub min_radius_mm: f64,
    pub mean_radius_mm: f64,
    pub arc_length_mm: f64,
}

/// Complete medullary canal centerline & caliber profile with explicit obstruction and continuity reporting.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanalCenterline {
    pub axis: [f64; 3],
    pub stations: Vec<CanalStation>,
    pub segments: Vec<CanalSegment>,
    /// True only when every sampled slice in `[start, end]` had a patent lumen and no solid septum interrupted it.
    pub continuous: bool,
    /// Number of sampled slices in `[start, end]` with no valid patent canal cross-section.
    pub missing_slice_count: usize,
    /// Whole-canal minimum inscribed radius; withheld (`None`) when `continuous` is false so obstructed canals
    /// never report a misleadingly safe whole-canal clearance.
    pub min_radius_mm: Option<f64>,
    pub mean_radius_mm: f64,
    /// Sum of contiguous segment arc lengths in mm (never bridges across solid obstructions).
    pub arc_length_mm: f64,
}

type EdgeKey = (u32, u32);
type SliceSeg = (EdgeKey, EdgeKey, [f64; 2], [f64; 2]);
type BestLoop = (f64, f64, f64, Vec<([f64; 2], [f64; 2])>);

/// Extracts the medullary canal centerline and exact 3D inscribed radius `r(s)` from a watertight `endosteum` mesh
/// and its `MeshBvh`. `step_mm` sets axial sampling spacing (e.g. `2.0` mm); `trim_mm` trims flat end caps (`4.0` mm).
pub fn extract_canal_centerline(
    endosteum: &TriMesh,
    bvh: &MeshBvh,
    axis_hint: Option<[f64; 3]>,
    step_mm: f64,
    trim_mm: f64,
) -> Result<CanalCenterline, MeshError> {
    if endosteum.positions.is_empty() || endosteum.indices.is_empty() {
        return Err(MeshError::Invalid(
            "Endosteal mesh is empty; cannot compute canal centerline".into(),
        ));
    }
    if !step_mm.is_finite() || step_mm <= 0.05 || !trim_mm.is_finite() || trim_mm < 0.0 {
        return Err(MeshError::Invalid(
            "Invalid centerline step_mm or trim_mm".into(),
        ));
    }

    let axis = match axis_hint {
        Some(a) => {
            if !a.iter().all(|v| v.is_finite()) {
                return Err(MeshError::Invalid("axis_hint must be finite".into()));
            }
            let len = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
            if len < 1e-9 {
                return Err(MeshError::Invalid("axis_hint must be non-zero".into()));
            }
            [a[0] / len, a[1] / len, a[2] / len]
        }
        None => principal_axis(endosteum),
    };
    let (u_axis, v_axis) = orthonormal_plane_basis(axis);

    let mut s_min = f64::INFINITY;
    let mut s_max = f64::NEG_INFINITY;
    for p in &endosteum.positions {
        let s = p[0] as f64 * axis[0] + p[1] as f64 * axis[1] + p[2] as f64 * axis[2];
        if s < s_min {
            s_min = s;
        }
        if s > s_max {
            s_max = s;
        }
    }
    let start = s_min + trim_mm;
    let end = s_max - trim_mm;
    if end <= start {
        return Err(MeshError::Invalid(
            "Canal extent is shorter than twice trim_mm".into(),
        ));
    }

    let raw_steps = ((end - start) / step_mm).ceil();
    if !raw_steps.is_finite()
        || raw_steps < 1.0
        || (raw_steps as usize) + 1 > MAX_CENTERLINE_STATIONS
    {
        return Err(MeshError::Invalid(format!(
            "Requested centerline sampling ({} stations for {:.1} mm at {:.2} mm step) exceeds limit of {MAX_CENTERLINE_STATIONS}; increase stepMm",
            (raw_steps as usize).saturating_add(1),
            end - start,
            step_mm
        )));
    }
    let count = (raw_steps as usize) + 1;

    // Precompute per-triangle axis span `[t_min, t_max]` so each slice skips >97% of triangles immediately.
    let tri_spans: Vec<(f64, f64)> = endosteum
        .indices
        .iter()
        .map(|&[ia, ib, ic]| {
            let pa = endosteum.positions[ia as usize];
            let pb = endosteum.positions[ib as usize];
            let pc = endosteum.positions[ic as usize];
            let sa = pa[0] as f64 * axis[0] + pa[1] as f64 * axis[1] + pa[2] as f64 * axis[2];
            let sb = pb[0] as f64 * axis[0] + pb[1] as f64 * axis[1] + pb[2] as f64 * axis[2];
            let sc = pc[0] as f64 * axis[0] + pc[1] as f64 * axis[1] + pc[2] as f64 * axis[2];
            (sa.min(sb).min(sc), sa.max(sb).max(sc))
        })
        .collect();

    let mut segments_raw: Vec<Vec<CanalStation>> = Vec::new();
    let mut current_seg: Vec<CanalStation> = Vec::new();
    let mut missing_slice_count = 0usize;
    let mut wall_breaks = 0usize;
    let mut segs: Vec<SliceSeg> = Vec::with_capacity(128);

    let to_world = |s: f64, u: f64, v: f64| -> [f64; 3] {
        [
            axis[0] * s + u_axis[0] * u + v_axis[0] * v,
            axis[1] * s + u_axis[1] * u + v_axis[1] * v,
            axis[2] * s + u_axis[2] * u + v_axis[2] * v,
        ]
    };

    for k in 0..count {
        let s = if k + 1 == count {
            end
        } else {
            (start + k as f64 * step_mm).min(end)
        };
        segs.clear();
        for (ti, &(lo, hi)) in tri_spans.iter().enumerate() {
            if s < lo - 1e-7 || s > hi + 1e-7 {
                continue;
            }
            let verts_idx = endosteum.indices[ti];
            let pts = [
                endosteum.positions[verts_idx[0] as usize],
                endosteum.positions[verts_idx[1] as usize],
                endosteum.positions[verts_idx[2] as usize],
            ];
            let ds = [0, 1, 2].map(|i| {
                let d = pts[i][0] as f64 * axis[0]
                    + pts[i][1] as f64 * axis[1]
                    + pts[i][2] as f64 * axis[2]
                    - s;
                if d.abs() < 1e-9 { 1e-9 } else { d }
            });
            let mut hits = [[0.0f64; 2]; 2];
            let mut edge_keys = [(0u32, 0u32); 2];
            let mut nh = 0usize;
            for (e0, e1) in [(0, 1), (1, 2), (2, 0)] {
                let d0 = ds[e0];
                let d1 = ds[e1];
                if (d0 < 0.0 && d1 > 0.0) || (d1 < 0.0 && d0 > 0.0) {
                    let t = d0 / (d0 - d1);
                    let px = pts[e0][0] as f64 + t * (pts[e1][0] as f64 - pts[e0][0] as f64);
                    let py = pts[e0][1] as f64 + t * (pts[e1][1] as f64 - pts[e0][1] as f64);
                    let pz = pts[e0][2] as f64 + t * (pts[e1][2] as f64 - pts[e0][2] as f64);
                    if nh < 2 {
                        let va = verts_idx[e0];
                        let vb = verts_idx[e1];
                        edge_keys[nh] = if va < vb { (va, vb) } else { (vb, va) };
                        hits[nh] = [
                            px * u_axis[0] + py * u_axis[1] + pz * u_axis[2],
                            px * v_axis[0] + py * v_axis[1] + pz * v_axis[2],
                        ];
                        nh += 1;
                    }
                }
            }
            if nh == 2 {
                let pa = pts[0];
                let pb = pts[1];
                let pc = pts[2];
                let fnx = (pb[1] - pa[1]) as f64 * (pc[2] - pa[2]) as f64
                    - (pb[2] - pa[2]) as f64 * (pc[1] - pa[1]) as f64;
                let fny = (pb[2] - pa[2]) as f64 * (pc[0] - pa[0]) as f64
                    - (pb[0] - pa[0]) as f64 * (pc[2] - pa[2]) as f64;
                let fnz = (pb[0] - pa[0]) as f64 * (pc[1] - pa[1]) as f64
                    - (pb[1] - pa[1]) as f64 * (pc[0] - pa[0]) as f64;
                let nx2 = fnx * u_axis[0] + fny * u_axis[1] + fnz * u_axis[2];
                let ny2 = fnx * v_axis[0] + fny * v_axis[1] + fnz * v_axis[2];
                let dx = hits[1][0] - hits[0][0];
                let dy = hits[1][1] - hits[0][1];
                if dy * nx2 - dx * ny2 >= 0.0 {
                    segs.push((edge_keys[0], edge_keys[1], hits[0], hits[1]));
                } else {
                    segs.push((edge_keys[1], edge_keys[0], hits[1], hits[0]));
                }
            }
        }

        let station_opt = if segs.len() >= 3 {
            extract_slice_station(s, &segs, endosteum, bvh, &to_world, u_axis, v_axis)
        } else {
            None
        };

        if let Some(st) = station_opt {
            // Also verify the midpoint between consecutive stations stays inside the lumen so a solid septum thinner
            // than `step_mm` breaks the segment rather than bridging solid bone.
            if let Some(prev) = current_seg.last() {
                let mid = [
                    0.5 * (prev.point[0] + st.point[0]),
                    0.5 * (prev.point[1] + st.point[1]),
                    0.5 * (prev.point[2] + st.point[2]),
                ];
                let mid_inside = bvh
                    .signed_distance(endosteum, mid)
                    .is_some_and(|h| h.signed_distance < 0.0);
                if !mid_inside {
                    segments_raw.push(std::mem::take(&mut current_seg));
                    wall_breaks += 1;
                }
            }
            current_seg.push(st);
        } else {
            missing_slice_count += 1;
            if !current_seg.is_empty() {
                segments_raw.push(std::mem::take(&mut current_seg));
            }
        }
    }
    if !current_seg.is_empty() {
        segments_raw.push(current_seg);
    }

    if segments_raw.is_empty() {
        return Err(MeshError::Failed(
            "No valid medullary canal cross-sections found".into(),
        ));
    }

    let mut segments = Vec::with_capacity(segments_raw.len());
    let mut all_stations = Vec::new();
    let mut total_arc_length = 0.0;
    let mut total_radius_sum = 0.0;
    let mut global_min_radius = f64::INFINITY;

    for seg_stations in segments_raw {
        let start_s_mm = seg_stations[0].s_mm;
        let end_s_mm = seg_stations[seg_stations.len() - 1].s_mm;
        let mut seg_min = f64::INFINITY;
        let mut seg_sum = 0.0;
        let mut seg_arc = 0.0;
        for (i, st) in seg_stations.iter().enumerate() {
            if st.inscribed_radius_mm < seg_min {
                seg_min = st.inscribed_radius_mm;
            }
            if st.inscribed_radius_mm < global_min_radius {
                global_min_radius = st.inscribed_radius_mm;
            }
            seg_sum += st.inscribed_radius_mm;
            if i > 0 {
                let p = seg_stations[i - 1].point;
                let q = st.point;
                seg_arc +=
                    ((q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2) + (q[2] - p[2]).powi(2)).sqrt();
            }
        }
        let seg_mean = seg_sum / seg_stations.len() as f64;
        total_arc_length += seg_arc;
        total_radius_sum += seg_sum;
        all_stations.extend_from_slice(&seg_stations);
        segments.push(CanalSegment {
            start_s_mm,
            end_s_mm,
            stations: seg_stations,
            min_radius_mm: seg_min,
            mean_radius_mm: seg_mean,
            arc_length_mm: seg_arc,
        });
    }

    let continuous = segments.len() == 1 && missing_slice_count == 0 && wall_breaks == 0;
    let mean_radius_mm = total_radius_sum / all_stations.len() as f64;

    Ok(CanalCenterline {
        axis,
        stations: all_stations,
        segments,
        continuous,
        missing_slice_count,
        min_radius_mm: continuous.then_some(global_min_radius),
        mean_radius_mm,
        arc_length_mm: total_arc_length,
    })
}

fn extract_slice_station(
    s: f64,
    segs: &[SliceSeg],
    endosteum: &TriMesh,
    bvh: &MeshBvh,
    to_world: &impl Fn(f64, f64, f64) -> [f64; 3],
    u_axis: [f64; 3],
    v_axis: [f64; 3],
) -> Option<CanalStation> {
    let mut adj: HashMap<(u32, u32), Vec<usize>> = HashMap::with_capacity(segs.len());
    for (si, &(from_k, _, _, _)) in segs.iter().enumerate() {
        adj.entry(from_k).or_default().push(si);
    }
    let mut used = vec![false; segs.len()];
    let mut best_loop: Option<BestLoop> = None;
    for start_idx in 0..segs.len() {
        if used[start_idx] {
            continue;
        }
        let start_key = segs[start_idx].0;
        let mut cur_idx = start_idx;
        let mut ring_segs: Vec<([f64; 2], [f64; 2])> = Vec::new();
        let mut closed = false;
        loop {
            used[cur_idx] = true;
            let (_, to_k, a, b) = segs[cur_idx];
            ring_segs.push((a, b));
            if to_k == start_key {
                closed = true;
                break;
            }
            let next_opt = adj
                .get(&to_k)
                .and_then(|list| list.iter().copied().find(|&ni| !used[ni]));
            match next_opt {
                Some(ni) => cur_idx = ni,
                None => break,
            }
        }
        if !closed || ring_segs.len() < 3 {
            continue;
        }
        let mut area2 = 0.0;
        let mut cx = 0.0;
        let mut cy = 0.0;
        for &(a, b) in &ring_segs {
            let cross = a[0] * b[1] - b[0] * a[1];
            area2 += cross;
            cx += (a[0] + b[0]) * cross;
            cy += (a[1] + b[1]) * cross;
        }
        let area = 0.5 * area2.abs();
        if area >= MIN_LOOP_AREA_MM2 && best_loop.as_ref().is_none_or(|b| area > b.0) {
            best_loop = Some((area, cx / (3.0 * area2), cy / (3.0 * area2), ring_segs));
        }
    }
    let (area, mut u_c, mut v_c, best_ring) = best_loop?;

    // Refine center inside the slice plane by ascending the exact 3D BVH inscribed distance `-signed_distance`.
    let mut pt = to_world(s, u_c, v_c);
    let mut best_hit = bvh.signed_distance(endosteum, pt)?;
    if best_hit.signed_distance >= 0.0 {
        let inv = 1.0 / best_ring.len() as f64;
        u_c = best_ring
            .iter()
            .map(|(a, b)| 0.5 * (a[0] + b[0]))
            .sum::<f64>()
            * inv;
        v_c = best_ring
            .iter()
            .map(|(a, b)| 0.5 * (a[1] + b[1]))
            .sum::<f64>()
            * inv;
        pt = to_world(s, u_c, v_c);
        best_hit = bvh.signed_distance(endosteum, pt)?;
    }
    let mut best_r = (-best_hit.signed_distance).max(0.0);
    let approx_r = (area / std::f64::consts::PI).sqrt();
    let mut step_len = (approx_r * 0.25).clamp(0.05, 0.4);
    for _ in 0..12 {
        let away = [
            pt[0] - best_hit.closest_point[0],
            pt[1] - best_hit.closest_point[1],
            pt[2] - best_hit.closest_point[2],
        ];
        let du = away[0] * u_axis[0] + away[1] * u_axis[1] + away[2] * u_axis[2];
        let dv = away[0] * v_axis[0] + away[1] * v_axis[1] + away[2] * v_axis[2];
        let dlen = (du * du + dv * dv).sqrt();
        if dlen < 1e-9 || step_len < 1e-3 {
            break;
        }
        let cand_u = u_c + (du / dlen) * step_len;
        let cand_v = v_c + (dv / dlen) * step_len;
        let cand_pt = to_world(s, cand_u, cand_v);
        if let Some(hit) = bvh.signed_distance(endosteum, cand_pt) {
            let r = (-hit.signed_distance).max(0.0);
            if r > best_r {
                u_c = cand_u;
                v_c = cand_v;
                pt = cand_pt;
                best_hit = hit;
                best_r = r;
                step_len *= 0.8;
                continue;
            }
        }
        step_len *= 0.5;
    }

    if best_r > MIN_INSCRIBED_RADIUS_MM {
        Some(CanalStation {
            s_mm: s,
            point: pt,
            inscribed_radius_mm: best_r,
            area_mm2: area,
        })
    } else {
        None
    }
}

/// Dominant longitudinal eigenvector of vertex covariance via exact symmetric 3x3 Jacobi eigendecomposition.
/// Never stalls on secondary coordinate-axis eigenvectors (unlike fixed-start power iteration) and orients the
/// resulting unit vector deterministically.
fn principal_axis(mesh: &TriMesh) -> [f64; 3] {
    let n = mesh.positions.len() as f64;
    let mut mean = [0.0f64; 3];
    for p in &mesh.positions {
        mean[0] += p[0] as f64;
        mean[1] += p[1] as f64;
        mean[2] += p[2] as f64;
    }
    mean[0] /= n;
    mean[1] /= n;
    mean[2] /= n;

    let mut a = [[0.0f64; 3]; 3];
    for p in &mesh.positions {
        let d = [
            p[0] as f64 - mean[0],
            p[1] as f64 - mean[1],
            p[2] as f64 - mean[2],
        ];
        for r in 0..3 {
            for c in 0..3 {
                a[r][c] += d[r] * d[c];
            }
        }
    }

    // Jacobi rotations diagonalize symmetric 3x3 covariance to machine precision in <= 20 sweeps.
    let mut vecs = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..24 {
        let mut p = 0usize;
        let mut q = 1usize;
        let mut max_off = a[0][1].abs();
        if a[0][2].abs() > max_off {
            max_off = a[0][2].abs();
            p = 0;
            q = 2;
        }
        if a[1][2].abs() > max_off {
            max_off = a[1][2].abs();
            p = 1;
            q = 2;
        }
        if max_off < 1e-12 {
            break;
        }
        let diff = a[q][q] - a[p][p];
        let t = if diff.abs() < 1e-18 {
            if a[p][q] >= 0.0 { 1.0 } else { -1.0 }
        } else {
            let tau = diff / (2.0 * a[p][q]);
            if tau >= 0.0 {
                1.0 / (tau + (1.0 + tau * tau).sqrt())
            } else {
                -1.0 / (-tau + (1.0 + tau * tau).sqrt())
            }
        };
        let c = 1.0 / (1.0 + t * t).sqrt();
        let s = t * c;
        let app = a[p][p];
        let aqq = a[q][q];
        let apq = a[p][q];
        a[p][p] = app - t * apq;
        a[q][q] = aqq + t * apq;
        a[p][q] = 0.0;
        a[q][p] = 0.0;
        let r = 3 - p - q;
        let arp = a[r][p];
        let arq = a[r][q];
        a[r][p] = c * arp - s * arq;
        a[p][r] = a[r][p];
        a[r][q] = s * arp + c * arq;
        a[q][r] = a[r][q];
        for row in &mut vecs {
            let vp = row[p];
            let vq = row[q];
            row[p] = c * vp - s * vq;
            row[q] = s * vp + c * vq;
        }
    }

    let mut best_col = 0usize;
    if a[1][1] > a[best_col][best_col] {
        best_col = 1;
    }
    if a[2][2] > a[best_col][best_col] {
        best_col = 2;
    }
    let mut v = [vecs[0][best_col], vecs[1][best_col], vecs[2][best_col]];
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len < 1e-18 {
        return [0.0, 0.0, 1.0];
    }
    v = [v[0] / len, v[1] / len, v[2] / len];
    // Deterministic sign: make the largest-magnitude component positive (preferring +Z on ties).
    let dom = if v[2].abs() >= v[1].abs() && v[2].abs() >= v[0].abs() {
        v[2]
    } else if v[1].abs() >= v[0].abs() {
        v[1]
    } else {
        v[0]
    };
    if dom < 0.0 { [-v[0], -v[1], -v[2]] } else { v }
}
