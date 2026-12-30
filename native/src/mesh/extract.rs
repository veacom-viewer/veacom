//! Fast, deterministic, low-memory streaming welded Marching Tetrahedra isosurface and dual-shell (periosteum +
//! endosteum) cortical bone extractor.
//!
//! Enclosed cross-sections in all three planes contribute to the canal. Two passes share a packed mask over
//! the occupied crop; the final pass streams a 16-slice strip into the three surface extractors.

use crate::mesh::{MeshError, TriMesh, VolumeGrid};
use crate::parallel;
use std::collections::VecDeque;

mod component;
use component::BoneComponent;
#[cfg(test)]
mod seed_tests;

/// Number of Z slices classified in parallel per streaming strip (`(STRIP_BATCH + 2) * sx * sy` bytes peak labels).
const STRIP_BATCH: usize = 16;

/// Eight cube corners in `(dx, dy, dz)` order where corner index `c = dx | (dy << 1) | (dz << 2)`.
const CORNERS: [[usize; 3]; 8] = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [1, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [0, 1, 1],
    [1, 1, 1],
];

/// Six Freudenthal tetrahedra along diagonal `(0,0,0) -> (1,1,1)`, all with strictly positive orientation `det = +1`.
/// Adjacent cubes share every face diagonal identically, guaranteeing 0 non-manifold and 0 open edges.
const TETS: [[usize; 4]; 6] = [
    [0, 1, 3, 7],
    [0, 1, 7, 5],
    [0, 2, 6, 7],
    [0, 2, 7, 3],
    [0, 4, 5, 7],
    [0, 4, 7, 6],
];

/// Exact outward-facing CCW triangle table for a positively oriented tetrahedron `(v0, v1, v2, v3)` where bit `b` of
/// `mask` is 1 iff corner `vb` is inside (`value >= threshold`). Cases 0 and 15 are empty.
const TET_TRIS: [&[[(usize, usize); 3]]; 16] = [
    &[],
    &[[(0, 1), (0, 2), (0, 3)]],
    &[[(1, 0), (1, 3), (1, 2)]],
    &[[(0, 2), (0, 3), (1, 3)], [(0, 2), (1, 3), (1, 2)]],
    &[[(2, 0), (2, 1), (2, 3)]],
    &[[(0, 1), (2, 1), (2, 3)], [(0, 1), (2, 3), (0, 3)]],
    &[[(1, 0), (1, 3), (2, 3)], [(1, 0), (2, 3), (2, 0)]],
    &[[(3, 0), (3, 1), (3, 2)]],
    &[[(3, 0), (3, 2), (3, 1)]],
    &[[(0, 1), (0, 2), (3, 2)], [(0, 1), (3, 2), (3, 1)]],
    &[[(1, 0), (3, 0), (3, 2)], [(1, 0), (3, 2), (1, 2)]],
    &[[(2, 0), (2, 3), (2, 1)]],
    &[[(2, 0), (2, 1), (3, 1)], [(2, 0), (3, 1), (3, 0)]],
    &[[(1, 0), (1, 2), (1, 3)]],
    &[[(0, 1), (0, 3), (0, 2)]],
    &[],
];

/// Maps any Freudenthal tetrahedron edge `(ca, cb)` to its canonical owner offset `(ox, oy, oz)` and slot `0..7`:
/// `0: +X`, `1: +Y`, `2: +Z`, `3: +X+Y`, `4: +X+Z`, `5: +Y+Z`, `6: +X+Y+Z`.
#[inline]
fn canonical_edge(ca: usize, cb: usize) -> (usize, usize, usize, usize) {
    let lo = ca.min(cb);
    let hi = ca.max(cb);
    let [ax, ay, az] = CORNERS[lo];
    let [bx, by, bz] = CORNERS[hi];
    let slot = match (bx - ax, by - ay, bz - az) {
        (1, 0, 0) => 0,
        (0, 1, 0) => 1,
        (0, 0, 1) => 2,
        (1, 1, 0) => 3,
        (1, 0, 1) => 4,
        (0, 1, 1) => 5,
        _ => 6,
    };
    (ax, ay, az, slot)
}

#[inline]
fn nudge_level(v: f32, level: f32, nudged: f32) -> f32 {
    if v == level { nudged } else { v }
}

#[inline]
fn next_f32_up(value: f32) -> f32 {
    if !value.is_finite() {
        return value;
    }
    if value == 0.0 {
        return f32::from_bits(1);
    }
    let bits = value.to_bits();
    if value > 0.0 {
        f32::from_bits(bits + 1)
    } else {
        f32::from_bits(bits - 1)
    }
}

#[inline]
fn next_f32_down(value: f32) -> f32 {
    if !value.is_finite() {
        return value;
    }
    if value == 0.0 {
        return -f32::from_bits(1);
    }
    let bits = value.to_bits();
    if value > 0.0 {
        f32::from_bits(bits - 1)
    } else {
        f32::from_bits(bits + 1)
    }
}

/// Tight inclusive interior XY bounds `[min_x, max_x, min_y, max_y]` of voxels `>= level` on one slice.
#[derive(Clone, Copy, Debug)]
struct ActiveBox {
    min_x: usize,
    max_x: usize,
    min_y: usize,
    max_y: usize,
}

impl ActiveBox {
    fn union(a: Option<Self>, b: Option<Self>) -> Option<Self> {
        match (a, b) {
            (Some(x), Some(y)) => Some(Self {
                min_x: x.min_x.min(y.min_x),
                max_x: x.max_x.max(y.max_x),
                min_y: x.min_y.min(y.min_y),
                max_y: x.max_y.max(y.max_y),
            }),
            (Some(x), None) | (None, Some(x)) => Some(x),
            (None, None) => None,
        }
    }
}

/// Incremental welded Marching Tetrahedra state machine over a virtual padded `(nx + 2, ny + 2, nz + 2)` grid.
/// Accepts slices sequentially via `push_slice` and uses sparse `dirty_cur`/`dirty_next` slot lists to reset only
/// written edge-cache entries (kilobytes per slice instead of megabytes of memset).
struct StreamingMt {
    nx: usize,
    ny: usize,
    pnx: usize,
    pny: usize,
    affine: [[f64; 4]; 4],
    flip_winding: bool,
    level: f32,
    nudged: f32,
    pad_n: f32,
    slab_cur: Vec<u32>,
    slab_next: Vec<u32>,
    dirty_cur: Vec<usize>,
    dirty_next: Vec<usize>,
    slice_lo: Vec<f32>,
    slice_hi: Vec<f32>,
    lo_has_data: bool,
    hi_has_data: bool,
    lo_box: Option<ActiveBox>,
    pz: usize,
    positions: Vec<[f32; 3]>,
    indices: Vec<[u32; 3]>,
}

impl StreamingMt {
    fn new(
        dims: [usize; 3],
        affine: [[f64; 4]; 4],
        level: f32,
        pad_value: f32,
    ) -> Result<Self, MeshError> {
        let [nx, ny, nz] = dims;
        if nx < 2 || ny < 2 || nz < 2 {
            return Err(MeshError::Invalid(
                "Volume dimensions must be at least 2x2x2".into(),
            ));
        }
        if !level.is_finite() || !pad_value.is_finite() {
            return Err(MeshError::Invalid(
                "Threshold and pad values must be finite".into(),
            ));
        }
        let det = validate_affine(&affine)?;
        let pnx = nx + 2;
        let pny = ny + 2;
        let nudged = next_f32_up(level);
        let pad_n = nudge_level(pad_value, level, nudged);
        let slab_len = pnx
            .checked_mul(pny)
            .and_then(|v| v.checked_mul(7))
            .ok_or_else(|| MeshError::Invalid("Slice edge cache size overflow".into()))?;
        Ok(Self {
            nx,
            ny,
            pnx,
            pny,
            affine,
            flip_winding: det < 0.0,
            level,
            nudged,
            pad_n,
            slab_cur: vec![u32::MAX; slab_len],
            slab_next: vec![u32::MAX; slab_len],
            dirty_cur: Vec::with_capacity(2048),
            dirty_next: Vec::with_capacity(2048),
            slice_lo: vec![pad_n; pnx * pny],
            slice_hi: vec![pad_n; pnx * pny],
            lo_has_data: false,
            hi_has_data: false,
            lo_box: None,
            pz: 0,
            positions: Vec::new(),
            indices: Vec::new(),
        })
    }

    #[inline]
    fn to_world(&self, ix: f64, iy: f64, iz: f64) -> [f32; 3] {
        let ox = ix - 1.0;
        let oy = iy - 1.0;
        let oz = iz - 1.0;
        let a = &self.affine;
        [
            (a[0][0] * ox + a[0][1] * oy + a[0][2] * oz + a[0][3]) as f32,
            (a[1][0] * ox + a[1][1] * oy + a[1][2] * oz + a[1][3]) as f32,
            (a[2][0] * ox + a[2][1] * oy + a[2][2] * oz + a[2][3]) as f32,
        ]
    }

    /// Feeds one interior slice `z` (`src.len() == nx * ny`) with its optional active XY bbox.
    /// Whenever `src` is `Some(data)`, its real scalar values are loaded into `slice_hi` even if `hi_box` is `None`
    /// so neighboring active slices interpolate exact subthreshold gradients instead of artificial padding.
    fn push_slice(&mut self, src: Option<&[f32]>, hi_box: Option<ActiveBox>) {
        if let Some(data) = src {
            let pnx = self.pnx;
            let pad_n = self.pad_n;
            let level = self.level;
            let nudged = self.nudged;
            // Clear border ring and copy interior rows directly.
            for x in 0..pnx {
                self.slice_hi[x] = pad_n;
                self.slice_hi[(self.pny - 1) * pnx + x] = pad_n;
            }
            for y in 0..self.ny {
                let dst_base = (y + 1) * pnx;
                self.slice_hi[dst_base] = pad_n;
                self.slice_hi[dst_base + pnx - 1] = pad_n;
                let src_row = &data[y * self.nx..(y + 1) * self.nx];
                let dst_row = &mut self.slice_hi[dst_base + 1..dst_base + 1 + self.nx];
                for (d, &raw) in dst_row.iter_mut().zip(src_row.iter()) {
                    *d = if raw.is_finite() {
                        nudge_level(raw, level, nudged)
                    } else {
                        pad_n
                    };
                }
            }
            self.hi_has_data = true;
            self.process_band(hi_box);
        } else {
            // Clear `slice_hi` whenever it still holds stale non-pad values from an earlier active slice so
            // swapping into `slice_lo` never leaks stale voxels into a later disconnected island.
            if self.hi_has_data {
                self.slice_hi.fill(self.pad_n);
                self.hi_has_data = false;
            }
            self.process_band(None);
        }
    }

    fn process_band(&mut self, hi_box: Option<ActiveBox>) {
        if let Some(ubox) = ActiveBox::union(self.lo_box, hi_box) {
            // Interior voxel `(lx, ly)` lives at padded `(lx + 1, ly + 1)`.
            // Cubes touching any active voxel span `px in lx..=(lx + 1)` -> `ubox.min_x..=(ubox.max_x + 1)`.
            let px_lo = ubox.min_x;
            let px_hi = (ubox.max_x + 1).min(self.pnx - 2);
            let py_lo = ubox.min_y;
            let py_hi = (ubox.max_y + 1).min(self.pny - 2);
            let pnx = self.pnx;
            let pz = self.pz;
            let level = self.level;
            let level64 = level as f64;
            let flip_winding = self.flip_winding;

            for py in py_lo..=py_hi {
                let row0 = py * pnx;
                let row1 = (py + 1) * pnx;
                for px in px_lo..=px_hi {
                    let c = [
                        self.slice_lo[row0 + px],
                        self.slice_lo[row0 + px + 1],
                        self.slice_lo[row1 + px],
                        self.slice_lo[row1 + px + 1],
                        self.slice_hi[row0 + px],
                        self.slice_hi[row0 + px + 1],
                        self.slice_hi[row1 + px],
                        self.slice_hi[row1 + px + 1],
                    ];
                    let mask8 = ((c[0] >= level) as u8)
                        | (((c[1] >= level) as u8) << 1)
                        | (((c[2] >= level) as u8) << 2)
                        | (((c[3] >= level) as u8) << 3)
                        | (((c[4] >= level) as u8) << 4)
                        | (((c[5] >= level) as u8) << 5)
                        | (((c[6] >= level) as u8) << 6)
                        | (((c[7] >= level) as u8) << 7);
                    if mask8 == 0 || mask8 == 0xFF {
                        continue;
                    }

                    for tet in &TETS {
                        let tmask = (((mask8 >> tet[0]) & 1) as usize)
                            | ((((mask8 >> tet[1]) & 1) as usize) << 1)
                            | ((((mask8 >> tet[2]) & 1) as usize) << 2)
                            | ((((mask8 >> tet[3]) & 1) as usize) << 3);
                        let tris = TET_TRIS[tmask];
                        if tris.is_empty() {
                            continue;
                        }
                        for tri in tris {
                            let mut v_idx = [0u32; 3];
                            for (k, &(ea, eb)) in tri.iter().enumerate() {
                                let ca = tet[ea];
                                let cb = tet[eb];
                                let (ox, oy, oz, slot) = canonical_edge(ca, cb);
                                let cache_at = ((py + oy) * pnx + (px + ox)) * 7 + slot;
                                let existing = if oz == 0 {
                                    self.slab_cur[cache_at]
                                } else {
                                    self.slab_next[cache_at]
                                };
                                if existing != u32::MAX {
                                    v_idx[k] = existing;
                                } else {
                                    let lo = ca.min(cb);
                                    let hi = ca.max(cb);
                                    let va = c[lo] as f64;
                                    let vb = c[hi] as f64;
                                    let denom = vb - va;
                                    let t = if denom.abs() > 1e-18 {
                                        ((level64 - va) / denom).clamp(1e-3, 1.0 - 1e-3)
                                    } else {
                                        0.5
                                    };
                                    let pa = CORNERS[lo];
                                    let pb = CORNERS[hi];
                                    let ix =
                                        (px + pa[0]) as f64 + t * (pb[0] as f64 - pa[0] as f64);
                                    let iy =
                                        (py + pa[1]) as f64 + t * (pb[1] as f64 - pa[1] as f64);
                                    let iz =
                                        (pz + pa[2]) as f64 + t * (pb[2] as f64 - pa[2] as f64);
                                    let id = self.positions.len() as u32;
                                    let wp = self.to_world(ix, iy, iz);
                                    self.positions.push(wp);
                                    if oz == 0 {
                                        self.slab_cur[cache_at] = id;
                                        self.dirty_cur.push(cache_at);
                                    } else {
                                        self.slab_next[cache_at] = id;
                                        self.dirty_next.push(cache_at);
                                    }
                                    v_idx[k] = id;
                                }
                            }
                            if v_idx[0] != v_idx[1] && v_idx[1] != v_idx[2] && v_idx[2] != v_idx[0]
                            {
                                if flip_winding {
                                    self.indices.push([v_idx[0], v_idx[2], v_idx[1]]);
                                } else {
                                    self.indices.push(v_idx);
                                }
                            }
                        }
                    }
                }
            }
            for idx in self.dirty_cur.drain(..) {
                self.slab_cur[idx] = u32::MAX;
            }
            std::mem::swap(&mut self.slab_cur, &mut self.slab_next);
            std::mem::swap(&mut self.dirty_cur, &mut self.dirty_next);
        } else if !self.dirty_cur.is_empty() {
            for idx in self.dirty_cur.drain(..) {
                self.slab_cur[idx] = u32::MAX;
            }
        }
        std::mem::swap(&mut self.slice_lo, &mut self.slice_hi);
        std::mem::swap(&mut self.lo_has_data, &mut self.hi_has_data);
        self.lo_box = hi_box;
        self.pz += 1;
    }

    /// Flushes the final top padding slice (`z = nz`) so every shell closes watertightly.
    fn finish(mut self) -> TriMesh {
        self.push_slice(None, None);
        TriMesh {
            positions: self.positions,
            indices: self.indices,
        }
    }
}

/// Result of extracting both outer periosteal and inner endosteal (medullary canal) watertight shells from a CT ROI.
#[derive(Clone, Debug, Default)]
pub struct DualShellExtraction {
    /// Outer cortical surface (periosteum), watertight with outward normals.
    pub periosteum: TriMesh,
    /// Inner medullary canal surface (endosteum), watertight with outward normals around the canal lumen.
    pub endosteum: TriMesh,
    /// Combined hollow cortical bone mesh (periosteum + inner canal wall), watertight with exact cortical volume.
    pub cortex: TriMesh,
}

/// Optional voxel ROI bounds `[min_x, min_y, min_z]` to `[max_x, max_y, max_z]` (inclusive) within a volume grid.
#[derive(Clone, Copy, Debug)]
pub struct CropBox {
    pub min: [usize; 3],
    pub max: [usize; 3],
}

impl CropBox {
    fn with_interpolation_halo(self, limit: CropBox) -> Self {
        Self {
            min: std::array::from_fn(|a| self.min[a].saturating_sub(1).max(limit.min[a])),
            max: std::array::from_fn(|a| (self.max[a] + 1).min(limit.max[a])),
        }
    }

    pub fn full(dims: [usize; 3]) -> Self {
        Self {
            min: [0, 0, 0],
            max: [dims[0] - 1, dims[1] - 1, dims[2] - 1],
        }
    }

    pub fn validate(&self, dims: [usize; 3]) -> Result<[usize; 3], MeshError> {
        let mut size = [0usize; 3];
        for axis in 0..3 {
            if self.min[axis] >= self.max[axis] || self.max[axis] >= dims[axis] {
                return Err(MeshError::Invalid(
                    "Crop bounds are out of range or degenerate".into(),
                ));
            }
            size[axis] = self.max[axis] - self.min[axis] + 1;
        }
        Ok(size)
    }
}

/// Core streaming welded Marching Tetrahedra over a virtual padded `(nx + 2, ny + 2, nz + 2)` grid.
/// `fill_slice(z, interior)` populates slice `z in 0..nz` (contiguous `nx * ny` values); returns `false` if the
/// slice is known to lie completely below `level`, enabling zero-cost empty-slice skipping.
pub fn marching_tetrahedra_streaming<F>(
    dims: [usize; 3],
    affine: [[f64; 4]; 4],
    level: f32,
    pad_value: f32,
    mut fill_slice: F,
) -> Result<TriMesh, MeshError>
where
    F: FnMut(usize, &mut [f32]) -> bool,
{
    let [nx, ny, nz] = dims;
    let mut mt = StreamingMt::new(dims, affine, level, pad_value)?;
    let mut scratch = vec![pad_value; nx * ny];
    for z in 0..nz {
        if !fill_slice(z, &mut scratch) {
            mt.push_slice(None, None);
            continue;
        }
        let mut min_x = nx;
        let mut max_x = 0usize;
        let mut min_y = ny;
        let mut max_y = 0usize;
        for y in 0..ny {
            let row = &scratch[y * nx..(y + 1) * nx];
            for (x, &v) in row.iter().enumerate() {
                if v.is_finite() && v >= level {
                    if x < min_x {
                        min_x = x;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                    if y < min_y {
                        min_y = y;
                    }
                    if y > max_y {
                        max_y = y;
                    }
                }
            }
        }
        if min_x <= max_x {
            mt.push_slice(
                Some(&scratch),
                Some(ActiveBox {
                    min_x,
                    max_x,
                    min_y,
                    max_y,
                }),
            );
        } else {
            mt.push_slice(Some(&scratch), None);
        }
    }
    Ok(mt.finish())
}

/// Convenience wrapper for dense `z/y/x` f32 fields.
pub fn marching_tetrahedra_zyx(
    field: &[f32],
    dims: [usize; 3],
    affine: [[f64; 4]; 4],
    level: f32,
    pad_value: f32,
) -> Result<TriMesh, MeshError> {
    let [nx, ny, nz] = dims;
    let expected = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or_else(|| MeshError::Invalid("Volume dimensions overflow".into()))?;
    if field.len() != expected {
        return Err(MeshError::Invalid(
            "Scalar field length does not match dimensions".into(),
        ));
    }
    let plane = nx * ny;
    marching_tetrahedra_streaming(dims, affine, level, pad_value, |z, dst| {
        let src = &field[z * plane..(z + 1) * plane];
        dst.copy_from_slice(src);
        true
    })
}

/// A cross-section of the crop can be traversed in any source-grid plane without moving the voxels.
#[derive(Clone, Copy)]
struct OrientedRoi<'a> {
    perm: [usize; 3],
    crop_min: [usize; 3],
    dims: [usize; 3],
    component: Option<&'a BoneComponent>,
}

impl<'a> OrientedRoi<'a> {
    fn new(
        crop: CropBox,
        dims: [usize; 3],
        sweep_axis: usize,
        component: Option<&'a BoneComponent>,
    ) -> Self {
        let perm = [[1, 2, 0], [0, 2, 1], [0, 1, 2]][sweep_axis];
        Self {
            perm,
            crop_min: crop.min,
            dims: perm.map(|a| dims[a]),
            component,
        }
    }

    #[inline]
    fn sample_valid(
        &self,
        volume: &VolumeGrid<'_>,
        lx: usize,
        ly: usize,
        lz: usize,
    ) -> Option<f32> {
        let point = if self.perm == [0, 1, 2] {
            [
                self.crop_min[0] + lx,
                self.crop_min[1] + ly,
                self.crop_min[2] + lz,
            ]
        } else {
            let mut g = self.crop_min;
            g[self.perm[0]] += lx;
            g[self.perm[1]] += ly;
            g[self.perm[2]] += lz;
            g
        };
        let raw = volume.sample_valid_f32(point[0], point[1], point[2])?;
        Some(self.component.map_or(raw, |c| c.sample(point, raw)))
    }
}

/// Bounds of foreground voxels across the crop.
fn occupied_crop(volume: &VolumeGrid<'_>, crop: CropBox, level: f32) -> Option<CropBox> {
    let mut slices = vec![None; crop.max[2] - crop.min[2] + 1];
    parallel::for_each(
        "mesh-bounds",
        parallel::available(4),
        slices.iter_mut().enumerate(),
        |(lz, slice)| {
            let z = crop.min[2] + lz;
            let mut bounds = None;
            for y in crop.min[1]..=crop.max[1] {
                let mut row = crop.min[0]..=crop.max[0];
                let is_bone = |x: &usize| {
                    volume
                        .sample_valid_f32(*x, y, z)
                        .is_some_and(|v| v >= level)
                };
                if let Some(first) = row.find(is_bone) {
                    let last = row.rfind(is_bone).unwrap_or(first);
                    bounds = ActiveBox::union(
                        bounds,
                        Some(ActiveBox {
                            min_x: first,
                            max_x: last,
                            min_y: y,
                            max_y: y,
                        }),
                    );
                }
            }
            *slice = bounds;
        },
    );
    let first = slices.iter().position(Option::is_some)?;
    let last = slices.iter().rposition(Option::is_some)?;
    let bounds = slices[first..=last]
        .iter()
        .copied()
        .fold(None, ActiveBox::union)?;
    let min = [bounds.min_x, bounds.min_y, crop.min[2] + first];
    let max = [bounds.max_x, bounds.max_y, crop.min[2] + last];
    Some(CropBox { min, max })
}

/// Union enclosed transverse and longitudinal sections voxel by voxel. A single sweep direction cannot cover
/// differently oriented shafts in the same crop. Only one bit per voxel survives these two passes.
fn cross_section_marrow(
    volume: &VolumeGrid<'_>,
    crop: CropBox,
    dims: [usize; 3],
    level: f32,
    component: Option<&BoneComponent>,
) -> Vec<u64> {
    let strides = [1, dims[0], dims[0] * dims[1]];
    let mut bits = vec![0u64; (strides[2] * dims[2]).div_ceil(64)];
    for axis in [0, 1] {
        let roi = OrientedRoi::new(crop, dims, axis, component);
        let [sx, sy, sz] = roi.dims;
        let [di, dj, dk] = roi.perm.map(|a| strides[a]);
        let mut labels = vec![0; sx * sy];
        for k in 0..sz {
            let summary = classify_slice_2d(volume, roi, k, &mut labels, level, None);
            let Some(b) = summary.marrow_box else {
                continue;
            };
            for j in b.min_y..=b.max_y {
                for i in b.min_x..=b.max_x {
                    if labels[j * sx + i] == 2 {
                        let index = k * dk + j * dj + i * di;
                        bits[index / 64] |= 1u64 << (index % 64);
                    }
                }
            }
        }
    }
    bits
}

#[derive(Clone, Copy, Default)]
struct SliceSummary {
    bone_box: Option<ActiveBox>,
    marrow_box: Option<ActiveBox>,
}

/// Classifies one 2D cross-section ROI slice into `0 = bone (>= threshold)`, `1 = exterior / DICOM padding`,
/// `2 = enclosed marrow`.
fn classify_slice_2d(
    volume: &VolumeGrid<'_>,
    roi: OrientedRoi<'_>,
    lz: usize,
    label_slice: &mut [u8],
    threshold_hu: f32,
    cross_section_bits: Option<&[u64]>,
) -> SliceSummary {
    let [sx, sy, _] = roi.dims;
    let mut b_min_x = sx;
    let mut b_max_x = 0usize;
    let mut b_min_y = sy;
    let mut b_max_y = 0usize;
    let mut has_padding = false;
    for ly in 0..sy {
        let row_off = ly * sx;
        for lx in 0..sx {
            match roi.sample_valid(volume, lx, ly, lz) {
                Some(v) if v >= threshold_hu => {
                    label_slice[row_off + lx] = 0;
                    if lx < b_min_x {
                        b_min_x = lx;
                    }
                    if lx > b_max_x {
                        b_max_x = lx;
                    }
                    if ly < b_min_y {
                        b_min_y = ly;
                    }
                    if ly > b_max_y {
                        b_max_y = ly;
                    }
                }
                Some(_) => {
                    label_slice[row_off + lx] = 2;
                }
                // DICOM pixel padding or NaN is strictly non-anatomy (exterior) and never forms bone or marrow.
                None => {
                    label_slice[row_off + lx] = 1;
                    has_padding = true;
                }
            }
        }
    }
    if b_min_x > b_max_x {
        label_slice.fill(1);
        return SliceSummary::default();
    }
    let bone_box = Some(ActiveBox {
        min_x: b_min_x,
        max_x: b_max_x,
        min_y: b_min_y,
        max_y: b_max_y,
    });

    // 4-connected 2D exterior flood-fill from the four slice borders and any interior DICOM padding seeds.
    let mut queue: VecDeque<usize> = VecDeque::with_capacity(sx * 2 + sy * 2);
    let mut seed = |idx: usize| {
        if label_slice[idx] == 2 {
            label_slice[idx] = 1;
            queue.push_back(idx);
        }
    };
    for x in 0..sx {
        seed(x);
        seed((sy - 1) * sx + x);
    }
    for y in 1..(sy - 1) {
        seed(y * sx);
        seed(y * sx + (sx - 1));
    }
    if has_padding {
        for ly in 1..(sy.saturating_sub(1)) {
            let row_off = ly * sx;
            for lx in 1..(sx.saturating_sub(1)) {
                let idx = row_off + lx;
                if label_slice[idx] == 1 {
                    queue.push_back(idx);
                }
            }
        }
    }
    while let Some(idx) = queue.pop_front() {
        let x = idx % sx;
        let y = idx / sx;
        if x > 0 && label_slice[idx - 1] == 2 {
            label_slice[idx - 1] = 1;
            queue.push_back(idx - 1);
        }
        if x + 1 < sx && label_slice[idx + 1] == 2 {
            label_slice[idx + 1] = 1;
            queue.push_back(idx + 1);
        }
        if y > 0 && label_slice[idx - sx] == 2 {
            label_slice[idx - sx] = 1;
            queue.push_back(idx - sx);
        }
        if y + 1 < sy && label_slice[idx + sx] == 2 {
            label_slice[idx + sx] = 1;
            queue.push_back(idx + sx);
        }
    }

    // Enclosed marrow can only lie inside `bone_box`.
    let mut m_min_x = sx;
    let mut m_max_x = 0usize;
    let mut m_min_y = sy;
    let mut m_max_y = 0usize;
    for ly in b_min_y..=b_max_y {
        let offset = ly * sx + b_min_x;
        let row = &mut label_slice[offset..=ly * sx + b_max_x];
        for (lx, label) in row.iter_mut().enumerate() {
            let index = lz * sx * sy + offset + lx;
            if cross_section_bits.is_some_and(|bits| bits[index / 64] & (1u64 << (index % 64)) != 0)
            {
                *label = 2;
            }
            if *label == 2 {
                let x = b_min_x + lx;
                if x < m_min_x {
                    m_min_x = x;
                }
                if x > m_max_x {
                    m_max_x = x;
                }
                if ly < m_min_y {
                    m_min_y = ly;
                }
                if ly > m_max_y {
                    m_max_y = ly;
                }
            }
        }
    }
    let marrow_box = if m_min_x <= m_max_x {
        Some(ActiveBox {
            min_x: m_min_x,
            max_x: m_max_x,
            min_y: m_min_y,
            max_y: m_max_y,
        })
    } else {
        None
    };

    SliceSummary {
        bone_box,
        marrow_box,
    }
}

/// Extracts the cortical shells from a thresholded tubular bone ROI. Marrow is the union of low-density regions
/// enclosed by bone in any source-grid plane. The two transverse passes share one bit per voxel in the occupied
/// bounds, with a one-voxel halo for interpolation. The final pass streams along Z.
pub fn extract_dual_shell(
    volume: &VolumeGrid<'_>,
    threshold_hu: f32,
    crop: Option<CropBox>,
    include_cortex: bool,
) -> Result<DualShellExtraction, MeshError> {
    extract_dual_shell_with_seed(volume, threshold_hu, crop, include_cortex, None)
}

pub(super) fn extract_dual_shell_with_seed(
    volume: &VolumeGrid<'_>,
    threshold_hu: f32,
    crop: Option<CropBox>,
    include_cortex: bool,
    component_seed: Option<[usize; 3]>,
) -> Result<DualShellExtraction, MeshError> {
    if !threshold_hu.is_finite() {
        return Err(MeshError::Invalid("Threshold HU must be finite".into()));
    }
    let crop = crop.unwrap_or_else(|| CropBox::full(volume.dims));
    let crop_dims = crop.validate(volume.dims)?;
    let voxel_count = crop_dims[0]
        .checked_mul(crop_dims[1])
        .and_then(|v| v.checked_mul(crop_dims[2]))
        .ok_or_else(|| MeshError::Invalid("ROI dimensions overflow".into()))?;
    if voxel_count > 300_000_000 {
        return Err(MeshError::Invalid(
            "ROI exceeds maximum 300M voxel mesh extraction budget".into(),
        ));
    }

    let component = component_seed
        .map(|seed| BoneComponent::from_seed(volume, crop, crop_dims, seed, threshold_hu))
        .transpose()?;
    let Some(occupied) = component
        .as_ref()
        .map(|c| c.bounds)
        .or_else(|| occupied_crop(volume, crop, threshold_hu))
    else {
        validate_affine(&volume.affine)?;
        return Ok(DualShellExtraction::default());
    };
    let crop = occupied.with_interpolation_halo(crop);
    let dims = crop.validate(volume.dims)?;
    let roi = OrientedRoi::new(crop, dims, 2, component.as_ref());
    let [sx, sy, sz] = dims;
    let mut affine = volume.affine;
    for row in affine.iter_mut().take(3) {
        row[3] +=
            row[0] * crop.min[0] as f64 + row[1] * crop.min[1] as f64 + row[2] * crop.min[2] as f64;
    }

    let pad_low = threshold_hu - 1500.0;
    let two_thresh = 2.0 * threshold_hu;
    let bone_fill = threshold_hu + 600.0;
    let below_thresh = next_f32_down(threshold_hu);

    let mut peri_mt = StreamingMt::new(roi.dims, affine, threshold_hu, pad_low)?;
    let mut endo_mt = StreamingMt::new(roi.dims, affine, threshold_hu, pad_low)?;
    let mut cortex_mt = if include_cortex {
        Some(StreamingMt::new(roi.dims, affine, threshold_hu, pad_low)?)
    } else {
        None
    };

    let cross_section_bits =
        cross_section_marrow(volume, crop, dims, threshold_hu, component.as_ref());
    let plane = sx * sy;
    let strip_slots = STRIP_BATCH + 2;
    let mut label_strip = vec![1u8; strip_slots * plane];
    let mut strip_summaries = vec![SliceSummary::default(); strip_slots];
    let mut slice_buf = vec![pad_low; plane];
    let threads = parallel::available(4).min(8);

    // Pre-classify slice 0 into slot 1 (slot 0 stays exterior `1` as the virtual below-bottom neighbor).
    let mut next_to_classify = 0usize;
    let classify_range = |start_z: usize,
                          count: usize,
                          dst_slot_start: usize,
                          label_strip: &mut [u8],
                          summaries: &mut [SliceSummary]| {
        if count == 0 {
            return;
        }
        let byte_start = dst_slot_start * plane;
        let byte_end = (dst_slot_start + count) * plane;
        let slice_tasks: Vec<(usize, &mut [u8], &mut SliceSummary)> = label_strip
            [byte_start..byte_end]
            .chunks_mut(plane)
            .zip(summaries[dst_slot_start..dst_slot_start + count].iter_mut())
            .enumerate()
            .map(|(i, (lbl, sum))| (start_z + i, lbl, sum))
            .collect();
        let t = threads.min(count.max(1));
        parallel::for_each(
            "mesh-cavity",
            t,
            slice_tasks.into_iter(),
            |(lz, lbl, sum)| {
                *sum = classify_slice_2d(
                    volume,
                    roi,
                    lz,
                    lbl,
                    threshold_hu,
                    Some(&cross_section_bits),
                );
            },
        );
    };

    // Process sweep axis in chunks of `STRIP_BATCH`. At the start of each chunk `z0..z1`:
    //   - slot 0 holds `z0 - 1` (or exterior if `z0 == 0`),
    //   - slots `1..(1 + batch_len)` hold `z0..z1`,
    //   - slot `1 + batch_len` holds `z1` (the lookahead slice above the chunk, if `z1 < sz`).
    let mut z0 = 0usize;
    while z0 < sz {
        let batch_len = STRIP_BATCH.min(sz - z0);
        let z1 = z0 + batch_len;
        let need_end = (z1 + 1).min(sz);
        if z0 == 0 {
            label_strip[0..plane].fill(1);
            strip_summaries[0] = SliceSummary::default();
            classify_range(0, need_end, 1, &mut label_strip, &mut strip_summaries);
            next_to_classify = need_end;
        } else {
            // Previous batch's last two classified slices (`z0 - 1` and `z0`) move into slots 0 and 1.
            let prev_len = STRIP_BATCH;
            label_strip.copy_within(prev_len * plane..(prev_len + 2) * plane, 0);
            strip_summaries[0] = strip_summaries[prev_len];
            strip_summaries[1] = strip_summaries[prev_len + 1];
            let already = next_to_classify.saturating_sub(z0);
            let to_run = need_end.saturating_sub(next_to_classify);
            classify_range(
                next_to_classify,
                to_run,
                1 + already,
                &mut label_strip,
                &mut strip_summaries,
            );
            next_to_classify = need_end;
        }
        if z1 == sz {
            // Virtual top neighbor beyond `sz - 1` is exterior (`1`).
            let top_slot = 1 + batch_len;
            label_strip[top_slot * plane..(top_slot + 1) * plane].fill(1);
            strip_summaries[top_slot] = SliceSummary::default();
        }

        for offset in 0..batch_len {
            let lz = z0 + offset;
            let slot = 1 + offset;
            let summary = strip_summaries[slot];
            let lbl_prev = &label_strip[(slot - 1) * plane..slot * plane];
            let lbl_cur = &label_strip[slot * plane..(slot + 1) * plane];
            let lbl_next = &label_strip[(slot + 1) * plane..(slot + 2) * plane];
            let near_bone_box = ActiveBox::union(
                ActiveBox::union(strip_summaries[slot - 1].bone_box, summary.bone_box),
                strip_summaries[slot + 1].bone_box,
            );

            // 1. Optional hollow cortex (raw HU, keeping real subthreshold values on slices adjacent to bone).
            if let Some(ref mut cmt) = cortex_mt {
                if near_bone_box.is_some() {
                    for ly in 0..sy {
                        let row = ly * sx;
                        for lx in 0..sx {
                            slice_buf[row + lx] =
                                roi.sample_valid(volume, lx, ly, lz).unwrap_or(pad_low);
                        }
                    }
                    cmt.push_slice(Some(&slice_buf), summary.bone_box);
                } else {
                    cmt.push_slice(None, None);
                }
            }

            // 2. Outer periosteum: enclosed marrow filled above threshold; outer cortex and adjacent subthreshold
            //    slices retain exact HU so Z-interpolation never shifts toward artificial padding.
            if near_bone_box.is_some() {
                for ly in 0..sy {
                    let row = ly * sx;
                    for lx in 0..sx {
                        let i = row + lx;
                        slice_buf[i] = if lbl_cur[i] == 2 {
                            bone_fill
                        } else {
                            roi.sample_valid(volume, lx, ly, lz).unwrap_or(pad_low)
                        };
                    }
                }
                peri_mt.push_slice(Some(&slice_buf), summary.bone_box);
            } else {
                peri_mt.push_slice(None, None);
            }

            // 3. Inner endosteum: enclosed marrow (`l == 2`) and its 26-neighbor bone wall (`l == 0`) keep exact
            //    inverted HU (`2 * threshold - v`, clamped strictly `< threshold` on bone voxels so `v == threshold`
            //    never flips into marrow).
            let near_marrow_box = ActiveBox::union(
                ActiveBox::union(strip_summaries[slot - 1].marrow_box, summary.marrow_box),
                strip_summaries[slot + 1].marrow_box,
            );
            if let Some(mbox) = near_marrow_box {
                slice_buf.fill(pad_low);
                let y0 = mbox.min_y.saturating_sub(1);
                let y1 = (mbox.max_y + 1).min(sy - 1);
                let x0 = mbox.min_x.saturating_sub(1);
                let x1 = (mbox.max_x + 1).min(sx - 1);
                let mut e_min_x = sx;
                let mut e_max_x = 0usize;
                let mut e_min_y = sy;
                let mut e_max_y = 0usize;
                for ly in y0..=y1 {
                    let y_lo = ly.saturating_sub(1);
                    let y_hi = (ly + 1).min(sy - 1);
                    let row = ly * sx;
                    for lx in x0..=x1 {
                        let i = row + lx;
                        let l = lbl_cur[i];
                        if l == 2 {
                            if let Some(raw) = roi.sample_valid(volume, lx, ly, lz) {
                                slice_buf[i] = two_thresh - raw;
                                if lx < e_min_x {
                                    e_min_x = lx;
                                }
                                if lx > e_max_x {
                                    e_max_x = lx;
                                }
                                if ly < e_min_y {
                                    e_min_y = ly;
                                }
                                if ly > e_max_y {
                                    e_max_y = ly;
                                }
                            }
                        } else if l == 0 {
                            let x_lo = lx.saturating_sub(1);
                            let x_hi = (lx + 1).min(sx - 1);
                            let mut touches = false;
                            'nbr: for nbr_slice in [lbl_prev, lbl_cur, lbl_next] {
                                for yy in y_lo..=y_hi {
                                    let r = &nbr_slice[yy * sx..(yy + 1) * sx];
                                    if r[x_lo..=x_hi].contains(&2) {
                                        touches = true;
                                        break 'nbr;
                                    }
                                }
                            }
                            if touches && let Some(raw) = roi.sample_valid(volume, lx, ly, lz) {
                                slice_buf[i] = (two_thresh - raw).min(below_thresh);
                            }
                        }
                    }
                }
                let endo_box = if e_min_x <= e_max_x {
                    Some(ActiveBox {
                        min_x: e_min_x,
                        max_x: e_max_x,
                        min_y: e_min_y,
                        max_y: e_max_y,
                    })
                } else {
                    None
                };
                endo_mt.push_slice(Some(&slice_buf), endo_box);
            } else {
                endo_mt.push_slice(None, None);
            }
        }

        z0 = z1;
    }

    Ok(DualShellExtraction {
        periosteum: peri_mt.finish(),
        endosteum: endo_mt.finish(),
        cortex: cortex_mt.map_or_else(TriMesh::default, StreamingMt::finish),
    })
}

fn validate_affine(affine: &[[f64; 4]; 4]) -> Result<f64, MeshError> {
    let det = affine_det3(affine);
    if !det.is_finite() || det.abs() < 1e-12 {
        return Err(MeshError::Invalid(
            "Volume affine matrix is singular".into(),
        ));
    }
    Ok(det)
}

pub(crate) fn affine_det3(a: &[[f64; 4]; 4]) -> f64 {
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
}

#[cfg(test)]
mod tests {
    use super::{CropBox, extract_dual_shell};
    use crate::mesh::{VolumeGrid, VolumeSamples};

    #[test]
    fn canal_is_independent_of_soft_tissue_margins_and_other_shafts() {
        let dims = [512, 48, 48];
        let affine = [
            [1., 0., 0., 0.],
            [0., 1., 0., 0.],
            [0., 0., 1., 0.],
            [0., 0., 0., 1.],
        ];
        let extract = |horizontal: bool, vertical: bool, crop: Option<CropBox>| {
            let mut voxels = vec![30i16; dims.iter().product()];
            for z in 0..dims[2] {
                for y in 0..dims[1] {
                    for x in 0..dims[0] {
                        let r_yz = (y as i32 - 15).pow(2) + (z as i32 - 15).pow(2);
                        let r_xy = (x as i32 - 36).pow(2) + (y as i32 - 35).pow(2);
                        if horizontal && (20..=55).contains(&x) && (16..=49).contains(&r_yz)
                            || vertical && (19..=29).contains(&z) && (4..=16).contains(&r_xy)
                        {
                            voxels[(z * dims[1] + y) * dims[0] + x] = 1200;
                        }
                    }
                }
            }
            let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
            extract_dual_shell(&grid, 620., crop, false)
                .unwrap()
                .endosteum
        };
        let cropped = extract(
            true,
            false,
            Some(CropBox {
                min: [15, 0, 0],
                max: [60, 47, 47],
            }),
        );
        let horizontal = extract(true, false, None);
        assert!(!cropped.indices.is_empty());
        assert_eq!(horizontal.positions, cropped.positions);
        assert_eq!(horizontal.indices, cropped.indices);

        let vertical = extract(false, true, None);
        let both = extract(true, true, None);
        assert!(!vertical.indices.is_empty());
        assert_eq!(
            both.indices.len(),
            horizontal.indices.len() + vertical.indices.len()
        );
        assert!(both.audit_topology().watertight);
        assert!(
            (both.signed_volume_mm3()
                - horizontal.signed_volume_mm3()
                - vertical.signed_volume_mm3())
            .abs()
                < 1e-5
        );
    }
}
