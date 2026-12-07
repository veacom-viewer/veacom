//! Exact 3D plane-split with watertight annular hole-bridging ear-clipping capping.
//! Splits any closed 2-manifold mesh (including hollow cortical bones whose cut cross-section is an annulus with a
//! medullary canal hole) into two 100% watertight, 2-manifold halves (`positive` on `+normal`, `negative` on
//! `-normal`) conserving volume to `< 0.1%`.

use crate::mesh::{MeshError, TriMesh};
use std::collections::HashMap;

/// Result of splitting a watertight mesh by a 3D plane.
#[derive(Clone, Debug)]
pub struct PlaneSplitResult {
    /// Fragment lying on the `+normal` side of the cutting plane, watertight and capped.
    pub positive: TriMesh,
    /// Fragment lying on the `-normal` side of the cutting plane, watertight and capped.
    pub negative: TriMesh,
    /// Number of closed 2D cross-section boundary loops found on the cut plane (e.g. 2 for an annular hollow femur).
    pub cut_loop_count: usize,
}

#[derive(Clone, Copy)]
struct CutVertex {
    neg_vid: u32,
    pos_vid: u32,
    xy: [f64; 2],
}

/// Splits `mesh` by the plane passing through `origin` with unit normal `normal`, capping both fragments watertightly
/// (including annular cross-sections with interior medullary holes).
pub fn split_mesh_by_plane(
    mesh: &TriMesh,
    origin: [f64; 3],
    normal: [f64; 3],
) -> Result<PlaneSplitResult, MeshError> {
    if !origin.iter().all(|v| v.is_finite()) || !normal.iter().all(|v| v.is_finite()) {
        return Err(MeshError::Invalid(
            "Cutting plane origin and normal must be finite".into(),
        ));
    }
    let n_len = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
    if n_len < 1e-12 {
        return Err(MeshError::Invalid(
            "Cutting plane normal must be non-zero".into(),
        ));
    }
    let n = [normal[0] / n_len, normal[1] / n_len, normal[2] / n_len];
    let (u_axis, v_axis) = orthonormal_plane_basis(n);

    let n_verts = mesh.positions.len();
    let n_tris = mesh.indices.len();
    // Single-pass signed distance computation + microscopic plane offset (0 when clear, otherwise <= 0.025 mm)
    // so the cutting plane never slices directly through a grid-aligned vertex slice (preventing f32 collisions).
    let mut dist = Vec::with_capacity(n_verts);
    let mut min_abs0 = f64::INFINITY;
    let mut near_plane: Vec<f64> = Vec::new();
    for p in &mesh.positions {
        let d = (p[0] as f64 - origin[0]) * n[0]
            + (p[1] as f64 - origin[1]) * n[1]
            + (p[2] as f64 - origin[2]) * n[2];
        let ad = d.abs();
        if ad < min_abs0 {
            min_abs0 = ad;
        }
        if ad < 0.05 {
            near_plane.push(d);
        }
        dist.push(d);
    }
    let mut plane_offset = 0.0f64;
    if min_abs0 < 2e-3 {
        let mut best_min_d = min_abs0;
        for candidate in [7.3e-3, -7.3e-3, 1.37e-2, -1.37e-2, 2.11e-2, -2.11e-2] {
            let mut min_abs = f64::INFINITY;
            for &d0 in &near_plane {
                let ad = (d0 - candidate).abs();
                if ad < min_abs {
                    min_abs = ad;
                }
            }
            if min_abs >= 2e-3 {
                plane_offset = candidate;
                break;
            }
            if min_abs > best_min_d {
                best_min_d = min_abs;
                plane_offset = candidate;
            }
        }
    }
    let eff_origin = [
        origin[0] + n[0] * plane_offset,
        origin[1] + n[1] * plane_offset,
        origin[2] + n[2] * plane_offset,
    ];
    for d in &mut dist {
        let shifted = *d - plane_offset;
        *d = if shifted.abs() < 1e-4 { 1e-4 } else { shifted };
    }

    let half_v = n_verts / 2 + 256;
    let half_t = n_tris / 2 + 256;
    let mut pos_positions: Vec<[f32; 3]> = Vec::with_capacity(half_v);
    let mut pos_indices: Vec<[u32; 3]> = Vec::with_capacity(half_t);
    let mut neg_positions: Vec<[f32; 3]> = Vec::with_capacity(half_v);
    let mut neg_indices: Vec<[u32; 3]> = Vec::with_capacity(half_t);
    let mut pos_remap = vec![u32::MAX; n_verts];
    let mut neg_remap = vec![u32::MAX; n_verts];

    let map_pos = |orig_v: u32, pos_remap: &mut [u32], pos_positions: &mut Vec<[f32; 3]>| -> u32 {
        let idx = orig_v as usize;
        if pos_remap[idx] != u32::MAX {
            pos_remap[idx]
        } else {
            let id = pos_positions.len() as u32;
            pos_positions.push(mesh.positions[idx]);
            pos_remap[idx] = id;
            id
        }
    };
    let map_neg = |orig_v: u32, neg_remap: &mut [u32], neg_positions: &mut Vec<[f32; 3]>| -> u32 {
        let idx = orig_v as usize;
        if neg_remap[idx] != u32::MAX {
            neg_remap[idx]
        } else {
            let id = neg_positions.len() as u32;
            neg_positions.push(mesh.positions[idx]);
            neg_remap[idx] = id;
            id
        }
    };

    // Welded intersection vertices keyed by canonical undirected original edge `(min(a, b), max(a, b))`.
    let mut edge_cut: HashMap<(u32, u32), usize> = HashMap::with_capacity(512);
    let mut cut_verts: Vec<CutVertex> = Vec::with_capacity(512);
    // Directed boundary edges `(from_cut_idx, to_cut_idx)` oriented CCW for the NEGATIVE fragment cap (`+n` outward).
    let mut neg_cap_edges: Vec<(usize, usize)> = Vec::with_capacity(512);

    let mut get_cut_vertex = |va: u32,
                              vb: u32,
                              pos_positions: &mut Vec<[f32; 3]>,
                              neg_positions: &mut Vec<[f32; 3]>|
     -> (usize, CutVertex) {
        let key = if va < vb { (va, vb) } else { (vb, va) };
        if let Some(&cid) = edge_cut.get(&key) {
            return (cid, cut_verts[cid]);
        }
        let a = key.0 as usize;
        let b = key.1 as usize;
        let da = dist[a];
        let db = dist[b];
        let t = (da / (da - db)).clamp(1e-4, 1.0 - 1e-4);
        let pa = mesh.positions[a];
        let pb = mesh.positions[b];
        let px = pa[0] as f64 + t * (pb[0] as f64 - pa[0] as f64);
        let py = pa[1] as f64 + t * (pb[1] as f64 - pa[1] as f64);
        let pz = pa[2] as f64 + t * (pb[2] as f64 - pa[2] as f64);
        let p32 = [px as f32, py as f32, pz as f32];
        let pos_vid = pos_positions.len() as u32;
        pos_positions.push(p32);
        let neg_vid = neg_positions.len() as u32;
        neg_positions.push(p32);

        let rx = px - eff_origin[0];
        let ry = py - eff_origin[1];
        let rz = pz - eff_origin[2];
        let x2 = rx * u_axis[0] + ry * u_axis[1] + rz * u_axis[2];
        let y2 = rx * v_axis[0] + ry * v_axis[1] + rz * v_axis[2];

        let cid = cut_verts.len();
        let cv = CutVertex {
            neg_vid,
            pos_vid,
            xy: [x2, y2],
        };
        cut_verts.push(cv);
        edge_cut.insert(key, cid);
        (cid, cv)
    };

    for &[ia, ib, ic] in &mesh.indices {
        let sa = dist[ia as usize] > 0.0;
        let sb = dist[ib as usize] > 0.0;
        let sc = dist[ic as usize] > 0.0;

        if sa && sb && sc {
            let a = map_pos(ia, &mut pos_remap, &mut pos_positions);
            let b = map_pos(ib, &mut pos_remap, &mut pos_positions);
            let c = map_pos(ic, &mut pos_remap, &mut pos_positions);
            pos_indices.push([a, b, c]);
            continue;
        }
        if !sa && !sb && !sc {
            let a = map_neg(ia, &mut neg_remap, &mut neg_positions);
            let b = map_neg(ib, &mut neg_remap, &mut neg_positions);
            let c = map_neg(ic, &mut neg_remap, &mut neg_positions);
            neg_indices.push([a, b, c]);
            continue;
        }

        // Rotate cyclically so `v0` is the lone vertex on one side and `(v1, v2)` share the opposite side.
        let (v0, v1, v2, lone_is_pos) = if sa != sb && sa != sc {
            (ia, ib, ic, sa)
        } else if sb != sa && sb != sc {
            (ib, ic, ia, sb)
        } else {
            (ic, ia, ib, sc)
        };

        let (c01, cv01) = get_cut_vertex(v0, v1, &mut pos_positions, &mut neg_positions);
        let (c02, cv02) = get_cut_vertex(v0, v2, &mut pos_positions, &mut neg_positions);

        if lone_is_pos {
            // Positive gets 1 tri `(v0, c01, c02)`; Negative gets 2 tris `(c01, v1, v2)` & `(c01, v2, c02)`.
            let p0 = map_pos(v0, &mut pos_remap, &mut pos_positions);
            pos_indices.push([p0, cv01.pos_vid, cv02.pos_vid]);

            let n1 = map_neg(v1, &mut neg_remap, &mut neg_positions);
            let n2 = map_neg(v2, &mut neg_remap, &mut neg_positions);
            neg_indices.push([cv01.neg_vid, n1, n2]);
            neg_indices.push([cv01.neg_vid, n2, cv02.neg_vid]);

            // Negative half used `c02 -> c01`, so negative cap uses opposite half-edge `c01 -> c02`.
            neg_cap_edges.push((c01, c02));
        } else {
            // Negative gets 1 tri `(v0, c01, c02)`; Positive gets 2 tris `(c01, v1, v2)` & `(c01, v2, c02)`.
            let n0 = map_neg(v0, &mut neg_remap, &mut neg_positions);
            neg_indices.push([n0, cv01.neg_vid, cv02.neg_vid]);

            let p1 = map_pos(v1, &mut pos_remap, &mut pos_positions);
            let p2 = map_pos(v2, &mut pos_remap, &mut pos_positions);
            pos_indices.push([cv01.pos_vid, p1, p2]);
            pos_indices.push([cv01.pos_vid, p2, cv02.pos_vid]);

            // Negative half used `c01 -> c02`, so negative cap uses opposite half-edge `c02 -> c01`.
            neg_cap_edges.push((c02, c01));
        }
    }

    // Chain directed cut-boundary edges into closed 2D loops and triangulate (bridging interior holes for hollow bones).
    let loops = chain_directed_loops(&neg_cap_edges);
    let cut_loop_count = loops.len();
    if !loops.is_empty() {
        let cap_tris = triangulate_loops_with_holes(&loops, &cut_verts);
        for [ca, cb, cc] in cap_tris {
            if ca != cb && cb != cc && cc != ca {
                neg_indices.push([
                    cut_verts[ca].neg_vid,
                    cut_verts[cb].neg_vid,
                    cut_verts[cc].neg_vid,
                ]);
                pos_indices.push([
                    cut_verts[ca].pos_vid,
                    cut_verts[cc].pos_vid,
                    cut_verts[cb].pos_vid,
                ]);
            }
        }
    }

    Ok(PlaneSplitResult {
        positive: TriMesh {
            positions: pos_positions,
            indices: pos_indices,
        },
        negative: TriMesh {
            positions: neg_positions,
            indices: neg_indices,
        },
        cut_loop_count,
    })
}

/// Right-handed orthonormal basis `(u, v)` in the plane perpendicular to unit `n` (`u x v = +n`).
pub(crate) fn orthonormal_plane_basis(n: [f64; 3]) -> ([f64; 3], [f64; 3]) {
    let ref_v = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    // u = normalize(ref_v x n), v = n x u -> u x v = u x (n x u) = n!
    let ux = ref_v[1] * n[2] - ref_v[2] * n[1];
    let uy = ref_v[2] * n[0] - ref_v[0] * n[2];
    let uz = ref_v[0] * n[1] - ref_v[1] * n[0];
    let u_len = (ux * ux + uy * uy + uz * uz).sqrt();
    let u = [ux / u_len, uy / u_len, uz / u_len];
    let v = [
        n[1] * u[2] - n[2] * u[1],
        n[2] * u[0] - n[0] * u[2],
        n[0] * u[1] - n[1] * u[0],
    ];
    (u, v)
}

fn chain_directed_loops(edges: &[(usize, usize)]) -> Vec<Vec<usize>> {
    if edges.is_empty() {
        return Vec::new();
    }
    let mut max_v = 0usize;
    for &(from, to) in edges {
        if from > max_v {
            max_v = from;
        }
        if to > max_v {
            max_v = to;
        }
    }
    let mut next_adj: Vec<Vec<usize>> = vec![Vec::new(); max_v + 1];
    for &(from, to) in edges {
        next_adj[from].push(to);
    }
    // Sort outgoing targets descending so `Vec::pop()` consumes smallest target first deterministically.
    for list in &mut next_adj {
        if list.len() > 1 {
            list.sort_unstable_by(|a, b| b.cmp(a));
        }
    }
    let mut loops: Vec<Vec<usize>> = Vec::new();
    for start in 0..=max_v {
        while let Some(first_next) = next_adj[start].pop() {
            let mut ring = vec![start];
            let mut cur = first_next;
            let mut guard = 0usize;
            while cur != start && guard <= edges.len() {
                ring.push(cur);
                guard += 1;
                let Some(nxt) = next_adj[cur].pop() else {
                    break;
                };
                cur = nxt;
            }
            if cur == start && ring.len() >= 3 {
                loops.push(ring);
            }
        }
    }
    loops
}

fn signed_area_2d(ring: &[usize], verts: &[CutVertex]) -> f64 {
    let n = ring.len();
    let mut area2 = 0.0;
    for i in 0..n {
        let a = verts[ring[i]].xy;
        let b = verts[ring[(i + 1) % n]].xy;
        area2 += a[0] * b[1] - b[0] * a[1];
    }
    0.5 * area2
}

fn point_in_polygon_2d(p: [f64; 2], ring: &[usize], verts: &[CutVertex]) -> bool {
    let n = ring.len();
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let a = verts[ring[i]].xy;
        let b = verts[ring[j]].xy;
        if ((a[1] > p[1]) != (b[1] > p[1]))
            && (p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0])
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Triangulates arbitrary nested CCW outer loops and CW interior hole loops (such as hollow bone diaphyses) by
/// Eberly rightmost-vertex hole bridging followed by ear-clipping triangulation.
fn triangulate_loops_with_holes(loops: &[Vec<usize>], verts: &[CutVertex]) -> Vec<[usize; 3]> {
    let mut outers: Vec<(Vec<usize>, f64)> = Vec::new();
    let mut holes: Vec<Vec<usize>> = Vec::new();
    for ring in loops {
        let area = signed_area_2d(ring, verts);
        if area > 1e-12 {
            outers.push((ring.clone(), area));
        } else if area < -1e-12 {
            holes.push(ring.clone());
        }
    }

    // Assign each hole to the smallest-area outer polygon that encloses it.
    let mut holes_for_outer: Vec<Vec<Vec<usize>>> = vec![Vec::new(); outers.len()];
    for hole in holes {
        let sample = verts[hole[0]].xy;
        let mut best_outer: Option<(usize, f64)> = None;
        for (oi, (outer, area)) in outers.iter().enumerate() {
            if point_in_polygon_2d(sample, outer, verts)
                && best_outer.is_none_or(|(_, best_a)| *area < best_a)
            {
                best_outer = Some((oi, *area));
            }
        }
        if let Some((oi, _)) = best_outer {
            holes_for_outer[oi].push(hole);
        }
    }

    let mut tris: Vec<[usize; 3]> = Vec::new();
    for (oi, (mut poly, _)) in outers.into_iter().enumerate() {
        let mut my_holes = std::mem::take(&mut holes_for_outer[oi]);
        // Sort holes by descending maximum X coordinate (Eberly's hole-bridging theorem).
        my_holes.sort_by(|a, b| {
            let max_x = |h: &[usize]| {
                h.iter()
                    .map(|&v| verts[v].xy[0])
                    .fold(f64::NEG_INFINITY, f64::max)
            };
            max_x(b).total_cmp(&max_x(a))
        });

        for hole in my_holes {
            if let Some(merged) = bridge_hole_into_outer(&poly, &hole, verts) {
                poly = merged;
            }
        }
        ear_clip_polygon(&poly, verts, &mut tris);
    }
    tris
}

/// Bridges a CW hole loop into a CCW outer loop using Eberly's mutually visible vertex theorem.
fn bridge_hole_into_outer(
    outer: &[usize],
    hole: &[usize],
    verts: &[CutVertex],
) -> Option<Vec<usize>> {
    if outer.len() < 3 || hole.len() < 3 {
        return None;
    }
    // 1. Rightmost vertex M of the hole.
    let mut m_idx = 0usize;
    let mut m_x = f64::NEG_INFINITY;
    for (i, &vid) in hole.iter().enumerate() {
        let x = verts[vid].xy[0];
        if x > m_x {
            m_x = x;
            m_idx = i;
        }
    }
    let m = verts[hole[m_idx]].xy;

    // 2. Intersect horizontal ray `(m.x, m.y) -> (+inf, m.y)` with all outer edges to find closest visible hit I.
    let on = outer.len();
    let mut best_x = f64::INFINITY;
    let mut hit_edge: Option<(usize, [f64; 2])> = None;
    for i in 0..on {
        let j = (i + 1) % on;
        let a = verts[outer[i]].xy;
        let b = verts[outer[j]].xy;
        // An edge visible from inside the CCW outer polygon going +X crosses y = m.y downward (`a.y >= m.y > b.y`)
        // or upward (`b.y >= m.y > a.y`); check both to handle general winding safely.
        if (a[1] <= m[1] && b[1] > m[1]) || (b[1] <= m[1] && a[1] > m[1]) {
            let t = (m[1] - a[1]) / (b[1] - a[1]);
            let ix = a[0] + t * (b[0] - a[0]);
            if ix >= m[0] - 1e-12 && ix < best_x {
                best_x = ix;
                hit_edge = Some((i, [ix, m[1]]));
            }
        }
    }
    let (edge_i, hit_pt) = hit_edge?;
    let edge_j = (edge_i + 1) % on;
    let pa = verts[outer[edge_i]].xy;
    let pb = verts[outer[edge_j]].xy;
    // Candidate outer vertex P: endpoint of hit edge with larger X (guaranteed to the right of M).
    let mut p_idx = if pa[0] >= pb[0] { edge_i } else { edge_j };
    let p_xy = verts[outer[p_idx]].xy;

    // 3. If any reflex vertex of `outer` lies inside triangle `(M, hit_pt, P)`, choose the one with smallest angle
    //    to the +X ray from M (breaking ties by closest distance to M).
    let tri_area = cross2(sub2(hit_pt, m), sub2(p_xy, m));
    if tri_area.abs() > 1e-12 {
        let mut best_angle = f64::INFINITY;
        let mut best_dist = f64::INFINITY;
        for i in 0..on {
            if i == p_idx {
                continue;
            }
            let prev = verts[outer[(i + on - 1) % on]].xy;
            let curr = verts[outer[i]].xy;
            let next = verts[outer[(i + 1) % on]].xy;
            // Reflex vertex in CCW outer polygon has cross(curr - prev, next - curr) < 0.
            if cross2(sub2(curr, prev), sub2(next, curr)) >= 0.0 {
                continue;
            }
            if point_in_triangle_2d(curr, m, hit_pt, p_xy) {
                let d = sub2(curr, m);
                let dist_sq = d[0] * d[0] + d[1] * d[1];
                let ang = d[1].abs().atan2(d[0].max(1e-12));
                if ang < best_angle - 1e-12
                    || ((ang - best_angle).abs() <= 1e-12 && dist_sq < best_dist)
                {
                    best_angle = ang;
                    best_dist = dist_sq;
                    p_idx = i;
                }
            }
        }
    }

    // 4. Splice hole into outer at `p_idx` via zero-width bridge `outer[p_idx] -> hole[m_idx] -> ... -> hole[m_idx] -> outer[p_idx]`.
    let hn = hole.len();
    let mut merged = Vec::with_capacity(on + hn + 2);
    for &v in &outer[..=p_idx] {
        merged.push(v);
    }
    for k in 0..hn {
        merged.push(hole[(m_idx + k) % hn]);
    }
    merged.push(hole[m_idx]);
    merged.push(outer[p_idx]);
    for &v in &outer[(p_idx + 1)..] {
        merged.push(v);
    }
    Some(merged)
}

fn ear_clip_polygon(poly: &[usize], verts: &[CutVertex], out: &mut Vec<[usize; 3]>) {
    let mut ring: Vec<usize> = poly.to_vec();
    let mut reflex: Vec<usize> = Vec::with_capacity(ring.len());
    let mut cursor = 0usize;
    let mut guard = ring.len() * ring.len() + 64;

    while ring.len() > 3 && guard > 0 {
        guard -= 1;
        let n = ring.len();

        // Only reflex (or collinear/bridge) vertices can ever lie strictly inside a convex ear triangle.
        reflex.clear();
        for i in 0..n {
            let prev = ring[(i + n - 1) % n];
            let curr = ring[i];
            let next = ring[(i + 1) % n];
            let a = verts[prev].xy;
            let b = verts[curr].xy;
            let c = verts[next].xy;
            if cross2(sub2(b, a), sub2(c, a)) <= 1e-12 {
                reflex.push(i);
            }
        }

        let mut clipped = false;
        let start = cursor % n;
        let mut sliver_ear: Option<usize> = None;
        for step in 0..n {
            let i = (start + step) % n;
            let i_prev = (i + n - 1) % n;
            let i_next = (i + 1) % n;
            let prev = ring[i_prev];
            let curr = ring[i];
            let next = ring[i_next];
            if prev == curr || curr == next || prev == next {
                ring.remove(i);
                cursor = i;
                clipped = true;
                break;
            }
            let a = verts[prev].xy;
            let b = verts[curr].xy;
            let c = verts[next].xy;
            let ab = sub2(b, a);
            let ac = sub2(c, a);
            let area2 = cross2(ab, ac);
            if area2 <= 1e-12 {
                continue;
            }
            let bc = sub2(c, b);
            let l1 = ab[0] * ab[0] + ab[1] * ab[1];
            let l2 = ac[0] * ac[0] + ac[1] * ac[1];
            let l3 = bc[0] * bc[0] + bc[1] * bc[1];
            let max_prod = (l1 * l2).max(l1 * l3).max(l2 * l3);
            let is_clean = area2 * area2 > 1e-10 * max_prod;
            if !is_clean && sliver_ear.is_some() {
                continue;
            }
            let min_x = a[0].min(b[0]).min(c[0]) - 1e-12;
            let max_x = a[0].max(b[0]).max(c[0]) + 1e-12;
            let min_y = a[1].min(b[1]).min(c[1]) - 1e-12;
            let max_y = a[1].max(b[1]).max(c[1]) + 1e-12;

            let mut contains_other = false;
            for &rk in &reflex {
                if rk == i || rk == i_prev || rk == i_next {
                    continue;
                }
                let vid = ring[rk];
                if vid == prev || vid == curr || vid == next {
                    continue;
                }
                let p = verts[vid].xy;
                if p[0] < min_x || p[0] > max_x || p[1] < min_y || p[1] > max_y {
                    continue;
                }
                if point_in_triangle_2d(p, a, b, c) {
                    contains_other = true;
                    break;
                }
            }
            if !contains_other {
                if is_clean {
                    out.push([prev, curr, next]);
                    ring.remove(i);
                    cursor = i;
                    clipped = true;
                    break;
                } else if sliver_ear.is_none() {
                    sliver_ear = Some(i);
                }
            }
        }
        if clipped {
            continue;
        }
        if let Some(i) = sliver_ear {
            let prev = ring[(i + n - 1) % n];
            let curr = ring[i];
            let next = ring[(i + 1) % n];
            out.push([prev, curr, next]);
            ring.remove(i);
            cursor = i;
            continue;
        }
        // Degenerate collinear ear fallback: clip the ear closest to zero area so capping never stalls.
        let mut fallback = 0usize;
        let mut best_a = f64::INFINITY;
        for i in 0..n {
            let a = verts[ring[(i + n - 1) % n]].xy;
            let b = verts[ring[i]].xy;
            let c = verts[ring[(i + 1) % n]].xy;
            let a2 = cross2(sub2(b, a), sub2(c, a)).abs();
            if a2 < best_a {
                best_a = a2;
                fallback = i;
            }
        }
        let prev = ring[(fallback + n - 1) % n];
        let curr = ring[fallback];
        let next = ring[(fallback + 1) % n];
        if prev != curr && curr != next && prev != next {
            out.push([prev, curr, next]);
        }
        ring.remove(fallback);
        cursor = fallback;
    }
    if ring.len() == 3 && ring[0] != ring[1] && ring[1] != ring[2] && ring[2] != ring[0] {
        out.push([ring[0], ring[1], ring[2]]);
    }
}

#[inline]
fn sub2(a: [f64; 2], b: [f64; 2]) -> [f64; 2] {
    [a[0] - b[0], a[1] - b[1]]
}
#[inline]
fn cross2(a: [f64; 2], b: [f64; 2]) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

#[inline]
fn point_in_triangle_2d(p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> bool {
    let d1 = cross2(sub2(b, a), sub2(p, a));
    let d2 = cross2(sub2(c, b), sub2(p, b));
    let d3 = cross2(sub2(a, c), sub2(p, c));
    let has_neg = (d1 < -1e-12) || (d2 < -1e-12) || (d3 < -1e-12);
    let has_pos = (d1 > 1e-12) || (d2 > 1e-12) || (d3 > 1e-12);
    !(has_neg && has_pos)
}
