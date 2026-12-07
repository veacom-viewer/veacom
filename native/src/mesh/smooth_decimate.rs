//! Shrinkage-free bounded Taubin smoothing and topology-preserving Garland-Heckbert Quadric Error Metric (QEM)
//! decimation. Strictly enforces the Edelsbrunner link condition and normal-flip guards on every edge collapse so
//! watertight 2-manifold bone meshes stay 100% watertight (0 open edges, 0 non-manifold edges, 0 NaNs).

use crate::mesh::{MeshError, TriMesh};
use crate::parallel;
use std::cmp::Ordering;
use std::collections::BinaryHeap;

mod contact;
mod triangle_contact;

/// Bounds the motion at each vertex by one fifth of the smallest incident face altitude.
/// A moving face cannot turn over in its original plane under this bound: its shortest
/// altitude exceeds four times the largest displacement of its vertices.
fn displacement_limits(positions: &[[f32; 3]], indices: &[[u32; 3]], max_disp_mm: f32) -> Vec<f32> {
    let mut limits = vec![max_disp_mm * max_disp_mm; positions.len()];
    for &[ia, ib, ic] in indices {
        let (a, b, c) = (ia as usize, ib as usize, ic as usize);
        let [pa, pb, pc] = [positions[a], positions[b], positions[c]];
        let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
        let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
        let bc = [pc[0] - pb[0], pc[1] - pb[1], pc[2] - pb[2]];
        let norm2 = |v: [f32; 3]| v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
        let cross = [
            ab[1] * ac[2] - ab[2] * ac[1],
            ab[2] * ac[0] - ab[0] * ac[2],
            ab[0] * ac[1] - ab[1] * ac[0],
        ];
        let longest_sq = norm2(ab).max(norm2(ac)).max(norm2(bc));
        let limit = if longest_sq > 0.0 {
            0.04 * norm2(cross) / longest_sq
        } else {
            0.0
        };
        for v in [a, b, c] {
            limits[v] = limits[v].min(limit);
        }
    }
    limits
}

/// Check the final f32 face against the area tolerance used by audit_topology and
/// ensure that its projection onto the original face still has positive area.
fn valid_smoothed_face(original: &[[f32; 3]], positions: &[[f32; 3]], face: [u32; 3]) -> bool {
    let [a, b, c] = face.map(|v| original[v as usize].map(f64::from));
    let (prior, _) = tri_cross(a, b, c);
    let [a, b, c] = face.map(|v| positions[v as usize].map(f64::from));
    let (normal, area_sq) = tri_cross(a, b, c);
    let length_sq = |a: [f64; 3], b: [f64; 3]| {
        (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)
    };
    let ab = length_sq(a, b);
    let ac = length_sq(a, c);
    let bc = length_sq(b, c);
    ab.min(ac).min(bc) > 1.0e-24
        && area_sq > 1.0e-20 * (ab * ac).max(ac * bc).max(bc * ab)
        && prior[0] * normal[0] + prior[1] * normal[1] + prior[2] * normal[2] > 0.0
}

fn limit_displacement(point: &mut [f32; 3], start: [f32; 3], squared_limit: f32) {
    let d = std::array::from_fn::<_, 3, _>(|j| point[j] - start[j]);
    let len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    if len2 > squared_limit {
        let scale = (squared_limit / len2).sqrt();
        for j in 0..3 {
            point[j] = start[j] + scale * d[j];
        }
    }
}

/// Bounded Taubin smoothing in patient coordinates. If disjoint faces come into contact,
/// shorten the proposed displacement before publishing the result.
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
    if mesh.indices.is_empty() || iterations == 0 || max_disp_mm == 0.0 {
        return Ok(());
    }
    let orig = mesh.positions.clone();
    let limit = max_disp_mm * max_disp_mm;
    let mut inv_weight = vec![0.0f32; orig.len()];
    for face in &mesh.indices {
        for &v in face {
            inv_weight[v as usize] += 2.0;
        }
    }
    for w in &mut inv_weight {
        if *w != 0.0 {
            *w = w.recip();
        }
    }
    let mut sum = vec![[0.0f32; 3]; orig.len()];
    for _ in 0..iterations {
        for factor in [lambda, mu] {
            sum.fill([0.0; 3]);
            for &[a, b, c] in &mesh.indices {
                let (a, b, c) = (a as usize, b as usize, c as usize);
                let [pa, pb, pc] = [mesh.positions[a], mesh.positions[b], mesh.positions[c]];
                for j in 0..3 {
                    sum[a][j] += pb[j] + pc[j];
                    sum[b][j] += pa[j] + pc[j];
                    sum[c][j] += pa[j] + pb[j];
                }
            }
            for (i, p) in mesh.positions.iter_mut().enumerate() {
                if inv_weight[i] == 0.0 {
                    continue;
                }
                let next: [f32; 3] =
                    std::array::from_fn(|j| p[j] + factor * (sum[i][j] * inv_weight[i] - p[j]));
                let d: [f32; 3] = std::array::from_fn(|j| next[j] - orig[i][j]);
                let len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
                *p = if len2 > limit {
                    let scale = max_disp_mm / len2.sqrt();
                    std::array::from_fn(|j| orig[i][j] + d[j] * scale)
                } else {
                    next
                };
            }
        }
    }
    // First correct only vertices of faces that would turn over or lose area.
    // Test the rounded result again: moving such a vertex also moves its neighbors.
    let invalid: Vec<_> = mesh
        .indices
        .iter()
        .copied()
        .filter(|&face| !valid_smoothed_face(&orig, &mesh.positions, face))
        .collect();
    let mut limits = None;
    if !invalid.is_empty() {
        let local = displacement_limits(&orig, &mesh.indices, max_disp_mm);
        for face in &invalid {
            for &v in face {
                let i = v as usize;
                limit_displacement(&mut mesh.positions[i], orig[i], local[i]);
            }
        }
        limits = Some(local);
    }
    let valid_faces = |positions: &[[f32; 3]]| {
        mesh.indices
            .iter()
            .all(|&face| valid_smoothed_face(&orig, positions, face))
    };
    if (invalid.is_empty() || valid_faces(&mesh.positions)) && !contact::has_contact(mesh) {
        return Ok(());
    }
    // Individual faces can retain their winding while two distinct sheets cross.
    // Shorten the whole proposal and recheck both invariants before accepting it.
    let limits = limits.unwrap_or_else(|| displacement_limits(&orig, &mesh.indices, max_disp_mm));
    for (i, p) in mesh.positions.iter_mut().enumerate() {
        limit_displacement(p, orig[i], limits[i]);
    }
    for _ in 0..4 {
        if valid_faces(&mesh.positions) && !contact::has_contact(mesh) {
            return Ok(());
        }
        for (p, start) in mesh.positions.iter_mut().zip(&orig) {
            for j in 0..3 {
                p[j] = start[j] + 0.5 * (p[j] - start[j]);
            }
        }
    }
    mesh.positions = orig;
    Err(MeshError::Failed(
        "Unable to smooth the mesh without a surface intersection".into(),
    ))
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
    generation: u32,
}

impl CollapseCandidate {
    fn is_current(self, generations: &[u32]) -> bool {
        generations[self.u as usize].max(generations[self.v as usize]) <= self.generation
    }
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

struct CollapseQueue {
    pending: Vec<Vec<CollapseCandidate>>,
    active: BinaryHeap<CollapseCandidate>,
    next_bucket: usize,
    bucket_shift: u32,
}

impl CollapseQueue {
    fn new(candidates: Vec<CollapseCandidate>) -> Self {
        let bucket_shift = if candidates.len() < 4096 { 31 } else { 20 };
        let mut queue = Self {
            pending: vec![Vec::new(); 1 << (31 - bucket_shift)],
            active: BinaryHeap::new(),
            next_bucket: 0,
            bucket_shift,
        };
        for candidate in candidates {
            queue.push(candidate);
        }
        queue
    }

    fn push(&mut self, candidate: CollapseCandidate) {
        // Quadric costs are nonnegative. The exponent and top mantissa bits preserve
        // cost order, with either sign of zero in the first bucket.
        let bucket = ((candidate.cost.to_bits() & 0x7fff_ffff) >> self.bucket_shift) as usize;
        if bucket < self.next_bucket {
            self.active.push(candidate);
        } else {
            self.pending[bucket].push(candidate);
        }
    }

    fn pop(&mut self, generations: &[u32]) -> Option<CollapseCandidate> {
        loop {
            if let Some(candidate) = self.active.pop() {
                return Some(candidate);
            }
            let bucket = self.pending.get_mut(self.next_bucket)?;
            self.next_bucket += 1;
            // Most expensive edges have already changed by the time their bucket opens.
            bucket.retain(|c| c.is_current(generations));
            self.active = BinaryHeap::from(std::mem::take(bucket));
        }
    }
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
    let mut generation = 0u32;
    // A candidate stays valid until either endpoint changes. Dead endpoints carry u32::MAX.
    let mut vertex_generations = vec![0u32; n_verts];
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

    // Seed each oriented manifold edge once using its canonical direction.
    let threads = parallel::available(4).min(4);
    let init_cands: Vec<CollapseCandidate> = if threads > 1 && orig_tris >= 16_384 {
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
                                generation: 0,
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
                        generation: 0,
                    });
                }
            }
        }
        cands
    };

    let mut queue = CollapseQueue::new(init_cands);
    let max_cost = max_error_mm.map_or(f64::INFINITY, |e| e * e);
    let mut live_tris = orig_tris;
    let mut neighbors = Vec::<u32>::with_capacity(16);
    let mut neighbor_side = vec![0u8; n_verts];

    'collapse: while live_tris > target_triangles {
        let Some(cand) = queue.pop(&vertex_generations) else {
            break;
        };
        if (cand.cost as f64) > max_cost {
            break;
        }
        let u = cand.u as usize;
        let v = cand.v as usize;
        if !cand.is_current(&vertex_generations) {
            continue;
        }

        // Gather the union once for both the link check and the updated incident edges.
        for w in neighbors.drain(..) {
            neighbor_side[w as usize] = 0;
        }
        let mut shared_faces = [0u32; 2];
        let mut opposite = [0u32; 2];
        let mut shared = 0;
        for &fi in v_faces[u].as_slice() {
            let face = faces[fi as usize];
            if face.contains(&cand.v) {
                if shared == 2 {
                    continue 'collapse;
                }
                let Some(w) = face.into_iter().find(|&w| w != cand.u && w != cand.v) else {
                    continue 'collapse;
                };
                shared_faces[shared] = fi;
                opposite[shared] = w;
                shared += 1;
            }
            for w in face {
                if w != cand.u && w != cand.v && neighbor_side[w as usize] == 0 {
                    neighbor_side[w as usize] = 1;
                    neighbors.push(w);
                }
            }
        }
        // An interior edge needs two distinct opposite vertices, each with enough
        // incident faces to survive losing one triangle.
        if shared != 2
            || opposite[0] == opposite[1]
            || opposite.iter().any(|&w| v_faces[w as usize].len() <= 3)
        {
            continue;
        }
        for &fi in v_faces[v].as_slice() {
            for w in faces[fi as usize] {
                if w == cand.u || w == cand.v {
                    continue;
                }
                match neighbor_side[w as usize] {
                    0 => {
                        neighbor_side[w as usize] = 2;
                        neighbors.push(w);
                    }
                    // The two opposite vertices must be the only common neighbors.
                    1 if w != opposite[0] && w != opposite[1] => continue 'collapse,
                    _ => {}
                }
            }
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
        generation += 1;
        vertex_generations[u] = generation;
        vertex_generations[v] = u32::MAX;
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
        v_faces[opposite[0] as usize].retain_alive(&face_alive);
        v_faces[opposite[1] as usize].retain_alive(&face_alive);

        // Re-enqueue updated incident edges around u.
        for &w in &neighbors {
            let (a, b) = if cand.u < w { (cand.u, w) } else { (w, cand.u) };
            let q = quadrics[a as usize].add(&quadrics[b as usize]);
            let (_, cost) = q.optimal_point(pos[a as usize], pos[b as usize]);
            queue.push(CollapseCandidate {
                cost: cost as f32,
                u: a,
                v: b,
                generation,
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
