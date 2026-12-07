//! Shrinkage-free bounded Taubin smoothing and topology-preserving Garland-Heckbert Quadric Error Metric (QEM)
//! decimation. Strictly enforces the Edelsbrunner link condition and normal-flip guards on every edge collapse so
//! watertight 2-manifold bone meshes stay 100% watertight (0 open edges, 0 non-manifold edges, 0 NaNs).

use crate::mesh::{MeshError, TriMesh};
use crate::parallel;
use std::cmp::Ordering;
use std::collections::BinaryHeap;

/// Bounded anti-folding Taubin lambda|mu smoothing (`lambda = 0.5`, `mu = -0.53`): removes staircase voxel aliasing
/// without volume shrinkage while clamping every vertex within `max_disp_mm` of its original position and rejecting
/// any vertex move that would invert, fold (`cos < 0.35`), or degenerate an incident face at `f32` output precision.
pub fn taubin_smooth(
    mesh: &mut TriMesh,
    iterations: usize,
    lambda: f32,
    mu: f32,
    max_disp_mm: f32,
) -> Result<(), MeshError> {
    if !lambda.is_finite() || !mu.is_finite() || !max_disp_mm.is_finite() || max_disp_mm < 0.0 {
        return Err(MeshError::Invalid("Invalid smoothing parameters".into()));
    }
    let n = mesh.positions.len();
    if n == 0 || iterations == 0 || mesh.indices.is_empty() {
        return Ok(());
    }
    let orig = mesh.positions.clone();
    let mut sum = vec![[0.0f32; 3]; n];
    let mut weight = vec![0u32; n];
    let mut cand = vec![[0.0f32; 3]; n];
    let mut frozen = vec![false; n];
    let mut active_tris: Vec<usize> = Vec::new();
    let max_disp_sq = max_disp_mm * max_disp_mm;

    let step = |positions: &mut [[f32; 3]],
                indices: &[[u32; 3]],
                orig: &[[f32; 3]],
                sum: &mut [[f32; 3]],
                weight: &mut [u32],
                cand: &mut [[f32; 3]],
                frozen: &mut [bool],
                active_tris: &mut Vec<usize>,
                factor: f32| {
        sum.fill([0.0; 3]);
        weight.fill(0);
        for &[ia, ib, ic] in indices {
            let (a, b, c) = (ia as usize, ib as usize, ic as usize);
            let pa = positions[a];
            let pb = positions[b];
            let pc = positions[c];
            sum[a][0] += pb[0] + pc[0];
            sum[a][1] += pb[1] + pc[1];
            sum[a][2] += pb[2] + pc[2];
            weight[a] += 2;

            sum[b][0] += pa[0] + pc[0];
            sum[b][1] += pa[1] + pc[1];
            sum[b][2] += pa[2] + pc[2];
            weight[b] += 2;

            sum[c][0] += pa[0] + pb[0];
            sum[c][1] += pa[1] + pb[1];
            sum[c][2] += pa[2] + pb[2];
            weight[c] += 2;
        }
        for i in 0..positions.len() {
            let w = weight[i];
            let p = positions[i];
            if w == 0 {
                cand[i] = p;
                continue;
            }
            let inv = 1.0 / (w as f32);
            let nx = p[0] + factor * (sum[i][0] * inv - p[0]);
            let ny = p[1] + factor * (sum[i][1] * inv - p[1]);
            let nz = p[2] + factor * (sum[i][2] * inv - p[2]);
            let dx = nx - orig[i][0];
            let dy = ny - orig[i][1];
            let dz = nz - orig[i][2];
            let d2 = dx * dx + dy * dy + dz * dz;
            if d2 > max_disp_sq && d2 > 0.0 {
                let s = max_disp_mm / d2.sqrt();
                cand[i] = [
                    orig[i][0] + dx * s,
                    orig[i][1] + dy * s,
                    orig[i][2] + dz * s,
                ];
            } else {
                cand[i] = [nx, ny, nz];
            }
        }

        // Fast anti-folding fixpoint rollback: scan all triangles once, then re-verify only triangles touching
        // reverted vertices until no face flips (`cos < 0.35`) or collapses at `f32` precision.
        frozen.fill(false);
        let check_tri = |a: usize, b: usize, c: usize, cand: &[[f32; 3]]| -> bool {
            let pa = positions[a];
            let pb = positions[b];
            let pc = positions[c];
            let na = cand[a];
            let nb = cand[b];
            let nc = cand[c];
            let oe1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
            let oe2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
            let old_cr = [
                oe1[1] * oe2[2] - oe1[2] * oe2[1],
                oe1[2] * oe2[0] - oe1[0] * oe2[2],
                oe1[0] * oe2[1] - oe1[1] * oe2[0],
            ];
            let old_len2 = old_cr[0] * old_cr[0] + old_cr[1] * old_cr[1] + old_cr[2] * old_cr[2];

            let ne1 = [nb[0] - na[0], nb[1] - na[1], nb[2] - na[2]];
            let ne2 = [nc[0] - na[0], nc[1] - na[1], nc[2] - na[2]];
            let ne3 = [nc[0] - nb[0], nc[1] - nb[1], nc[2] - nb[2]];
            let new_cr = [
                ne1[1] * ne2[2] - ne1[2] * ne2[1],
                ne1[2] * ne2[0] - ne1[0] * ne2[2],
                ne1[0] * ne2[1] - ne1[1] * ne2[0],
            ];
            let new_len2 = new_cr[0] * new_cr[0] + new_cr[1] * new_cr[1] + new_cr[2] * new_cr[2];
            let l1 = ne1[0] * ne1[0] + ne1[1] * ne1[1] + ne1[2] * ne1[2];
            let l2 = ne2[0] * ne2[0] + ne2[1] * ne2[1] + ne2[2] * ne2[2];
            let l3 = ne3[0] * ne3[0] + ne3[1] * ne3[1] + ne3[2] * ne3[2];
            let max_edge_prod_sq = (l1 * l2).max(l1 * l3).max(l2 * l3);
            if l1 <= 1e-22 || l2 <= 1e-22 || l3 <= 1e-22 || new_len2 <= 1e-16 * max_edge_prod_sq {
                return true;
            }
            if old_len2 > 1e-24 {
                let d = old_cr[0] * new_cr[0] + old_cr[1] * new_cr[1] + old_cr[2] * new_cr[2];
                // Reject flips or sharp single-step turns (`cos < 0.35`, ~69 deg) that cause local self-folding.
                if d <= 0.0 || d * d < 0.1225 * old_len2 * new_len2 {
                    return true;
                }
            }
            false
        };

        let mut any_reverted = false;
        for &[ia, ib, ic] in indices {
            let (a, b, c) = (ia as usize, ib as usize, ic as usize);
            if check_tri(a, b, c, cand) {
                for v in [a, b, c] {
                    if !frozen[v] {
                        frozen[v] = true;
                        cand[v] = positions[v];
                        any_reverted = true;
                    }
                }
            }
        }
        // Only if pass 0 reverted any vertex, gather incident triangles of frozen vertices and run fixpoint passes.
        if any_reverted {
            for _ in 0..3 {
                active_tris.clear();
                for (ti, &[ia, ib, ic]) in indices.iter().enumerate() {
                    let (a, b, c) = (ia as usize, ib as usize, ic as usize);
                    if (frozen[a] || frozen[b] || frozen[c])
                        && !(frozen[a] && frozen[b] && frozen[c])
                    {
                        active_tris.push(ti);
                    }
                }
                let mut more = false;
                for &ti in active_tris.iter() {
                    let [ia, ib, ic] = indices[ti];
                    let (a, b, c) = (ia as usize, ib as usize, ic as usize);
                    if check_tri(a, b, c, cand) {
                        for v in [a, b, c] {
                            if !frozen[v] {
                                frozen[v] = true;
                                cand[v] = positions[v];
                                more = true;
                            }
                        }
                    }
                }
                if !more {
                    break;
                }
            }
        }
        positions.copy_from_slice(cand);
    };

    for _ in 0..iterations {
        step(
            &mut mesh.positions,
            &mesh.indices,
            &orig,
            &mut sum,
            &mut weight,
            &mut cand,
            &mut frozen,
            &mut active_tris,
            lambda,
        );
        step(
            &mut mesh.positions,
            &mesh.indices,
            &orig,
            &mut sum,
            &mut weight,
            &mut cand,
            &mut frozen,
            &mut active_tris,
            mu,
        );
    }
    Ok(())
}

/// Symmetric 4x4 fundamental quadric error matrix stored as 10 upper-triangular `f64` coefficients:
/// `[q00, q01, q02, q03, q11, q12, q13, q22, q23, q33]`.
#[derive(Clone, Copy, Default)]
struct Quadric([f64; 10]);

impl Quadric {
    #[inline]
    fn from_plane(a: f64, b: f64, c: f64, d: f64) -> Self {
        Self([
            a * a,
            a * b,
            a * c,
            a * d,
            b * b,
            b * c,
            b * d,
            c * c,
            c * d,
            d * d,
        ])
    }

    #[inline]
    fn add_assign(&mut self, other: &Self) {
        for i in 0..10 {
            self.0[i] += other.0[i];
        }
    }

    #[inline]
    fn add(&self, other: &Self) -> Self {
        let mut out = [0.0; 10];
        for (i, slot) in out.iter_mut().enumerate() {
            *slot = self.0[i] + other.0[i];
        }
        Self(out)
    }

    #[inline]
    fn evaluate(&self, p: [f64; 3]) -> f64 {
        let q = &self.0;
        let (x, y, z) = (p[0], p[1], p[2]);
        let val = q[0] * x * x
            + 2.0 * q[1] * x * y
            + 2.0 * q[2] * x * z
            + 2.0 * q[3] * x
            + q[4] * y * y
            + 2.0 * q[5] * y * z
            + 2.0 * q[6] * y
            + q[7] * z * z
            + 2.0 * q[8] * z
            + q[9];
        val.max(0.0)
    }

    /// Optimal collapse position minimizing `p^T Q p`, falling back to the best of `(pu, pv, mid)` when singular or
    /// outside a safe edge neighborhood.
    fn optimal_point(&self, pu: [f64; 3], pv: [f64; 3]) -> ([f64; 3], f64) {
        let q = &self.0;
        let a00 = q[0];
        let a01 = q[1];
        let a02 = q[2];
        let a11 = q[4];
        let a12 = q[5];
        let a22 = q[7];
        // Symmetric 3x3 cofactor matrix of the upper-left Hessian block.
        let c00 = a11 * a22 - a12 * a12;
        let c01 = a01 * a22 - a12 * a02;
        let c02 = a01 * a12 - a11 * a02;
        let det = a00 * c00 - a01 * c01 + a02 * c02;
        let mid = [
            0.5 * (pu[0] + pv[0]),
            0.5 * (pu[1] + pv[1]),
            0.5 * (pu[2] + pv[2]),
        ];
        if det.abs() > 1e-10 {
            let c11 = a00 * a22 - a02 * a02;
            let c12 = a00 * a12 - a01 * a02;
            let c22 = a00 * a11 - a01 * a01;
            let b0 = -q[3];
            let b1 = -q[6];
            let b2 = -q[8];
            let inv = 1.0 / det;
            let x = (c00 * b0 - c01 * b1 + c02 * b2) * inv;
            let y = (-c01 * b0 + c11 * b1 - c12 * b2) * inv;
            let z = (c02 * b0 - c12 * b1 + c22 * b2) * inv;
            if x.is_finite() && y.is_finite() && z.is_finite() {
                let dx_e = pv[0] - pu[0];
                let dy_e = pv[1] - pu[1];
                let dz_e = pv[2] - pu[2];
                let edge_len_sq = dx_e * dx_e + dy_e * dy_e + dz_e * dz_e;
                let dx_m = x - mid[0];
                let dy_m = y - mid[1];
                let dz_m = z - mid[2];
                let dist_mid_sq = dx_m * dx_m + dy_m * dy_m + dz_m * dz_m;
                if dist_mid_sq <= edge_len_sq * 2.25 {
                    // Since A p + [q3, q6, q8] = 0, p^T Q p reduces exactly to q3*x + q6*y + q8*z + q9.
                    let val = (q[3] * x + q[6] * y + q[8] * z + q[9]).max(0.0);
                    return ([x, y, z], val);
                }
            }
        }
        let mut best_p = mid;
        let mut best_c = self.evaluate(mid);
        for cand in [pu, pv] {
            let c = self.evaluate(cand);
            if c < best_c {
                best_c = c;
                best_p = cand;
            }
        }
        (best_p, best_c)
    }
}

#[derive(Clone, Copy)]
struct CollapseCandidate {
    cost: f32,
    u: u32,
    v: u32,
    ver_u: u32,
    ver_v: u32,
}

impl PartialEq for CollapseCandidate {
    fn eq(&self, other: &Self) -> bool {
        self.cost.to_bits() == other.cost.to_bits() && self.u == other.u && self.v == other.v
    }
}
impl Eq for CollapseCandidate {}
impl PartialOrd for CollapseCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for CollapseCandidate {
    fn cmp(&self, other: &Self) -> Ordering {
        // Min-heap order by cost, deterministic tie-break on (u, v).
        other
            .cost
            .total_cmp(&self.cost)
            .then_with(|| other.u.cmp(&self.u))
            .then_with(|| other.v.cmp(&self.v))
    }
}

#[inline]
fn tri_cross(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> ([f64; 3], f64) {
    let ux = b[0] - a[0];
    let uy = b[1] - a[1];
    let uz = b[2] - a[2];
    let vx = c[0] - a[0];
    let vy = c[1] - a[1];
    let vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    ([nx, ny, nz], nx * nx + ny * ny + nz * nz)
}

#[inline]
fn tri_normal_area(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> ([f64; 3], f64) {
    let (cr, len_sq) = tri_cross(a, b, c);
    if len_sq > 1e-36 {
        let len = len_sq.sqrt();
        ([cr[0] / len, cr[1] / len, cr[2] / len], len)
    } else {
        ([0.0, 0.0, 0.0], 0.0)
    }
}

/// Inline small-vector enum for per-vertex incident face lists: avoids ~100k individual heap allocations on manifold
/// meshes whose typical vertex valence is 6, fitting both variants into 36 bytes for L2 cache locality.
const INLINE_FACE_CAP: usize = 8;

#[derive(Clone)]
enum FaceAdj {
    Inline {
        len: u8,
        buf: [u32; INLINE_FACE_CAP],
    },
    Spill(Vec<u32>),
}

impl Default for FaceAdj {
    fn default() -> Self {
        Self::Inline {
            len: 0,
            buf: [0; INLINE_FACE_CAP],
        }
    }
}

impl FaceAdj {
    #[inline]
    fn as_slice(&self) -> &[u32] {
        match self {
            Self::Inline { len, buf } => &buf[..*len as usize],
            Self::Spill(v) => v.as_slice(),
        }
    }

    #[inline]
    fn len(&self) -> usize {
        match self {
            Self::Inline { len, .. } => *len as usize,
            Self::Spill(v) => v.len(),
        }
    }

    #[inline]
    fn push(&mut self, face: u32) {
        match self {
            Self::Inline { len, buf } => {
                let l = *len as usize;
                if l < INLINE_FACE_CAP {
                    buf[l] = face;
                    *len += 1;
                    return;
                }
                let mut v = Vec::with_capacity(INLINE_FACE_CAP + 4);
                v.extend_from_slice(buf);
                v.push(face);
                *self = Self::Spill(v);
            }
            Self::Spill(v) => v.push(face),
        }
    }

    #[inline]
    fn retain_alive(&mut self, face_alive: &[bool]) {
        match self {
            Self::Inline { len, buf } => {
                let mut w = 0usize;
                for r in 0..(*len as usize) {
                    let fi = buf[r];
                    if face_alive[fi as usize] {
                        buf[w] = fi;
                        w += 1;
                    }
                }
                *len = w as u8;
            }
            Self::Spill(v) => v.retain(|&fi| face_alive[fi as usize]),
        }
    }
}

#[inline]
fn cmp_cand_asc(a: &CollapseCandidate, b: &CollapseCandidate) -> Ordering {
    a.cost
        .total_cmp(&b.cost)
        .then_with(|| a.u.cmp(&b.u))
        .then_with(|| a.v.cmp(&b.v))
}

/// Topology-preserving Garland-Heckbert QEM decimation down to `target_triangles` (stopping earlier if the cheapest
/// valid collapse exceeds `max_error_mm` quadric RMS error). Preserves watertightness and 2-manifoldness strictly.
pub fn decimate_qem(
    mesh: &TriMesh,
    target_triangles: usize,
    max_error_mm: Option<f64>,
) -> Result<TriMesh, MeshError> {
    if let Some(err) = max_error_mm
        && (!err.is_finite() || err < 0.0)
    {
        return Err(MeshError::Invalid(
            "max_error_mm must be finite and >= 0".into(),
        ));
    }
    let orig_tris = mesh.indices.len();
    if orig_tris <= target_triangles || orig_tris < 8 {
        return Ok(mesh.clone());
    }

    let n_verts = mesh.positions.len();
    let mut pos: Vec<[f64; 3]> = mesh
        .positions
        .iter()
        .map(|p| [p[0] as f64, p[1] as f64, p[2] as f64])
        .collect();
    let mut faces: Vec<[u32; 3]> = mesh.indices.clone();
    let mut face_alive = vec![true; orig_tris];
    let mut vert_alive = vec![true; n_verts];
    let mut vert_ver = vec![0u32; n_verts];
    let mut quadrics = vec![Quadric::default(); n_verts];

    // Vertex-to-incident-face adjacency (inline-buffered, ~0 per-vertex heap allocs) and initial quadrics.
    let mut v_faces: Vec<FaceAdj> = vec![FaceAdj::default(); n_verts];
    for (fi, &[ia, ib, ic]) in faces.iter().enumerate() {
        let (a, b, c) = (ia as usize, ib as usize, ic as usize);
        v_faces[a].push(fi as u32);
        v_faces[b].push(fi as u32);
        v_faces[c].push(fi as u32);
        let (n, area2) = tri_normal_area(pos[a], pos[b], pos[c]);
        if area2 > 1e-18 {
            let d = -(n[0] * pos[a][0] + n[1] * pos[a][1] + n[2] * pos[a][2]);
            let q = Quadric::from_plane(n[0], n[1], n[2], d);
            quadrics[a].add_assign(&q);
            quadrics[b].add_assign(&q);
            quadrics[c].add_assign(&q);
        }
    }

    // Seed initial canonical edges (u < v) in parallel on native, then keep only the hot cheapest prefix in an
    // L2-resident BinaryHeap while deferring expensive edges (exact global minimum order is strictly preserved).
    let threads = parallel::available(4).min(4);
    let mut init_cands: Vec<CollapseCandidate> = if threads > 1 && orig_tris >= 16_384 {
        let chunk_size = orig_tris.div_ceil(threads);
        let mut buckets: Vec<Vec<CollapseCandidate>> = (0..threads)
            .map(|_| Vec::with_capacity(chunk_size * 3 / 2 + 16))
            .collect();
        let jobs: Vec<(&[[u32; 3]], &mut Vec<CollapseCandidate>)> =
            faces.chunks(chunk_size).zip(buckets.iter_mut()).collect();
        let pos_ref: &[[f64; 3]] = &pos;
        let quad_ref: &[Quadric] = &quadrics;
        parallel::for_each(
            "mesh-qem-seed",
            threads,
            jobs.into_iter(),
            |(fchunk, out)| {
                for &[ia, ib, ic] in fchunk {
                    for (a, b) in [(ia, ib), (ib, ic), (ic, ia)] {
                        if a < b {
                            let q = quad_ref[a as usize].add(&quad_ref[b as usize]);
                            let (_, cost) =
                                q.optimal_point(pos_ref[a as usize], pos_ref[b as usize]);
                            out.push(CollapseCandidate {
                                cost: cost as f32,
                                u: a,
                                v: b,
                                ver_u: 0,
                                ver_v: 0,
                            });
                        }
                    }
                }
            },
        );
        let total: usize = buckets.iter().map(Vec::len).sum();
        let mut merged = Vec::with_capacity(total);
        for mut b in buckets {
            merged.append(&mut b);
        }
        merged
    } else {
        let mut cands = Vec::with_capacity(orig_tris * 3 / 2);
        for &[ia, ib, ic] in &faces {
            for (a, b) in [(ia, ib), (ib, ic), (ic, ia)] {
                if a < b {
                    let q = quadrics[a as usize].add(&quadrics[b as usize]);
                    let (_, cost) = q.optimal_point(pos[a as usize], pos[b as usize]);
                    cands.push(CollapseCandidate {
                        cost: cost as f32,
                        u: a,
                        v: b,
                        ver_u: 0,
                        ver_v: 0,
                    });
                }
            }
        }
        cands
    };

    let needed_collapses = (orig_tris - target_triangles) / 2;
    let hot_n = needed_collapses.saturating_mul(2).saturating_add(4096);
    let (mut heap, mut deferred, mut cutoff_pivot): (
        BinaryHeap<CollapseCandidate>,
        Vec<CollapseCandidate>,
        Option<CollapseCandidate>,
    ) = if init_cands.len() > hot_n.saturating_add(8192) {
        init_cands.select_nth_unstable_by(hot_n, cmp_cand_asc);
        let pivot = init_cands[hot_n];
        let rest = init_cands.split_off(hot_n);
        (BinaryHeap::from(init_cands), rest, Some(pivot))
    } else {
        (BinaryHeap::from(init_cands), Vec::new(), None)
    };

    let max_cost = max_error_mm.map_or(f64::INFINITY, |e| e * e);
    let mut live_tris = orig_tris;
    let mut nbr_u: Vec<u32> = Vec::with_capacity(16);
    let mut nbr_v: Vec<u32> = Vec::with_capacity(16);
    let mut shared_faces: Vec<u32> = Vec::with_capacity(4);
    let mut shared_nbrs: Vec<u32> = Vec::with_capacity(4);

    while live_tris > target_triangles {
        if let Some(pivot) = cutoff_pivot
            && heap
                .peek()
                .is_none_or(|top| cmp_cand_asc(top, &pivot) != Ordering::Less)
        {
            // Refill the L2-hot heap from `deferred`, dropping already-stale entries first.
            deferred.retain(|c| {
                let cu = c.u as usize;
                let cv = c.v as usize;
                vert_alive[cu]
                    && vert_alive[cv]
                    && vert_ver[cu] == c.ver_u
                    && vert_ver[cv] == c.ver_v
            });
            if deferred.len() <= 24_576 {
                heap.extend(deferred.drain(..));
                cutoff_pivot = None;
            } else {
                let batch = 16_384;
                deferred.select_nth_unstable_by(batch, cmp_cand_asc);
                let next_pivot = deferred[batch];
                let rest = deferred.split_off(batch);
                heap.extend(deferred.drain(..));
                deferred = rest;
                cutoff_pivot = Some(next_pivot);
            }
        }
        let Some(cand) = heap.pop() else {
            break;
        };
        if (cand.cost as f64) > max_cost {
            break;
        }
        let u = cand.u as usize;
        let v = cand.v as usize;
        if !vert_alive[u]
            || !vert_alive[v]
            || vert_ver[u] != cand.ver_u
            || vert_ver[v] != cand.ver_v
        {
            continue;
        }

        // Gather neighbors of u and v, and faces shared by (u, v). Every live vertex's FaceAdj holds only live faces.
        nbr_u.clear();
        shared_faces.clear();
        for &fi in v_faces[u].as_slice() {
            let f = faces[fi as usize];
            if f[0] == cand.v || f[1] == cand.v || f[2] == cand.v {
                shared_faces.push(fi);
            }
            for vert in f {
                if vert != cand.u && !nbr_u.contains(&vert) {
                    nbr_u.push(vert);
                }
            }
        }
        // Only collapse strictly interior manifold edges (exactly 2 shared faces).
        if shared_faces.len() != 2 {
            continue;
        }
        nbr_v.clear();
        for &fi in v_faces[v].as_slice() {
            for vert in faces[fi as usize] {
                if vert != cand.v && !nbr_v.contains(&vert) {
                    nbr_v.push(vert);
                }
            }
        }

        // Edelsbrunner link condition: |N(u) ∩ N(v)| must be strictly 2 (the two opposite vertices of the 2 shared
        // triangles). Also require each opposite vertex to have degree >= 4 so collapsing cannot create a double face
        // or degenerate 2-triangle pouch.
        shared_nbrs.clear();
        for &w in &nbr_u {
            if w != cand.v && nbr_v.contains(&w) {
                shared_nbrs.push(w);
            }
        }
        if shared_nbrs.len() != 2
            || v_faces[shared_nbrs[0] as usize].len() <= 3
            || v_faces[shared_nbrs[1] as usize].len() <= 3
        {
            continue;
        }

        let q_sum = quadrics[u].add(&quadrics[v]);
        let (p_opt_f64, _) = q_sum.optimal_point(pos[u], pos[v]);
        // Quantize to exact f32 output coordinates BEFORE validating so f64 -> f32 rounding can never turn an
        // accepted triangle into a collinear/zero-area face in the compacted output mesh.
        let p_opt_f32 = [
            p_opt_f64[0] as f32,
            p_opt_f64[1] as f32,
            p_opt_f64[2] as f32,
        ];
        if !p_opt_f32[0].is_finite() || !p_opt_f32[1].is_finite() || !p_opt_f32[2].is_finite() {
            continue;
        }
        let p_opt = [
            p_opt_f32[0] as f64,
            p_opt_f32[1] as f64,
            p_opt_f32[2] as f64,
        ];

        // Zero-sqrt normal-flip & zero-area guard across all surviving incident faces of u and v.
        let sf0 = shared_faces[0];
        let sf1 = shared_faces[1];
        let mut geometry_ok = true;
        'check: for &owner in &[u, v] {
            for &fi in v_faces[owner].as_slice() {
                if fi == sf0 || fi == sf1 {
                    continue;
                }
                let f = faces[fi as usize];
                let old_a = pos[f[0] as usize];
                let old_b = pos[f[1] as usize];
                let old_c = pos[f[2] as usize];
                let (old_cr, old_len2) = tri_cross(old_a, old_b, old_c);
                let new_a = if f[0] == cand.u || f[0] == cand.v {
                    p_opt
                } else {
                    old_a
                };
                let new_b = if f[1] == cand.u || f[1] == cand.v {
                    p_opt
                } else {
                    old_b
                };
                let new_c = if f[2] == cand.u || f[2] == cand.v {
                    p_opt
                } else {
                    old_c
                };
                let (new_cr, new_len2) = tri_cross(new_a, new_b, new_c);
                let l1 = (new_b[0] - new_a[0]).powi(2)
                    + (new_b[1] - new_a[1]).powi(2)
                    + (new_b[2] - new_a[2]).powi(2);
                let l2 = (new_c[0] - new_a[0]).powi(2)
                    + (new_c[1] - new_a[1]).powi(2)
                    + (new_c[2] - new_a[2]).powi(2);
                let l3 = (new_c[0] - new_b[0]).powi(2)
                    + (new_c[1] - new_b[1]).powi(2)
                    + (new_c[2] - new_b[2]).powi(2);
                let max_edge_prod_sq = (l1 * l2).max(l1 * l3).max(l2 * l3);
                if l1 <= 1e-20
                    || l2 <= 1e-20
                    || l3 <= 1e-20
                    || new_len2 < 1e-20
                    || new_len2 <= 1e-16 * max_edge_prod_sq
                {
                    geometry_ok = false;
                    break 'check;
                }
                if old_len2 > 1e-24 {
                    let d = old_cr[0] * new_cr[0] + old_cr[1] * new_cr[1] + old_cr[2] * new_cr[2];
                    // dot(old_n, new_n) < 0.2 iff d <= 0 or d^2 < 0.04 * old_len2 * new_len2.
                    if d <= 0.0 || d * d < 0.04 * old_len2 * new_len2 {
                        geometry_ok = false;
                        break 'check;
                    }
                }
            }
        }
        if !geometry_ok {
            continue;
        }

        // Execute collapse `(u, v) -> u`.
        pos[u] = p_opt;
        quadrics[u] = q_sum;
        vert_alive[v] = false;
        vert_ver[u] = vert_ver[u].wrapping_add(1);
        face_alive[sf0 as usize] = false;
        face_alive[sf1 as usize] = false;
        live_tris -= 2;

        // Compact u's live faces and migrate v's surviving faces to u.
        v_faces[u].retain_alive(&face_alive);
        let moved = std::mem::take(&mut v_faces[v]);
        for &fi in moved.as_slice() {
            if !face_alive[fi as usize] {
                continue;
            }
            let f = &mut faces[fi as usize];
            for slot in f.iter_mut() {
                if *slot == cand.v {
                    *slot = cand.u;
                }
            }
            v_faces[u].push(fi);
        }

        // Prune dead faces on the two opposite vertices so every live vertex's FaceAdj stays 100% live.
        v_faces[shared_nbrs[0] as usize].retain_alive(&face_alive);
        v_faces[shared_nbrs[1] as usize].retain_alive(&face_alive);

        // Re-enqueue updated incident edges around u.
        nbr_u.clear();
        for &fi in v_faces[u].as_slice() {
            for vert in faces[fi as usize] {
                if vert != cand.u && vert_alive[vert as usize] && !nbr_u.contains(&vert) {
                    nbr_u.push(vert);
                }
            }
        }
        let ver_u = vert_ver[u];
        for &w in &nbr_u {
            let (a, b) = if cand.u < w { (cand.u, w) } else { (w, cand.u) };
            let q = quadrics[a as usize].add(&quadrics[b as usize]);
            let (_, cost) = q.optimal_point(pos[a as usize], pos[b as usize]);
            heap.push(CollapseCandidate {
                cost: cost as f32,
                u: a,
                v: b,
                ver_u: if a == cand.u {
                    ver_u
                } else {
                    vert_ver[a as usize]
                },
                ver_v: if b == cand.u {
                    ver_u
                } else {
                    vert_ver[b as usize]
                },
            });
        }
    }

    // Compact surviving vertices and triangles into a contiguous TriMesh.
    let mut remap = vec![u32::MAX; n_verts];
    let mut out_positions: Vec<[f32; 3]> = Vec::with_capacity(n_verts);
    let mut out_indices: Vec<[u32; 3]> = Vec::with_capacity(live_tris);
    for (fi, &alive) in face_alive.iter().enumerate() {
        if !alive {
            continue;
        }
        let f = faces[fi];
        let mut tri = [0u32; 3];
        for (k, &orig_v) in f.iter().enumerate() {
            let idx = orig_v as usize;
            let mapped = if remap[idx] != u32::MAX {
                remap[idx]
            } else {
                let id = out_positions.len() as u32;
                let p = pos[idx];
                out_positions.push([p[0] as f32, p[1] as f32, p[2] as f32]);
                remap[idx] = id;
                id
            };
            tri[k] = mapped;
        }
        if tri[0] != tri[1] && tri[1] != tri[2] && tri[2] != tri[0] {
            out_indices.push(tri);
        }
    }

    Ok(TriMesh {
        positions: out_positions,
        indices: out_indices,
    })
}
