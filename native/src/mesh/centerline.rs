//! Medullary endosteal canal centerline and 3D inscribed radius `r(s)` extractor.
//! Slices the watertight endosteal canal shell along its principal longitudinal axis, finds each slice's largest
//! closed cross-section centroid, and refines the center inside the slice plane by exact 3D BVH signed-distance
//! ascent so `r(s)` equals the true 3D perpendicular inscribed canal radius (even along oblique 20° bends!).

use crate::mesh::bvh::MeshBvh;
use crate::mesh::split::orthonormal_plane_basis;
use crate::mesh::{MeshError, TriMesh};
use serde::Serialize;
use std::collections::HashMap;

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
    /// Cross-sectional canal area in the slice plane in mm².
    pub area_mm2: f64,
}

/// Complete medullary canal centerline & caliber profile.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanalCenterline {
    pub axis: [f64; 3],
    pub stations: Vec<CanalStation>,
    pub min_radius_mm: f64,
    pub mean_radius_mm: f64,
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
    if !step_mm.is_finite() || step_mm <= 0.1 || !trim_mm.is_finite() || trim_mm < 0.0 {
        return Err(MeshError::Invalid(
            "Invalid centerline step_mm or trim_mm".into(),
        ));
    }

    let axis = match axis_hint {
        Some(a) => {
            let len = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
            if !len.is_finite() || len < 1e-9 {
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

    let count = (((end - start) / step_mm).floor() as usize).clamp(1, 2000) + 1;
    let mut stations: Vec<CanalStation> = Vec::with_capacity(count);
    let mut segs: Vec<SliceSeg> = Vec::with_capacity(128);

    for k in 0..count {
        let s = (start + k as f64 * step_mm).min(end);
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
                // Orient segment consistently so signed cross-section area accumulates positively.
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
                // Outward normal of CCW segment (a -> b) is (dy, -dx).
                if dy * nx2 - dx * ny2 >= 0.0 {
                    segs.push((edge_keys[0], edge_keys[1], hits[0], hits[1]));
                } else {
                    segs.push((edge_keys[1], edge_keys[0], hits[1], hits[0]));
                }
            }
        }
        if segs.len() < 3 {
            continue;
        }

        // Chain directed segments by exact undirected mesh-edge key into closed 2D loops and pick the largest loop
        // so secondary trabecular pores or detached islands never bias the medullary canal centroid.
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
            if area >= 1.0 && best_loop.as_ref().is_none_or(|b| area > b.0) {
                best_loop = Some((area, cx / (3.0 * area2), cy / (3.0 * area2), ring_segs));
            }
        }
        let Some((area, mut u_c, mut v_c, best_ring)) = best_loop else {
            continue;
        };

        let to_world = |u: f64, v: f64| -> [f64; 3] {
            [
                axis[0] * s + u_axis[0] * u + v_axis[0] * v,
                axis[1] * s + u_axis[1] * u + v_axis[1] * v,
                axis[2] * s + u_axis[2] * u + v_axis[2] * v,
            ]
        };

        // Refine center inside the slice plane by ascending the exact 3D BVH inscribed distance `-signed_distance`.
        let mut pt = to_world(u_c, v_c);
        let Some(mut best_hit) = bvh.signed_distance(endosteum, pt) else {
            continue;
        };
        if best_hit.signed_distance >= 0.0 {
            // Fallback to average segment midpoint of the chosen loop if non-convex centroid fell outside.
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
            pt = to_world(u_c, v_c);
            let Some(h) = bvh.signed_distance(endosteum, pt) else {
                continue;
            };
            best_hit = h;
        }
        let mut best_r = (-best_hit.signed_distance).max(0.0);
        let mut step_len = 0.4f64;
        for _ in 0..12 {
            // Move away from closest endosteal wall point, projected into the slice plane (u_axis, v_axis).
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
            let cand_pt = to_world(cand_u, cand_v);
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

        if best_r > 0.1 {
            stations.push(CanalStation {
                s_mm: s,
                point: pt,
                inscribed_radius_mm: best_r,
                area_mm2: area,
            });
        }
    }

    if stations.is_empty() {
        return Err(MeshError::Failed(
            "No valid medullary canal cross-sections found".into(),
        ));
    }

    let mut min_radius = f64::INFINITY;
    let mut sum_radius = 0.0;
    let mut arc_length = 0.0;
    for (i, st) in stations.iter().enumerate() {
        if st.inscribed_radius_mm < min_radius {
            min_radius = st.inscribed_radius_mm;
        }
        sum_radius += st.inscribed_radius_mm;
        if i > 0 {
            let p = stations[i - 1].point;
            let q = st.point;
            arc_length +=
                ((q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2) + (q[2] - p[2]).powi(2)).sqrt();
        }
    }

    Ok(CanalCenterline {
        axis,
        mean_radius_mm: sum_radius / stations.len() as f64,
        min_radius_mm: min_radius,
        arc_length_mm: arc_length,
        stations,
    })
}

/// Dominant longitudinal eigenvector of vertex covariance (power iteration, oriented toward +Z for determinism).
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

    let mut cov = [[0.0f64; 3]; 3];
    for p in &mesh.positions {
        let d = [
            p[0] as f64 - mean[0],
            p[1] as f64 - mean[1],
            p[2] as f64 - mean[2],
        ];
        for r in 0..3 {
            for c in 0..3 {
                cov[r][c] += d[r] * d[c];
            }
        }
    }

    let mut v = [0.0, 0.0, 1.0];
    for _ in 0..32 {
        let mut w = [0.0; 3];
        for r in 0..3 {
            w[r] = cov[r][0] * v[0] + cov[r][1] * v[1] + cov[r][2] * v[2];
        }
        let len = (w[0] * w[0] + w[1] * w[1] + w[2] * w[2]).sqrt();
        if len < 1e-18 {
            return [0.0, 0.0, 1.0];
        }
        v = [w[0] / len, w[1] / len, w[2] / len];
    }
    if v[2] < 0.0 { [-v[0], -v[1], -v[2]] } else { v }
}
