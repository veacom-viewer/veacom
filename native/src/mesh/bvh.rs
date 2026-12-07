//! Cache-friendly flat-array 8-bin SAH Bounding Volume Hierarchy (BVH) and exact signed distance field (SDF) over
//! closed 2-manifold triangle meshes using Ericson's Voronoi triangle closest-point test and Bærentzen-Aanæs (2005)
//! angle-weighted vertex/edge/face pseudo-normals.

use crate::mesh::TriMesh;
use crate::parallel;

const LEAF_MAX: usize = 4;
const SAH_BINS: usize = 8;

/// Compact 32-byte BVH node: when `count > 0`, leaf holding `count` triangle indices starting at `left_or_first`;
/// when `count == 0`, internal node whose left child is `node_index + 1` and right child is `left_or_first`.
#[derive(Clone, Copy, Debug)]
struct BvhNode {
    min: [f32; 3],
    left_or_first: u32,
    max: [f32; 3],
    count: u32,
}

#[derive(Clone, Copy, Debug)]
enum ClosestFeature {
    Vertex(usize),
    Edge(usize),
    Face,
}

/// Result of an exact 3D signed distance query against a watertight mesh BVH.
#[derive(Clone, Copy, Debug)]
pub struct SdfHit {
    /// Signed distance in patient mm (`< 0` inside the closed shell, `> 0` outside).
    pub signed_distance: f64,
    pub unsigned_distance: f64,
    pub closest_point: [f64; 3],
    pub normal: [f64; 3],
    pub triangle_index: u32,
}

/// Flat-array SAH BVH with leaf-ordered triangle vertices and CSR vertex-to-face adjacency for exact O(log T) SDF
/// queries with on-demand `f64` Bærentzen-Aanæs (2005) angle-weighted vertex/edge/face pseudo-normals.
pub struct MeshBvh {
    nodes: Vec<BvhNode>,
    tri_order: Vec<u32>,
    /// Triangle vertex coordinates packed in `tri_order` leaf order so leaf tests stream sequentially from L1 cache.
    leaf_verts: Vec<[[f32; 3]; 3]>,
    v_offsets: Vec<u32>,
    v_tris: Vec<u32>,
}

#[derive(Clone, Copy)]
struct TriPrim {
    min: [f32; 3],
    max: [f32; 3],
    cent: [f32; 3],
}

impl MeshBvh {
    /// Builds an 8-bin SAH BVH and linear-time CSR vertex-to-face adjacency for `mesh`.
    pub fn build(mesh: &TriMesh) -> Self {
        let n_tris = mesh.indices.len();
        let n_verts = mesh.positions.len();
        if n_tris == 0 {
            return Self {
                nodes: Vec::new(),
                tri_order: Vec::new(),
                leaf_verts: Vec::new(),
                v_offsets: Vec::new(),
                v_tris: Vec::new(),
            };
        }

        // 1. Precompute packed per-triangle bounds/centroids and CSR vertex-to-face adjacency in O(T).
        let mut prims: Vec<TriPrim> = Vec::with_capacity(n_tris);
        let mut v_offsets = vec![0u32; n_verts + 1];

        let mut root_bmin = [f32::INFINITY; 3];
        let mut root_bmax = [f32::NEG_INFINITY; 3];
        let mut root_cmin = [f32::INFINITY; 3];
        let mut root_cmax = [f32::NEG_INFINITY; 3];

        for &[ia, ib, ic] in &mesh.indices {
            let pa = mesh.positions[ia as usize];
            let pb = mesh.positions[ib as usize];
            let pc = mesh.positions[ic as usize];
            let lo = [
                pa[0].min(pb[0]).min(pc[0]),
                pa[1].min(pb[1]).min(pc[1]),
                pa[2].min(pb[2]).min(pc[2]),
            ];
            let hi = [
                pa[0].max(pb[0]).max(pc[0]),
                pa[1].max(pb[1]).max(pc[1]),
                pa[2].max(pb[2]).max(pc[2]),
            ];
            let cent = [
                (pa[0] + pb[0] + pc[0]) * (1.0 / 3.0),
                (pa[1] + pb[1] + pc[1]) * (1.0 / 3.0),
                (pa[2] + pb[2] + pc[2]) * (1.0 / 3.0),
            ];
            for a in 0..3 {
                if lo[a] < root_bmin[a] {
                    root_bmin[a] = lo[a];
                }
                if hi[a] > root_bmax[a] {
                    root_bmax[a] = hi[a];
                }
                if cent[a] < root_cmin[a] {
                    root_cmin[a] = cent[a];
                }
                if cent[a] > root_cmax[a] {
                    root_cmax[a] = cent[a];
                }
            }
            prims.push(TriPrim {
                min: lo,
                max: hi,
                cent,
            });

            v_offsets[ia as usize + 1] += 1;
            v_offsets[ib as usize + 1] += 1;
            v_offsets[ic as usize + 1] += 1;
        }

        for i in 1..=n_verts {
            v_offsets[i] += v_offsets[i - 1];
        }
        let mut write_pos = v_offsets[..n_verts].to_vec();
        let mut v_tris = vec![0u32; n_tris * 3];
        for (ti, &[ia, ib, ic]) in mesh.indices.iter().enumerate() {
            let tri = ti as u32;
            for v in [ia, ib, ic] {
                let p = write_pos[v as usize] as usize;
                write_pos[v as usize] += 1;
                v_tris[p] = tri;
            }
        }
        drop(write_pos);

        // 2. Top-down 8-bin SAH build over `tri_order` (parallelized across top 4 subtrees on multi-core native).
        let mut tri_order: Vec<u32> = (0..n_tris as u32).collect();
        let mut nodes: Vec<BvhNode> = Vec::with_capacity(n_tris * 2);
        let threads = parallel::available(4).min(4);
        if threads >= 2 && n_tris >= 8192 {
            build_parallel_top(
                n_tris,
                root_bmin,
                root_bmax,
                root_cmin,
                root_cmax,
                &mut tri_order,
                &prims,
                &mut nodes,
                threads,
            );
        } else {
            build_recursive(
                0,
                n_tris,
                0,
                root_bmin,
                root_bmax,
                root_cmin,
                root_cmax,
                &mut tri_order,
                &prims,
                &mut nodes,
            );
        }

        nodes.shrink_to_fit();
        let leaf_verts: Vec<[[f32; 3]; 3]> = tri_order
            .iter()
            .map(|&ti| {
                let [ia, ib, ic] = mesh.indices[ti as usize];
                [
                    mesh.positions[ia as usize],
                    mesh.positions[ib as usize],
                    mesh.positions[ic as usize],
                ]
            })
            .collect();

        Self {
            nodes,
            tri_order,
            leaf_verts,
            v_offsets,
            v_tris,
        }
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn allocated_bytes(&self) -> usize {
        self.nodes.capacity() * size_of::<BvhNode>()
            + self.tri_order.capacity() * size_of::<u32>()
            + self.leaf_verts.capacity() * size_of::<[[f32; 3]; 3]>()
            + self.v_offsets.capacity() * size_of::<u32>()
            + self.v_tris.capacity() * size_of::<u32>()
    }

    /// Tests the full closed segment against the surface, including edge and coplanar contact.
    pub(super) fn intersects_segment(&self, a: [f64; 3], b: [f64; 3]) -> bool {
        !self.nodes.is_empty() && self.segment_hits_node(0, a, b)
    }

    fn segment_hits_node(&self, index: usize, a: [f64; 3], b: [f64; 3]) -> bool {
        let node = self.nodes[index];
        let mut interval = [0.0, 1.0];
        for axis in 0..3 {
            let lo = f64::from(node.min[axis]) - CONTACT_EPS_MM;
            let hi = f64::from(node.max[axis]) + CONTACT_EPS_MM;
            if !clip_nonnegative(a[axis] - lo, b[axis] - lo, &mut interval)
                || !clip_nonnegative(hi - a[axis], hi - b[axis], &mut interval)
            {
                return false;
            }
        }
        if node.count == 0 {
            return self.segment_hits_node(index + 1, a, b)
                || self.segment_hits_node(node.left_or_first as usize, a, b);
        }
        let first = node.left_or_first as usize;
        self.leaf_verts[first..first + node.count as usize]
            .iter()
            .any(|tri| segment_hits_triangle(a, b, tri.map(f64_pos)))
    }

    /// Exact `f64` Bærentzen-Aanæs (2005) angle-weighted pseudo-normal evaluated on demand for the winning feature.
    fn feature_pseudo_normal(
        &self,
        mesh: &TriMesh,
        tri_idx: u32,
        feat: ClosestFeature,
    ) -> [f64; 3] {
        let tri_verts = mesh.indices[tri_idx as usize];
        match feat {
            ClosestFeature::Face => tri_unit_normal(mesh, tri_verts),
            ClosestFeature::Edge(e) => {
                let (u, v) = match e {
                    0 => (tri_verts[0], tri_verts[1]),
                    1 => (tri_verts[1], tri_verts[2]),
                    _ => (tri_verts[2], tri_verts[0]),
                };
                let s = self.v_offsets[u as usize] as usize;
                let end = self.v_offsets[u as usize + 1] as usize;
                let mut sum = [0.0f64; 3];
                for &ti in &self.v_tris[s..end] {
                    let tv = mesh.indices[ti as usize];
                    if tv[0] == v || tv[1] == v || tv[2] == v {
                        let n = tri_unit_normal(mesh, tv);
                        sum[0] += n[0];
                        sum[1] += n[1];
                        sum[2] += n[2];
                    }
                }
                normalize(sum)
            }
            ClosestFeature::Vertex(k) => {
                let u = tri_verts[k];
                let s = self.v_offsets[u as usize] as usize;
                let end = self.v_offsets[u as usize + 1] as usize;
                let mut sum = [0.0f64; 3];
                for &ti in &self.v_tris[s..end] {
                    let tv = mesh.indices[ti as usize];
                    let (a, b, c) = if tv[0] == u {
                        (tv[0], tv[1], tv[2])
                    } else if tv[1] == u {
                        (tv[1], tv[2], tv[0])
                    } else {
                        (tv[2], tv[0], tv[1])
                    };
                    let pa = f64_pos(mesh.positions[a as usize]);
                    let pb = f64_pos(mesh.positions[b as usize]);
                    let pc = f64_pos(mesh.positions[c as usize]);
                    let ab = sub(pb, pa);
                    let ac = sub(pc, pa);
                    let lab = dot(ab, ab).sqrt();
                    let lac = dot(ac, ac).sqrt();
                    if lab > 1e-18 && lac > 1e-18 {
                        let n = normalize(cross(ab, ac));
                        let ang = (dot(ab, ac) / (lab * lac)).clamp(-1.0, 1.0).acos();
                        sum[0] += n[0] * ang;
                        sum[1] += n[1] * ang;
                        sum[2] += n[2] * ang;
                    }
                }
                normalize(sum)
            }
        }
    }

    /// Exact closest point and signed distance (`< 0` inside, `> 0` outside) from `point` to the watertight `mesh`.
    pub fn signed_distance(&self, mesh: &TriMesh, point: [f64; 3]) -> Option<SdfHit> {
        if self.nodes.is_empty() || mesh.indices.is_empty() {
            return None;
        }
        let mut best_d2 = f64::INFINITY;
        let mut best_pt = [0.0f64; 3];
        let mut best_tri = 0u32;
        let mut best_feat = ClosestFeature::Face;

        // Iterative best-first traversal (fixed stack -> 0 heap allocations per query).
        let mut stack = [(0u32, 0.0f64); 64];
        let mut sp = 1usize;
        stack[0] = (
            0,
            aabb_dist_sq(&self.nodes[0].min, &self.nodes[0].max, point),
        );

        while sp > 0 {
            sp -= 1;
            let (node_idx, node_d2) = stack[sp];
            if node_d2 >= best_d2 {
                continue;
            }
            let node = self.nodes[node_idx as usize];
            if node.count > 0 {
                let start = node.left_or_first as usize;
                let end = start + node.count as usize;
                for idx in start..end {
                    let [pa, pb, pc] = self.leaf_verts[idx];
                    let (d2, q, feat) = closest_point_triangle(
                        point,
                        [pa[0] as f64, pa[1] as f64, pa[2] as f64],
                        [pb[0] as f64, pb[1] as f64, pb[2] as f64],
                        [pc[0] as f64, pc[1] as f64, pc[2] as f64],
                    );
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best_pt = q;
                        best_tri = self.tri_order[idx];
                        best_feat = feat;
                    }
                }
            } else {
                let left = node_idx + 1;
                let right = node.left_or_first;
                let dl = aabb_dist_sq(
                    &self.nodes[left as usize].min,
                    &self.nodes[left as usize].max,
                    point,
                );
                let dr = aabb_dist_sq(
                    &self.nodes[right as usize].min,
                    &self.nodes[right as usize].max,
                    point,
                );
                // Push farther child first so nearer child pops first and prunes aggressively.
                if dl < dr {
                    if dr < best_d2 && sp < stack.len() {
                        stack[sp] = (right, dr);
                        sp += 1;
                    }
                    if dl < best_d2 && sp < stack.len() {
                        stack[sp] = (left, dl);
                        sp += 1;
                    }
                } else {
                    if dl < best_d2 && sp < stack.len() {
                        stack[sp] = (left, dl);
                        sp += 1;
                    }
                    if dr < best_d2 && sp < stack.len() {
                        stack[sp] = (right, dr);
                        sp += 1;
                    }
                }
            }
        }

        let pseudo_n = self.feature_pseudo_normal(mesh, best_tri, best_feat);
        let diff = sub(point, best_pt);
        let unsigned_distance = best_d2.sqrt();
        let sign = if dot(diff, pseudo_n) >= 0.0 {
            1.0
        } else {
            -1.0
        };
        Some(SdfHit {
            signed_distance: sign * unsigned_distance,
            unsigned_distance,
            closest_point: best_pt,
            normal: pseudo_n,
            triangle_index: best_tri,
        })
    }
}

#[inline]
fn expand_bounds(
    p: &TriPrim,
    bmin: &mut [f32; 3],
    bmax: &mut [f32; 3],
    cmin: &mut [f32; 3],
    cmax: &mut [f32; 3],
) {
    for a in 0..3 {
        if p.min[a] < bmin[a] {
            bmin[a] = p.min[a];
        }
        if p.max[a] > bmax[a] {
            bmax[a] = p.max[a];
        }
        if p.cent[a] < cmin[a] {
            cmin[a] = p.cent[a];
        }
        if p.cent[a] > cmax[a] {
            cmax[a] = p.cent[a];
        }
    }
}

fn compute_range_bounds(
    slice: &[u32],
    prims: &[TriPrim],
) -> ([f32; 3], [f32; 3], [f32; 3], [f32; 3]) {
    let mut bmin = [f32::INFINITY; 3];
    let mut bmax = [f32::NEG_INFINITY; 3];
    let mut cmin = [f32::INFINITY; 3];
    let mut cmax = [f32::NEG_INFINITY; 3];
    for &ti in slice {
        expand_bounds(
            &prims[ti as usize],
            &mut bmin,
            &mut bmax,
            &mut cmin,
            &mut cmax,
        );
    }
    (bmin, bmax, cmin, cmax)
}

#[allow(
    clippy::too_many_arguments,
    reason = "parallel top-level BVH split reuses the exact SAH partitioner and merges child subtrees deterministically"
)]
fn build_parallel_top(
    n_tris: usize,
    bmin: [f32; 3],
    bmax: [f32; 3],
    cmin: [f32; 3],
    cmax: [f32; 3],
    tri_order: &mut [u32],
    prims: &[TriPrim],
    nodes: &mut Vec<BvhNode>,
    threads: usize,
) {
    // Split root once, then split each half once -> 4 independent subtrees built in parallel with bit-identical layout.
    let (mid, lbmin, lbmax, lcmin, lcmax, rbmin, rbmax, rcmin, rcmax) =
        partition_sah(0, n_tris, cmin, cmax, tri_order, prims);
    if mid <= LEAF_MAX || n_tris - mid <= LEAF_MAX {
        nodes.push(BvhNode {
            min: bmin,
            left_or_first: 0,
            max: bmax,
            count: 0,
        });
        build_recursive_local(
            0, mid, 0, 1, lbmin, lbmax, lcmin, lcmax, tri_order, prims, nodes,
        );
        let right_idx = build_recursive_local(
            mid, n_tris, 0, 1, rbmin, rbmax, rcmin, rcmax, tri_order, prims, nodes,
        );
        nodes[0].left_or_first = right_idx;
        return;
    }
    let (l_slice, r_slice) = tri_order.split_at_mut(mid);
    let (l_mid, ll_bmin, ll_bmax, ll_cmin, ll_cmax, lr_bmin, lr_bmax, lr_cmin, lr_cmax) =
        partition_sah(0, l_slice.len(), lcmin, lcmax, l_slice, prims);
    let (r_mid, rl_bmin, rl_bmax, rl_cmin, rl_cmax, rr_bmin, rr_bmax, rr_cmin, rr_cmax) =
        partition_sah(0, r_slice.len(), rcmin, rcmax, r_slice, prims);

    let (ll_slice, lr_slice) = l_slice.split_at_mut(l_mid);
    let (rl_slice, rr_slice) = r_slice.split_at_mut(r_mid);

    let mut sub_nodes: [Vec<BvhNode>; 4] = [
        Vec::with_capacity(ll_slice.len() * 2),
        Vec::with_capacity(lr_slice.len() * 2),
        Vec::with_capacity(rl_slice.len() * 2),
        Vec::with_capacity(rr_slice.len() * 2),
    ];
    let [s0, s1, s2, s3] = &mut sub_nodes;
    let jobs = [
        (0usize, ll_slice, ll_bmin, ll_bmax, ll_cmin, ll_cmax, s0),
        (l_mid, lr_slice, lr_bmin, lr_bmax, lr_cmin, lr_cmax, s1),
        (mid, rl_slice, rl_bmin, rl_bmax, rl_cmin, rl_cmax, s2),
        (
            mid + r_mid,
            rr_slice,
            rr_bmin,
            rr_bmax,
            rr_cmin,
            rr_cmax,
            s3,
        ),
    ];
    parallel::for_each(
        "mesh-bvh",
        threads.min(4),
        jobs.into_iter(),
        |(base_offset, slice, sbmin, sbmax, scmin, scmax, out_nodes)| {
            build_recursive_local(
                0,
                slice.len(),
                base_offset,
                2,
                sbmin,
                sbmax,
                scmin,
                scmax,
                slice,
                prims,
                out_nodes,
            );
        },
    );

    // Emit depth-0 root (index 0), depth-1 left (index 1), LL, LR, depth-1 right, RL, RR in pre-order.
    nodes.push(BvhNode {
        min: bmin,
        left_or_first: 0,
        max: bmax,
        count: 0,
    });
    let left_idx = nodes.len();
    nodes.push(BvhNode {
        min: lbmin,
        left_or_first: 0,
        max: lbmax,
        count: 0,
    });
    append_subtree(nodes, &sub_nodes[0]);
    let lr_idx = nodes.len() as u32;
    append_subtree(nodes, &sub_nodes[1]);
    nodes[left_idx].left_or_first = lr_idx;

    let right_idx = nodes.len();
    nodes[0].left_or_first = right_idx as u32;
    nodes.push(BvhNode {
        min: rbmin,
        left_or_first: 0,
        max: rbmax,
        count: 0,
    });
    append_subtree(nodes, &sub_nodes[2]);
    let rr_idx = nodes.len() as u32;
    append_subtree(nodes, &sub_nodes[3]);
    nodes[right_idx].left_or_first = rr_idx;
}

fn append_subtree(dst: &mut Vec<BvhNode>, src: &[BvhNode]) {
    let base = dst.len() as u32;
    dst.extend(src.iter().map(|&n| {
        if n.count == 0 {
            BvhNode {
                left_or_first: n.left_or_first + base,
                ..n
            }
        } else {
            n
        }
    }));
}

type PartitionResult = (
    usize,
    [f32; 3],
    [f32; 3],
    [f32; 3],
    [f32; 3],
    [f32; 3],
    [f32; 3],
    [f32; 3],
    [f32; 3],
);

fn partition_sah(
    start: usize,
    end: usize,
    cmin: [f32; 3],
    cmax: [f32; 3],
    tri_order: &mut [u32],
    prims: &[TriPrim],
) -> PartitionResult {
    let count = end - start;
    let ext = [cmax[0] - cmin[0], cmax[1] - cmin[1], cmax[2] - cmin[2]];
    let mut best_axis = 0usize;
    let mut best_split = 0.0f32;
    let mut use_split = false;

    if count <= 32 {
        // Fast longest-centroid-axis midpoint split near leaves.
        let mut axis = 0usize;
        if ext[1] > ext[axis] {
            axis = 1;
        }
        if ext[2] > ext[axis] {
            axis = 2;
        }
        if ext[axis] >= 1e-6 {
            best_axis = axis;
            best_split = 0.5 * (cmin[axis] + cmax[axis]);
            use_split = true;
        }
    } else if count <= 512 {
        // Single-axis 8-bin SAH along the longest centroid axis for mid-sized subtrees (3x fewer bin updates).
        let mut axis = 0usize;
        if ext[1] > ext[axis] {
            axis = 1;
        }
        if ext[2] > ext[axis] {
            axis = 2;
        }
        if ext[axis] >= 1e-6 {
            let mut bin_count = [0u32; SAH_BINS];
            let mut bin_min = [[f32::INFINITY; 3]; SAH_BINS];
            let mut bin_max = [[f32::NEG_INFINITY; 3]; SAH_BINS];
            let scale = (SAH_BINS as f32) / ext[axis];
            for &ti in &tri_order[start..end] {
                let p = &prims[ti as usize];
                let b = (((p.cent[axis] - cmin[axis]) * scale) as usize).min(SAH_BINS - 1);
                bin_count[b] += 1;
                let bm = &mut bin_min[b];
                let bx = &mut bin_max[b];
                for a in 0..3 {
                    if p.min[a] < bm[a] {
                        bm[a] = p.min[a];
                    }
                    if p.max[a] > bx[a] {
                        bx[a] = p.max[a];
                    }
                }
            }
            let mut left_area = [0.0f32; SAH_BINS - 1];
            let mut left_cnt = [0u32; SAH_BINS - 1];
            let mut lmin = [f32::INFINITY; 3];
            let mut lmax = [f32::NEG_INFINITY; 3];
            let mut acc = 0u32;
            for b in 0..(SAH_BINS - 1) {
                acc += bin_count[b];
                left_cnt[b] = acc;
                for a in 0..3 {
                    if bin_min[b][a] < lmin[a] {
                        lmin[a] = bin_min[b][a];
                    }
                    if bin_max[b][a] > lmax[a] {
                        lmax[a] = bin_max[b][a];
                    }
                }
                left_area[b] = half_area(&lmin, &lmax);
            }
            let mut rmin = [f32::INFINITY; 3];
            let mut rmax = [f32::NEG_INFINITY; 3];
            let mut racc = 0u32;
            let mut best_cost = f32::INFINITY;
            for b in (1..SAH_BINS).rev() {
                racc += bin_count[b];
                for a in 0..3 {
                    if bin_min[b][a] < rmin[a] {
                        rmin[a] = bin_min[b][a];
                    }
                    if bin_max[b][a] > rmax[a] {
                        rmax[a] = bin_max[b][a];
                    }
                }
                let lc = left_cnt[b - 1];
                if lc > 0 && racc > 0 {
                    let cost =
                        (lc as f32) * left_area[b - 1] + (racc as f32) * half_area(&rmin, &rmax);
                    if cost < best_cost {
                        best_cost = cost;
                        best_axis = axis;
                        best_split = cmin[axis] + (b as f32) * (ext[axis] / SAH_BINS as f32);
                        use_split = true;
                    }
                }
            }
        }
    } else {
        // Single-pass 3-axis 8-bin SAH histogram over `tri_order[start..end]`.
        let mut bin_count = [[0u32; SAH_BINS]; 3];
        let mut bin_min = [[[f32::INFINITY; 3]; SAH_BINS]; 3];
        let mut bin_max = [[[f32::NEG_INFINITY; 3]; SAH_BINS]; 3];
        let scales = [
            if ext[0] >= 1e-6 {
                (SAH_BINS as f32) / ext[0]
            } else {
                0.0
            },
            if ext[1] >= 1e-6 {
                (SAH_BINS as f32) / ext[1]
            } else {
                0.0
            },
            if ext[2] >= 1e-6 {
                (SAH_BINS as f32) / ext[2]
            } else {
                0.0
            },
        ];
        if scales[0] > 0.0 || scales[1] > 0.0 || scales[2] > 0.0 {
            for &ti in &tri_order[start..end] {
                let p = &prims[ti as usize];
                for axis in 0..3 {
                    let s = scales[axis];
                    if s == 0.0 {
                        continue;
                    }
                    let b = (((p.cent[axis] - cmin[axis]) * s) as usize).min(SAH_BINS - 1);
                    bin_count[axis][b] += 1;
                    let bm = &mut bin_min[axis][b];
                    let bx = &mut bin_max[axis][b];
                    for a in 0..3 {
                        if p.min[a] < bm[a] {
                            bm[a] = p.min[a];
                        }
                        if p.max[a] > bx[a] {
                            bx[a] = p.max[a];
                        }
                    }
                }
            }
            let mut best_cost = f32::INFINITY;
            for axis in 0..3 {
                if scales[axis] == 0.0 {
                    continue;
                }
                let mut left_area = [0.0f32; SAH_BINS - 1];
                let mut left_cnt = [0u32; SAH_BINS - 1];
                let mut lmin = [f32::INFINITY; 3];
                let mut lmax = [f32::NEG_INFINITY; 3];
                let mut acc = 0u32;
                for b in 0..(SAH_BINS - 1) {
                    acc += bin_count[axis][b];
                    left_cnt[b] = acc;
                    for a in 0..3 {
                        if bin_min[axis][b][a] < lmin[a] {
                            lmin[a] = bin_min[axis][b][a];
                        }
                        if bin_max[axis][b][a] > lmax[a] {
                            lmax[a] = bin_max[axis][b][a];
                        }
                    }
                    left_area[b] = half_area(&lmin, &lmax);
                }
                let mut rmin = [f32::INFINITY; 3];
                let mut rmax = [f32::NEG_INFINITY; 3];
                let mut racc = 0u32;
                for b in (1..SAH_BINS).rev() {
                    racc += bin_count[axis][b];
                    for a in 0..3 {
                        if bin_min[axis][b][a] < rmin[a] {
                            rmin[a] = bin_min[axis][b][a];
                        }
                        if bin_max[axis][b][a] > rmax[a] {
                            rmax[a] = bin_max[axis][b][a];
                        }
                    }
                    let lc = left_cnt[b - 1];
                    if lc > 0 && racc > 0 {
                        let cost = (lc as f32) * left_area[b - 1]
                            + (racc as f32) * half_area(&rmin, &rmax);
                        if cost < best_cost {
                            best_cost = cost;
                            best_axis = axis;
                            best_split = cmin[axis] + (b as f32) * (ext[axis] / SAH_BINS as f32);
                            use_split = true;
                        }
                    }
                }
            }
        }
    }

    if use_split {
        let mut lbmin = [f32::INFINITY; 3];
        let mut lbmax = [f32::NEG_INFINITY; 3];
        let mut lcmin = [f32::INFINITY; 3];
        let mut lcmax = [f32::NEG_INFINITY; 3];
        let mut rbmin = [f32::INFINITY; 3];
        let mut rbmax = [f32::NEG_INFINITY; 3];
        let mut rcmin = [f32::INFINITY; 3];
        let mut rcmax = [f32::NEG_INFINITY; 3];
        let mut i = start;
        let mut j = end;
        while i < j {
            let p = &prims[tri_order[i] as usize];
            if p.cent[best_axis] < best_split {
                expand_bounds(p, &mut lbmin, &mut lbmax, &mut lcmin, &mut lcmax);
                i += 1;
            } else {
                expand_bounds(p, &mut rbmin, &mut rbmax, &mut rcmin, &mut rcmax);
                j -= 1;
                tri_order.swap(i, j);
            }
        }
        if i == start || i == end {
            let m = (start + end) / 2;
            let (l1, l2, l3, l4) = compute_range_bounds(&tri_order[start..m], prims);
            let (r1, r2, r3, r4) = compute_range_bounds(&tri_order[m..end], prims);
            (m, l1, l2, l3, l4, r1, r2, r3, r4)
        } else {
            (i, lbmin, lbmax, lcmin, lcmax, rbmin, rbmax, rcmin, rcmax)
        }
    } else {
        let m = (start + end) / 2;
        let (l1, l2, l3, l4) = compute_range_bounds(&tri_order[start..m], prims);
        let (r1, r2, r3, r4) = compute_range_bounds(&tri_order[m..end], prims);
        (m, l1, l2, l3, l4, r1, r2, r3, r4)
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "recursive BVH builder passes precomputed child bounds to avoid rescanning"
)]
fn build_recursive(
    start: usize,
    end: usize,
    depth: usize,
    bmin: [f32; 3],
    bmax: [f32; 3],
    cmin: [f32; 3],
    cmax: [f32; 3],
    tri_order: &mut [u32],
    prims: &[TriPrim],
    nodes: &mut Vec<BvhNode>,
) -> u32 {
    build_recursive_local(
        start, end, 0, depth, bmin, bmax, cmin, cmax, tri_order, prims, nodes,
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "recursive BVH builder passes precomputed child bounds and global leaf offset"
)]
fn build_recursive_local(
    start: usize,
    end: usize,
    base_offset: usize,
    depth: usize,
    bmin: [f32; 3],
    bmax: [f32; 3],
    cmin: [f32; 3],
    cmax: [f32; 3],
    tri_order: &mut [u32],
    prims: &[TriPrim],
    nodes: &mut Vec<BvhNode>,
) -> u32 {
    let node_idx = nodes.len() as u32;
    let count = end - start;
    if count <= LEAF_MAX || depth >= 46 {
        nodes.push(BvhNode {
            min: bmin,
            left_or_first: (base_offset + start) as u32,
            max: bmax,
            count: count as u32,
        });
        return node_idx;
    }

    let (mid, lbmin, lbmax, lcmin, lcmax, rbmin, rbmax, rcmin, rcmax) =
        partition_sah(start, end, cmin, cmax, tri_order, prims);

    // Reserve internal node slot; left child immediately follows at `node_idx + 1`.
    nodes.push(BvhNode {
        min: bmin,
        left_or_first: 0,
        max: bmax,
        count: 0,
    });
    build_recursive_local(
        start,
        mid,
        base_offset,
        depth + 1,
        lbmin,
        lbmax,
        lcmin,
        lcmax,
        tri_order,
        prims,
        nodes,
    );
    let right_idx = build_recursive_local(
        mid,
        end,
        base_offset,
        depth + 1,
        rbmin,
        rbmax,
        rcmin,
        rcmax,
        tri_order,
        prims,
        nodes,
    );
    nodes[node_idx as usize].left_or_first = right_idx;
    node_idx
}

#[inline]
fn half_area(lo: &[f32; 3], hi: &[f32; 3]) -> f32 {
    let dx = (hi[0] - lo[0]).max(0.0);
    let dy = (hi[1] - lo[1]).max(0.0);
    let dz = (hi[2] - lo[2]).max(0.0);
    dx * dy + dy * dz + dz * dx
}

#[inline]
fn aabb_dist_sq(lo: &[f32; 3], hi: &[f32; 3], p: [f64; 3]) -> f64 {
    let dx = (lo[0] as f64 - p[0]).max(0.0).max(p[0] - hi[0] as f64);
    let dy = (lo[1] as f64 - p[1]).max(0.0).max(p[1] - hi[1] as f64);
    let dz = (lo[2] as f64 - p[2]).max(0.0).max(p[2] - hi[2] as f64);
    dx * dx + dy * dy + dz * dz
}

const CONTACT_EPS_MM: f64 = 1e-9;

/// Clips a segment's parameter interval to the half-space with nonnegative signed distance.
fn clip_nonnegative(start: f64, end: f64, interval: &mut [f64; 2]) -> bool {
    if start < 0.0 {
        if end < 0.0 {
            return false;
        }
        interval[0] = interval[0].max(start / (start - end));
    } else if end < 0.0 {
        interval[1] = interval[1].min(start / (start - end));
    }
    interval[0] <= interval[1]
}

fn segment_hits_triangle(a: [f64; 3], b: [f64; 3], tri: [[f64; 3]; 3]) -> bool {
    let normal = cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]));
    if normal == [0.0; 3] {
        return false;
    }
    let tolerance = |n: [f64; 3]| CONTACT_EPS_MM * (n[0].abs() + n[1].abs() + n[2].abs());
    let mut interval = [0.0, 1.0];
    let da = dot(normal, sub(a, tri[0]));
    let db = dot(normal, sub(b, tri[0]));
    let eps = tolerance(normal);
    if !clip_nonnegative(da + eps, db + eps, &mut interval)
        || !clip_nonnegative(eps - da, eps - db, &mut interval)
    {
        return false;
    }
    // Clipping against all three edges also handles segments lying in the face plane.
    for i in 0..3 {
        let edge = sub(tri[(i + 1) % 3], tri[i]);
        let inward = cross(normal, edge);
        let eps = tolerance(inward);
        if !clip_nonnegative(
            dot(inward, sub(a, tri[i])) + eps,
            dot(inward, sub(b, tri[i])) + eps,
            &mut interval,
        ) {
            return false;
        }
    }
    true
}

/// Exact Voronoi-region closest point on triangle `(a, b, c)` to point `p` (Ericson, Real-Time Collision Detection §5.1.5).
#[inline]
fn closest_point_triangle(
    p: [f64; 3],
    a: [f64; 3],
    b: [f64; 3],
    c: [f64; 3],
) -> (f64, [f64; 3], ClosestFeature) {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return (dist_sq(p, a), a, ClosestFeature::Vertex(0));
    }

    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return (dist_sq(p, b), b, ClosestFeature::Vertex(1));
    }

    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        let q = add_scaled(a, ab, v);
        return (dist_sq(p, q), q, ClosestFeature::Edge(0));
    }

    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return (dist_sq(p, c), c, ClosestFeature::Vertex(2));
    }

    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        let q = add_scaled(a, ac, w);
        return (dist_sq(p, q), q, ClosestFeature::Edge(2));
    }

    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        let q = add_scaled(b, sub(c, b), w);
        return (dist_sq(p, q), q, ClosestFeature::Edge(1));
    }

    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    let q = [
        a[0] + ab[0] * v + ac[0] * w,
        a[1] + ab[1] * v + ac[1] * w,
        a[2] + ab[2] * v + ac[2] * w,
    ];
    (dist_sq(p, q), q, ClosestFeature::Face)
}

#[inline]
fn f64_pos(p: [f32; 3]) -> [f64; 3] {
    [p[0] as f64, p[1] as f64, p[2] as f64]
}

#[inline]
fn tri_unit_normal(mesh: &TriMesh, tv: [u32; 3]) -> [f64; 3] {
    let a = f64_pos(mesh.positions[tv[0] as usize]);
    let b = f64_pos(mesh.positions[tv[1] as usize]);
    let c = f64_pos(mesh.positions[tv[2] as usize]);
    normalize(cross(sub(b, a), sub(c, a)))
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn add_scaled(a: [f64; 3], d: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] + d[0] * s, a[1] + d[1] * s, a[2] + d[2] * s]
}
#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
#[inline]
fn dist_sq(a: [f64; 3], b: [f64; 3]) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    dx * dx + dy * dy + dz * dz
}
#[inline]
fn normalize(v: [f64; 3]) -> [f64; 3] {
    let len = dot(v, v).sqrt();
    if len > 1e-18 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        [0.0, 0.0, 1.0]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_triangle_contact_includes_edges_and_coplanar_segments() {
        let mesh = TriMesh {
            positions: vec![[0., 0., 0.], [2., 0., 0.], [0., 2., 0.]],
            indices: vec![[0, 1, 2]],
        };
        let bvh = MeshBvh::build(&mesh);
        for (a, b) in [
            ([0.5, 0.5, -3.], [0.5, 0.5, 1.]),
            ([1., 1., -3.], [1., 1., 1.]),
            ([0., 0., -3.], [0., 0., 0.]),
            ([-1., 1., 0.], [3., 1., 0.]),
            ([0.5, 0.5, 0.], [0.5, 0.5, 0.]),
        ] {
            assert!(bvh.intersects_segment(a, b));
            assert!(bvh.intersects_segment(b, a));
        }
        assert!(!bvh.intersects_segment([1.5, 1.5, -3.], [1.5, 1.5, 1.]));
        assert!(!bvh.intersects_segment([1.5, 1.5, 0.], [2., 1.5, 0.]));
        assert!(!bvh.intersects_segment([0.5, 0.5, 0.1], [0.5, 0.5, 1.]));
    }
}
