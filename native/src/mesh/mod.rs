//! Deterministic 3D surgical mesh kernel shared identically by the desktop native engine (`veacom-core`) and the
//! browser WebAssembly engine (`veacom-web-engine`).
//!
//! Covers streaming dual-shell cortical extraction (periosteum + endosteum), bounded Taubin smoothing,
//! topology-preserving QEM decimation, 8-bin SAH BVH exact signed-distance queries, exact 3D plane-split with
//! watertight annular capping, medullary canal centerline + 3D inscribed radius extraction, and sanitized STL export.

pub mod bvh;
pub mod centerline;
pub mod extract;
pub mod service;
pub mod smooth_decimate;
pub mod split;
pub mod stl;

use crate::mesh::bvh::MeshBvh;
use crate::model::{PixelBuffer, SourceSeries};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fmt;

/// Magic header for compact little-endian `TriMesh` binary transport buffers.
pub const MESH_MAGIC: &[u8; 4] = b"VMSH";
/// Current `VMSH` binary layout version.
pub const MESH_FORMAT_VERSION: u32 = 1;
/// Hard ceiling for a single decoded mesh (4M triangles) to protect both native and browser memory.
pub const MAX_MESH_TRIANGLES: usize = 4_000_000;
/// Hard ceiling for a single decoded mesh (2M vertices).
pub const MAX_MESH_VERTICES: usize = 2_000_000;
/// Default memory budget for cached surgical meshes and BVHs in `SurgicalMeshStore` (160 MiB).
pub const DEFAULT_MAX_STORE_BYTES: usize = 160 * 1024 * 1024;

/// Failure returned by surgical mesh operations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MeshError {
    /// Caller supplied invalid geometry, dimensions, bounds, or parameters (HTTP 400 equivalent).
    Invalid(String),
    /// Valid input did not yield a valid surgical surface or centerline (HTTP 422 equivalent).
    Failed(String),
    /// Requested cached surgical mesh handle does not exist or was released (HTTP 404 equivalent).
    NotFound(String),
}

impl fmt::Display for MeshError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(msg) | Self::Failed(msg) | Self::NotFound(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for MeshError {}

/// Indexed 3D triangle mesh in DICOM LPS patient millimetres (counter-clockwise outward winding).
#[derive(Clone, Debug, Default)]
pub struct TriMesh {
    pub positions: Vec<[f32; 3]>,
    pub indices: Vec<[u32; 3]>,
}

/// Topological, manifoldness, and volumetric audit of a triangle mesh.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopologyAudit {
    pub vertex_count: usize,
    pub triangle_count: usize,
    pub nan_vertices: usize,
    pub degenerate_triangles: usize,
    pub open_edges: usize,
    pub non_manifold_edges: usize,
    pub signed_volume_mm3: f64,
    pub watertight: bool,
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
}

impl TriMesh {
    /// Releases unused vector slack so `allocated_bytes()` reflects tight retained geometry memory.
    pub fn shrink_to_fit(&mut self) {
        self.positions.shrink_to_fit();
        self.indices.shrink_to_fit();
    }

    /// Heap bytes occupied by the vertex and triangle arrays.
    pub fn allocated_bytes(&self) -> usize {
        self.positions.capacity() * size_of::<[f32; 3]>()
            + self.indices.capacity() * size_of::<[u32; 3]>()
    }

    /// Exact signed enclosed volume in cubic millimetres (`> 0` for outward CCW closed surfaces).
    pub fn signed_volume_mm3(&self) -> f64 {
        let mut sum6 = 0.0f64;
        for &[ia, ib, ic] in &self.indices {
            let Some(&a) = self.positions.get(ia as usize) else {
                continue;
            };
            let Some(&b) = self.positions.get(ib as usize) else {
                continue;
            };
            let Some(&c) = self.positions.get(ic as usize) else {
                continue;
            };
            let (ax, ay, az) = (a[0] as f64, a[1] as f64, a[2] as f64);
            let (bx, by, bz) = (b[0] as f64, b[1] as f64, b[2] as f64);
            let (cx, cy, cz) = (c[0] as f64, c[1] as f64, c[2] as f64);
            sum6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
        }
        sum6 / 6.0
    }

    /// Axis-aligned bounding box of referenced vertices (or `[0,0,0]` for an empty mesh).
    pub fn bounds(&self) -> ([f32; 3], [f32; 3]) {
        if self.positions.is_empty() {
            return ([0.0; 3], [0.0; 3]);
        }
        let mut lo = [f32::INFINITY; 3];
        let mut hi = [f32::NEG_INFINITY; 3];
        for p in &self.positions {
            if !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite() {
                continue;
            }
            for a in 0..3 {
                if p[a] < lo[a] {
                    lo[a] = p[a];
                }
                if p[a] > hi[a] {
                    hi[a] = p[a];
                }
            }
        }
        if !lo[0].is_finite() {
            ([0.0; 3], [0.0; 3])
        } else {
            (lo, hi)
        }
    }

    /// Audits manifoldness, open edges, duplicate directed half-edges, NaNs, coincident/collinear zero-area faces,
    /// and signed volume (matching `tools/bench-surgical-3d.mjs` `auditSurfaceTopology`).
    pub fn audit_topology(&self) -> TopologyAudit {
        let vertex_count = self.positions.len();
        let triangle_count = self.indices.len();
        let mut nan_vertices = 0usize;
        for p in &self.positions {
            if !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite() {
                nan_vertices += 1;
            }
        }
        let mut undirected: HashMap<(u32, u32), u32> =
            HashMap::with_capacity(triangle_count * 3 / 2);
        let mut directed: HashSet<(u32, u32)> = HashSet::with_capacity(triangle_count * 3);
        let mut duplicate_directed = 0usize;
        let mut degenerate_triangles = 0usize;
        let mut signed_vol6 = 0.0f64;

        for &[ia, ib, ic] in &self.indices {
            if ia == ib
                || ib == ic
                || ic == ia
                || ia as usize >= vertex_count
                || ib as usize >= vertex_count
                || ic as usize >= vertex_count
            {
                degenerate_triangles += 1;
                continue;
            }
            let a = self.positions[ia as usize];
            let b = self.positions[ib as usize];
            let c = self.positions[ic as usize];
            let (ax, ay, az) = (a[0] as f64, a[1] as f64, a[2] as f64);
            let (bx, by, bz) = (b[0] as f64, b[1] as f64, b[2] as f64);
            let (cx, cy, cz) = (c[0] as f64, c[1] as f64, c[2] as f64);
            let (e1x, e1y, e1z) = (bx - ax, by - ay, bz - az);
            let (e2x, e2y, e2z) = (cx - ax, cy - ay, cz - az);
            let (e3x, e3y, e3z) = (cx - bx, cy - by, cz - bz);
            let l1 = e1x * e1x + e1y * e1y + e1z * e1z;
            let l2 = e2x * e2x + e2y * e2y + e2z * e2z;
            let l3 = e3x * e3x + e3y * e3y + e3z * e3z;
            let nx = e1y * e2z - e1z * e2y;
            let ny = e1z * e2x - e1x * e2z;
            let nz = e1x * e2y - e1y * e2x;
            let area_sq4 = nx * nx + ny * ny + nz * nz;
            let max_edge_prod_sq = (l1 * l2).max(l1 * l3).max(l2 * l3);
            if l1 <= 1e-24 || l2 <= 1e-24 || l3 <= 1e-24 || area_sq4 <= 1e-20 * max_edge_prod_sq {
                degenerate_triangles += 1;
            }
            signed_vol6 +=
                ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
            for (u, v) in [(ia, ib), (ib, ic), (ic, ia)] {
                if !directed.insert((u, v)) {
                    duplicate_directed += 1;
                }
                let key = if u < v { (u, v) } else { (v, u) };
                *undirected.entry(key).or_insert(0) += 1;
            }
        }

        let mut open_edges = 0usize;
        let mut non_manifold = 0usize;
        for &count in undirected.values() {
            if count == 1 {
                open_edges += 1;
            } else if count > 2 {
                non_manifold += 1;
            }
        }
        let non_manifold_edges = non_manifold + duplicate_directed;
        let (bounds_min, bounds_max) = self.bounds();
        TopologyAudit {
            vertex_count,
            triangle_count,
            nan_vertices,
            degenerate_triangles,
            open_edges,
            non_manifold_edges,
            signed_volume_mm3: signed_vol6 / 6.0,
            watertight: triangle_count > 0
                && open_edges == 0
                && non_manifold_edges == 0
                && nan_vertices == 0
                && degenerate_triangles == 0,
            bounds_min,
            bounds_max,
        }
    }

    /// Encodes the mesh into compact little-endian `VMSH` binary format (16-byte header + xyz f32 + abc u32).
    pub fn to_bytes(&self) -> Result<Vec<u8>, MeshError> {
        let v_len = self.positions.len();
        let t_len = self.indices.len();
        if v_len > MAX_MESH_VERTICES || t_len > MAX_MESH_TRIANGLES {
            return Err(MeshError::Invalid(
                "Mesh exceeds binary transport size ceiling".into(),
            ));
        }
        let total = 16usize
            .checked_add(v_len * 12)
            .and_then(|n| n.checked_add(t_len * 12))
            .ok_or_else(|| MeshError::Invalid("Mesh binary buffer size overflow".into()))?;
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(MESH_MAGIC);
        out.extend_from_slice(&MESH_FORMAT_VERSION.to_le_bytes());
        out.extend_from_slice(&(v_len as u32).to_le_bytes());
        out.extend_from_slice(&(t_len as u32).to_le_bytes());
        for p in &self.positions {
            out.extend_from_slice(&p[0].to_le_bytes());
            out.extend_from_slice(&p[1].to_le_bytes());
            out.extend_from_slice(&p[2].to_le_bytes());
        }
        for tri in &self.indices {
            out.extend_from_slice(&tri[0].to_le_bytes());
            out.extend_from_slice(&tri[1].to_le_bytes());
            out.extend_from_slice(&tri[2].to_le_bytes());
        }
        Ok(out)
    }

    /// Decodes a `VMSH` binary buffer with strict length, finiteness, and index-range checks.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, MeshError> {
        if bytes.len() < 16 || &bytes[0..4] != MESH_MAGIC {
            return Err(MeshError::Invalid("Invalid VMSH binary header".into()));
        }
        let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        if version != MESH_FORMAT_VERSION {
            return Err(MeshError::Invalid(format!(
                "Unsupported VMSH version {version}"
            )));
        }
        let v_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
        let t_len = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
        if v_len > MAX_MESH_VERTICES || t_len > MAX_MESH_TRIANGLES {
            return Err(MeshError::Invalid(
                "VMSH mesh exceeds vertex or triangle limit".into(),
            ));
        }
        let expected = 16usize
            .checked_add(v_len * 12)
            .and_then(|n| n.checked_add(t_len * 12))
            .ok_or_else(|| MeshError::Invalid("VMSH byte length overflow".into()))?;
        if bytes.len() != expected {
            return Err(MeshError::Invalid(format!(
                "VMSH byte length mismatch: expected {expected}, got {}",
                bytes.len()
            )));
        }
        let mut positions = Vec::with_capacity(v_len);
        let mut cursor = 16usize;
        for _ in 0..v_len {
            let x = f32::from_le_bytes(bytes[cursor..cursor + 4].try_into().unwrap());
            let y = f32::from_le_bytes(bytes[cursor + 4..cursor + 8].try_into().unwrap());
            let z = f32::from_le_bytes(bytes[cursor + 8..cursor + 12].try_into().unwrap());
            if !x.is_finite() || !y.is_finite() || !z.is_finite() {
                return Err(MeshError::Invalid(
                    "VMSH vertex contains non-finite coordinates".into(),
                ));
            }
            positions.push([x, y, z]);
            cursor += 12;
        }
        let mut indices = Vec::with_capacity(t_len);
        for _ in 0..t_len {
            let a = u32::from_le_bytes(bytes[cursor..cursor + 4].try_into().unwrap());
            let b = u32::from_le_bytes(bytes[cursor + 4..cursor + 8].try_into().unwrap());
            let c = u32::from_le_bytes(bytes[cursor + 8..cursor + 12].try_into().unwrap());
            if a as usize >= v_len || b as usize >= v_len || c as usize >= v_len {
                return Err(MeshError::Invalid(
                    "VMSH triangle index out of bounds".into(),
                ));
            }
            indices.push([a, b, c]);
            cursor += 12;
        }
        Ok(Self { positions, indices })
    }
}

/// Packs multiple `TriMesh` payloads into one binary buffer (`u32 count` followed by `[u32 byteLen, bytes...]*`)
/// so multi-shell extraction or plane-split replies transfer in a single binary message with zero JSON float arrays.
pub fn encode_mesh_bundle(meshes: &[&TriMesh]) -> Result<Vec<u8>, MeshError> {
    let encoded: Vec<Vec<u8>> = meshes
        .iter()
        .map(|m| m.to_bytes())
        .collect::<Result<_, _>>()?;
    let total = 4usize + encoded.iter().map(|b| 4 + b.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&(encoded.len() as u32).to_le_bytes());
    for bytes in encoded {
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}

/// Zero-copy borrowed voxel sample backing for `VolumeGrid`.
#[derive(Clone, Copy)]
pub enum VolumeSamples<'a> {
    I16(&'a [i16]),
    U16(&'a [u16]),
    U8(&'a [u8]),
    F32(&'a [f32]),
    F64(&'a [f64]),
}

impl VolumeSamples<'_> {
    pub fn len(&self) -> usize {
        match self {
            Self::I16(s) => s.len(),
            Self::U16(s) => s.len(),
            Self::U8(s) => s.len(),
            Self::F32(s) => s.len(),
            Self::F64(s) => s.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Per-slice DICOM pixel padding mask in decoded modality units (mirrors `PixelBuffer::is_padding`).
#[derive(Clone, Copy, Debug, Default)]
pub struct FramePadding {
    pub range: Option<[f64; 2]>,
    pub is_nan: bool,
}

/// Zero-copy view of a 3D DICOM volume grid (`z`-major, `x`-fastest: index `z * nx * ny + y * nx + x`).
pub struct VolumeGrid<'a> {
    pub dims: [usize; 3],
    pub affine: [[f64; 4]; 4],
    pub samples: VolumeSamples<'a>,
    frame_padding: Option<Vec<FramePadding>>,
    plane_stride: usize,
    row_stride: usize,
}

impl<'a> VolumeGrid<'a> {
    pub fn new(
        dims: [usize; 3],
        affine: [[f64; 4]; 4],
        samples: VolumeSamples<'a>,
    ) -> Result<Self, MeshError> {
        let [nx, ny, nz] = dims;
        let expected = nx
            .checked_mul(ny)
            .and_then(|v| v.checked_mul(nz))
            .ok_or_else(|| MeshError::Invalid("Volume dimensions overflow".into()))?;
        if expected == 0 || samples.len() != expected {
            return Err(MeshError::Invalid(format!(
                "Volume voxel count mismatch: expected {expected}, got {}",
                samples.len()
            )));
        }
        Ok(Self {
            dims,
            affine,
            samples,
            frame_padding: None,
            plane_stride: nx * ny,
            row_stride: nx,
        })
    }

    /// Attaches a per-slice padding mask (`len == dims[2]`) or a uniform range to exclude DICOM padding voxels.
    pub fn with_uniform_padding(mut self, range: Option<[f64; 2]>) -> Self {
        if let Some([a, b]) = range {
            let ordered = [a.min(b), a.max(b)];
            self.frame_padding = Some(vec![
                FramePadding {
                    range: Some(ordered),
                    is_nan: false,
                };
                self.dims[2]
            ]);
        }
        self
    }

    /// Validates that a DICOM `SourceSeries` is eligible for 3D surgical mesh reconstruction.
    pub fn validate_source(source: &SourceSeries) -> Result<(), MeshError> {
        let info = &source.info;
        if info.modality != "CT" || info.value_unit != "HU" {
            return Err(MeshError::Invalid(
                "Surgical mesh extraction requires a CT series calibrated in Hounsfield units (HU)"
                    .into(),
            ));
        }
        if !info.can_reconstruct
            || !info.spacing_known
            || !info.orientation_known
            || info.components != 1
            || info.dimensions.iter().any(|&n| n < 2)
        {
            return Err(MeshError::Invalid(
                "3D surgical mesh extraction requires a reconstructable single-component volume with known spacing and orientation".into(),
            ));
        }
        if !info.direction.iter().all(|v| v.is_finite())
            || !info.origin.iter().all(|v| v.is_finite())
            || !info.spacing.iter().all(|v| v.is_finite() && *v > 0.0)
        {
            return Err(MeshError::Invalid(
                "Series geometry (direction, spacing, origin) is invalid".into(),
            ));
        }
        Ok(())
    }

    /// Borrows a decoded `veacom_core` series volume directly with zero voxel copy, preserving DICOM padding masks
    /// and enforcing the importer's `can_reconstruct` decision.
    pub fn from_series_pixels(
        pixels: &'a PixelBuffer,
        source: &SourceSeries,
    ) -> Result<Self, MeshError> {
        Self::validate_source(source)?;
        let info = &source.info;
        let d = info.direction;
        let s = info.spacing;
        let o = info.origin;
        let affine = [
            [d[0] * s[0], d[1] * s[1], d[2] * s[2], o[0]],
            [d[3] * s[0], d[4] * s[1], d[5] * s[2], o[1]],
            [d[6] * s[0], d[7] * s[1], d[8] * s[2], o[2]],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let single = matches!(pixels, PixelBuffer::F32(_));
        let mut any_padding = false;
        let frame_padding: Vec<FramePadding> = (0..info.dimensions[2])
            .map(|frame| {
                let meta = source.frames.get(frame).map(|f| &f.metadata);
                let is_nan = meta.is_some_and(|m| m.padding_is_nan);
                let range = meta
                    .and_then(|m| m.padding_range)
                    .or(info.padding_range)
                    .map(|r| {
                        let [a, b] = if single {
                            r.map(|n| f64::from(n as f32))
                        } else {
                            r
                        };
                        [a.min(b), a.max(b)]
                    });
                if is_nan || range.is_some() {
                    any_padding = true;
                }
                FramePadding { range, is_nan }
            })
            .collect();
        let samples = match pixels {
            PixelBuffer::I16(v) => VolumeSamples::I16(v),
            PixelBuffer::U16(v) => VolumeSamples::U16(v),
            PixelBuffer::U8(v) => VolumeSamples::U8(v),
            PixelBuffer::F32(v) => VolumeSamples::F32(v),
            PixelBuffer::F64(v) => VolumeSamples::F64(v),
        };
        let mut grid = Self::new(info.dimensions, affine, samples)?;
        if any_padding {
            grid.frame_padding = Some(frame_padding);
        }
        Ok(grid)
    }

    #[inline]
    pub fn sample_f32(&self, x: usize, y: usize, z: usize) -> f32 {
        let idx = z * self.plane_stride + y * self.row_stride + x;
        match self.samples {
            VolumeSamples::I16(s) => s[idx] as f32,
            VolumeSamples::U16(s) => s[idx] as f32,
            VolumeSamples::U8(s) => s[idx] as f32,
            VolumeSamples::F32(s) => s[idx],
            VolumeSamples::F64(s) => s[idx] as f32,
        }
    }

    /// Samples voxel `(x, y, z)` in modality units, returning `None` for non-finite values or DICOM pixel padding.
    #[inline]
    pub fn sample_valid_f32(&self, x: usize, y: usize, z: usize) -> Option<f32> {
        let idx = z * self.plane_stride + y * self.row_stride + x;
        let val_f64 = match self.samples {
            VolumeSamples::I16(s) => f64::from(s[idx]),
            VolumeSamples::U16(s) => f64::from(s[idx]),
            VolumeSamples::U8(s) => f64::from(s[idx]),
            VolumeSamples::F32(s) => f64::from(s[idx]),
            VolumeSamples::F64(s) => s[idx],
        };
        if !val_f64.is_finite() {
            return None;
        }
        if let Some(ref pads) = self.frame_padding
            && let Some(fp) = pads.get(z)
            && let Some([lo, hi]) = fp.range
            && val_f64 >= lo
            && val_f64 <= hi
        {
            return None;
        }
        Some(val_f64 as f32)
    }
}

/// Cached surgical mesh plus lazily built or prebuilt SAH BVH held inside the engine.
pub struct CachedMesh {
    pub mesh: TriMesh,
    pub bvh: Option<MeshBvh>,
    pub series_id: Option<String>,
    pub last_used: u64,
}

impl CachedMesh {
    pub fn allocated_bytes(&self) -> usize {
        self.mesh.allocated_bytes() + self.bvh.as_ref().map_or(0, MeshBvh::allocated_bytes)
    }
}

/// Bounded in-engine store of extracted/split surgical meshes and their BVHs.
/// Evicts least-recently-used handles when total bytes exceed `max_bytes` and drops all entries for a series on close.
pub struct SurgicalMeshStore {
    next_id: u64,
    clock: u64,
    max_bytes: usize,
    entries: HashMap<u64, CachedMesh>,
}

impl Default for SurgicalMeshStore {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_STORE_BYTES)
    }
}

impl SurgicalMeshStore {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            next_id: 1,
            clock: 0,
            max_bytes,
            entries: HashMap::new(),
        }
    }

    pub fn allocated_bytes(&self) -> usize {
        self.entries.values().map(CachedMesh::allocated_bytes).sum()
    }

    pub fn handle_count(&self) -> usize {
        self.entries.len()
    }

    /// Atomically reserves space for a sibling set of meshes/BVHs under `max_bytes` so siblings can never evict one
    /// another and `allocated_bytes()` never exceeds `max_bytes`. Fails without modifying the store if the batch
    /// alone exceeds `max_bytes`.
    pub fn insert_batch(
        &mut self,
        mut items: Vec<(TriMesh, Option<MeshBvh>, Option<String>)>,
    ) -> Result<Vec<u64>, MeshError> {
        let mut total_incoming = 0usize;
        for (mesh, bvh, _) in &mut items {
            mesh.shrink_to_fit();
            let item_bytes =
                mesh.allocated_bytes() + bvh.as_ref().map_or(0, MeshBvh::allocated_bytes);
            total_incoming = total_incoming.saturating_add(item_bytes);
        }
        if total_incoming > self.max_bytes {
            return Err(MeshError::Failed(format!(
                "Surgical mesh batch ({:.2} MiB) exceeds the {:.2} MiB mesh cache limit; crop the ROI or decimate",
                total_incoming as f64 / (1024.0 * 1024.0),
                self.max_bytes as f64 / (1024.0 * 1024.0),
            )));
        }
        self.evict_to_fit(total_incoming);
        let mut ids = Vec::with_capacity(items.len());
        for (mesh, bvh, series_id) in items {
            let id = self.next_id;
            self.next_id += 1;
            self.clock += 1;
            self.entries.insert(
                id,
                CachedMesh {
                    mesh,
                    bvh,
                    series_id,
                    last_used: self.clock,
                },
            );
            ids.push(id);
        }
        Ok(ids)
    }

    pub fn insert(
        &mut self,
        mesh: TriMesh,
        bvh: Option<MeshBvh>,
        series_id: Option<String>,
    ) -> Result<u64, MeshError> {
        let ids = self.insert_batch(vec![(mesh, bvh, series_id)])?;
        Ok(ids[0])
    }

    pub fn get(&mut self, handle: u64) -> Result<&CachedMesh, MeshError> {
        self.clock += 1;
        let now = self.clock;
        let entry = self.entries.get_mut(&handle).ok_or_else(|| {
            MeshError::NotFound(format!("Surgical mesh handle {handle} not found"))
        })?;
        entry.last_used = now;
        Ok(entry)
    }

    /// Ensures the handle has a built `MeshBvh` (building it once on first SDF/centerline query) and returns both.
    /// Rejects without evicting other entries if `mesh + bvh` cannot fit within `max_bytes`.
    pub fn get_with_bvh(&mut self, handle: u64) -> Result<(&TriMesh, &MeshBvh), MeshError> {
        let needs_bvh = self
            .entries
            .get(&handle)
            .ok_or_else(|| MeshError::NotFound(format!("Surgical mesh handle {handle} not found")))?
            .bvh
            .is_none();
        if needs_bvh {
            let (bvh, mesh_bytes) = {
                let entry = self.entries.get(&handle).ok_or_else(|| {
                    MeshError::NotFound(format!("Surgical mesh handle {handle} not found"))
                })?;
                (MeshBvh::build(&entry.mesh), entry.mesh.allocated_bytes())
            };
            let bvh_bytes = bvh.allocated_bytes();
            if mesh_bytes.saturating_add(bvh_bytes) > self.max_bytes {
                return Err(MeshError::Failed(format!(
                    "Surgical mesh plus BVH ({:.2} MiB) exceeds the {:.2} MiB mesh cache limit; decimate before querying",
                    (mesh_bytes.saturating_add(bvh_bytes)) as f64 / (1024.0 * 1024.0),
                    self.max_bytes as f64 / (1024.0 * 1024.0),
                )));
            }
            self.evict_to_fit_except(bvh_bytes, handle);
            if let Some(entry) = self.entries.get_mut(&handle) {
                entry.bvh = Some(bvh);
            }
        }
        self.clock += 1;
        let now = self.clock;
        let entry = self.entries.get_mut(&handle).ok_or_else(|| {
            MeshError::NotFound(format!("Surgical mesh handle {handle} not found"))
        })?;
        entry.last_used = now;
        let bvh = entry
            .bvh
            .as_ref()
            .ok_or_else(|| MeshError::Failed("Mesh BVH missing after build".into()))?;
        Ok((&entry.mesh, bvh))
    }

    pub fn release(&mut self, handle: u64) -> bool {
        self.entries.remove(&handle).is_some()
    }

    pub fn release_series(&mut self, series_ids: &[String]) -> usize {
        if series_ids.is_empty() {
            return 0;
        }
        let before = self.entries.len();
        self.entries.retain(|_, entry| {
            entry
                .series_id
                .as_ref()
                .is_none_or(|sid| !series_ids.contains(sid))
        });
        before - self.entries.len()
    }

    pub fn clear(&mut self) -> usize {
        let count = self.entries.len();
        self.entries.clear();
        self.entries.shrink_to_fit();
        count
    }

    fn evict_to_fit(&mut self, needed_bytes: usize) {
        self.evict_to_fit_except(needed_bytes, 0);
    }

    fn evict_to_fit_except(&mut self, needed_bytes: usize, keep_handle: u64) {
        while self.allocated_bytes().saturating_add(needed_bytes) > self.max_bytes {
            let victim = self
                .entries
                .iter()
                .filter(|&(&id, _)| id != keep_handle)
                .min_by_key(|(_, e)| e.last_used)
                .map(|(&id, _)| id);
            let Some(id) = victim else {
                break;
            };
            self.entries.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::bvh::MeshBvh;
    use crate::mesh::centerline::extract_canal_centerline;
    use crate::mesh::extract::{CropBox, extract_dual_shell, marching_tetrahedra_zyx};
    use crate::mesh::smooth_decimate::{decimate_qem, taubin_smooth};
    use crate::mesh::split::split_mesh_by_plane;
    use crate::mesh::stl::{SANITIZED_STL_HEADER, encode_sanitized_stl};

    /// Analytical bent hollow bone cylinder (`outer_r = 12 mm`, `inner_r = 6 mm`, 12° mid-shaft bend) with 2x2x2
    /// supersampled CT HU values (`1200` cortex, `30` marrow, `50` soft tissue) for exact ground-truth tests.
    fn make_bent_hollow_bone_volume(
        bend_deg: f64,
    ) -> (Vec<i16>, [usize; 3], [[f64; 4]; 4], f64, f64) {
        let dims = [44usize, 44, 120];
        let origin = [-22.0, -22.0, 0.0];
        let affine = [
            [1.0, 0.0, 0.0, origin[0]],
            [0.0, 1.0, 0.0, origin[1]],
            [0.0, 0.0, 1.0, origin[2]],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let outer_r = 12.0f64;
        let inner_r = 6.0f64;
        let tan_b = (bend_deg * std::f64::consts::PI / 180.0).tan();
        let center_at_z = |z: f64| -> (f64, f64) {
            if z <= 60.0 {
                (0.0, 0.0)
            } else {
                ((z - 60.0) * tan_b, 0.0)
            }
        };
        let cos_b = (bend_deg * std::f64::consts::PI / 180.0).cos();
        let sample_hu = |x: f64, y: f64, z: f64| -> f64 {
            if !(10.0..=110.0).contains(&z) {
                return 50.0;
            }
            let (cx, cy) = center_at_z(z);
            let dx = x - cx;
            let dy = y - cy;
            // Perpendicular distance to the bent cylinder axis above z = 60 scales dx by cos(bend).
            let r = if z <= 60.0 {
                (dx * dx + dy * dy).sqrt()
            } else {
                ((dx * cos_b).powi(2) + dy * dy).sqrt()
            };
            if r <= outer_r {
                if r < inner_r { 30.0 } else { 1200.0 }
            } else {
                50.0
            }
        };

        let mut voxels = vec![50i16; dims[0] * dims[1] * dims[2]];
        let offsets = [-0.25, 0.25];
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let wx = origin[0] + x as f64;
                    let wy = origin[1] + y as f64;
                    let wz = origin[2] + z as f64;
                    let mut sum = 0.0;
                    for &dz in &offsets {
                        for &dy in &offsets {
                            for &dx in &offsets {
                                sum += sample_hu(wx + dx, wy + dy, wz + dz);
                            }
                        }
                    }
                    voxels[z * dims[0] * dims[1] + y * dims[0] + x] = (sum / 8.0).round() as i16;
                }
            }
        }
        (voxels, dims, affine, outer_r, inner_r)
    }

    #[test]
    fn dual_shell_extraction_is_watertight_accurate_and_handles_mirrored_affine() {
        let (voxels, dims, affine, outer_r, inner_r) = make_bent_hollow_bone_volume(0.0);
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let extracted = extract_dual_shell(&grid, 625.0, None, true).unwrap();

        let peri_topo = extracted.periosteum.audit_topology();
        let endo_topo = extracted.endosteum.audit_topology();
        let cort_topo = extracted.cortex.audit_topology();
        assert!(
            peri_topo.watertight,
            "periosteum must be watertight: {peri_topo:?}"
        );
        assert!(
            endo_topo.watertight,
            "endosteum must be watertight: {endo_topo:?}"
        );
        assert!(
            cort_topo.watertight,
            "cortex must be watertight: {cort_topo:?}"
        );
        assert_eq!(peri_topo.degenerate_triangles, 0);
        assert_eq!(endo_topo.degenerate_triangles, 0);
        assert_eq!(cort_topo.degenerate_triangles, 0);

        // Analytical volumes of cylinder height 100 mm:
        let exp_outer = std::f64::consts::PI * outer_r * outer_r * 100.0;
        let exp_inner = std::f64::consts::PI * inner_r * inner_r * 100.0;
        let exp_cortex = exp_outer - exp_inner;
        let rel = |got: f64, want: f64| (got - want).abs() / want;
        assert!(
            rel(peri_topo.signed_volume_mm3, exp_outer) < 0.015,
            "periosteum volume {} vs expected {}",
            peri_topo.signed_volume_mm3,
            exp_outer
        );
        assert!(
            rel(endo_topo.signed_volume_mm3, exp_inner) < 0.015,
            "endosteum volume {} vs expected {}",
            endo_topo.signed_volume_mm3,
            exp_inner
        );
        assert!(
            rel(cort_topo.signed_volume_mm3, exp_cortex) < 0.015,
            "cortex volume {} vs expected {}",
            cort_topo.signed_volume_mm3,
            exp_cortex
        );

        // Sub-voxel radial Hausdorff accuracy on diaphysis z in [20, 100]: <= 0.5 mm (0.5 * voxel_diag).
        let max_radial_err = |mesh: &TriMesh, target_r: f64| -> f64 {
            let mut max_e = 0.0f64;
            for p in &mesh.positions {
                if p[2] >= 20.0 && p[2] <= 100.0 {
                    let r = ((p[0] as f64).powi(2) + (p[1] as f64).powi(2)).sqrt();
                    let e = (r - target_r).abs();
                    if e > max_e {
                        max_e = e;
                    }
                }
            }
            max_e
        };
        assert!(max_radial_err(&extracted.periosteum, outer_r) <= 0.5);
        assert!(max_radial_err(&extracted.endosteum, inner_r) <= 0.5);

        // Mirrored affine (negative determinant) keeps positive outward signed volume and watertightness.
        let mut mirrored = affine;
        mirrored[0][0] = -1.0;
        mirrored[0][3] = 22.0;
        let m_grid = VolumeGrid::new(dims, mirrored, VolumeSamples::I16(&voxels)).unwrap();
        let crop = CropBox {
            min: [4, 4, 20],
            max: [39, 39, 99],
        };
        let m_ext = extract_dual_shell(&m_grid, 625.0, Some(crop), false).unwrap();
        let m_topo = m_ext.periosteum.audit_topology();
        assert!(m_topo.watertight);
        assert!(m_topo.signed_volume_mm3 > 30_000.0);
    }

    #[test]
    fn taubin_smooth_and_qem_decimate_preserve_watertightness_and_volume() {
        let (voxels, dims, affine, _, _) = make_bent_hollow_bone_volume(0.0);
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let mut peri = extract_dual_shell(&grid, 625.0, None, false)
            .unwrap()
            .periosteum;
        let orig_vol = peri.signed_volume_mm3();
        let orig_tris = peri.indices.len();
        assert!(orig_tris > 20_000);

        taubin_smooth(&mut peri, 10, 0.5, -0.53, 0.35).unwrap();
        let smooth_topo = peri.audit_topology();
        assert!(
            smooth_topo.watertight,
            "smoothed mesh must stay watertight: {smooth_topo:?}"
        );
        assert!(
            (smooth_topo.signed_volume_mm3 - orig_vol).abs() / orig_vol < 0.01,
            "bounded Taubin smooth must not shrink volume"
        );

        let target = orig_tris / 3;
        let decimated = decimate_qem(&peri, target, None).unwrap();
        let dec_topo = decimated.audit_topology();
        assert!(
            dec_topo.watertight,
            "decimated mesh must stay watertight: {dec_topo:?}"
        );
        assert_eq!(dec_topo.degenerate_triangles, 0);
        assert!(
            decimated.indices.len() <= target + 4,
            "expected <= {}, got {}",
            target + 4,
            decimated.indices.len()
        );
        assert!(
            (dec_topo.signed_volume_mm3 - orig_vol).abs() / orig_vol < 0.015,
            "QEM decimation volume drift too high: {} vs {}",
            dec_topo.signed_volume_mm3,
            orig_vol
        );
    }

    #[test]
    fn exact_plane_split_caps_hollow_bone_annulus_watertightly_and_conserves_volume() {
        let (voxels, dims, affine, _, _) = make_bent_hollow_bone_volume(10.0);
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let cortex = extract_dual_shell(&grid, 625.0, None, true).unwrap().cortex;
        let orig_vol = cortex.signed_volume_mm3();

        // Test both transverse and 37-degree oblique cuts through the hollow cortical tube (annular cross-section!).
        for normal in [[0.0, 0.0, 1.0], [0.35, -0.49, 0.798]] {
            let split = split_mesh_by_plane(&cortex, [0.0, 0.0, 58.0], normal).unwrap();
            assert_eq!(
                split.cut_loop_count, 2,
                "Hollow cortical tube cut must detect outer + inner canal loops"
            );
            let pos_topo = split.positive.audit_topology();
            let neg_topo = split.negative.audit_topology();
            assert!(
                pos_topo.watertight,
                "positive half must be watertight: {pos_topo:?}"
            );
            assert!(
                neg_topo.watertight,
                "negative half must be watertight: {neg_topo:?}"
            );
            assert!(pos_topo.signed_volume_mm3 > 5_000.0);
            assert!(neg_topo.signed_volume_mm3 > 5_000.0);
            let vol_sum = pos_topo.signed_volume_mm3 + neg_topo.signed_volume_mm3;
            let rel_err = (vol_sum - orig_vol).abs() / orig_vol;
            assert!(
                rel_err < 0.001,
                "Bench 1 split volume conservation failed: rel_err={rel_err} ({vol_sum} vs {orig_vol})"
            );
        }
    }

    #[test]
    fn bvh_sdf_and_bent_canal_centerline_match_analytical_ground_truth() {
        let (voxels, dims, affine, _, inner_r) = make_bent_hollow_bone_volume(12.0);
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let endo = extract_dual_shell(&grid, 625.0, None, false)
            .unwrap()
            .endosteum;
        let bvh = MeshBvh::build(&endo);
        assert!(bvh.node_count() > 100);

        // Inside straight lower segment at (0, 0, 35): signed_distance ~ -inner_r (-6 mm).
        let inside = bvh.signed_distance(&endo, [0.0, 0.0, 35.0]).unwrap();
        assert!(
            (inside.signed_distance - (-inner_r)).abs() < 0.35,
            "expected ~-{inner_r}, got {}",
            inside.signed_distance
        );
        // Outside at (15, 0, 35): signed_distance ~ +(15 - 6) = +9 mm.
        let outside = bvh.signed_distance(&endo, [15.0, 0.0, 35.0]).unwrap();
        assert!(
            (outside.signed_distance - (15.0 - inner_r)).abs() < 0.35,
            "expected ~+{}, got {}",
            15.0 - inner_r,
            outside.signed_distance
        );

        // Centerline & exact 3D inscribed radius along the 12-degree bent canal (Bench 1: <= 0.5 mm / <= 0.4 mm).
        let cl = extract_canal_centerline(&endo, &bvh, Some([0.0, 0.0, 1.0]), 2.0, 8.0).unwrap();
        assert!(cl.stations.len() >= 35);
        let tan_b = (12.0 * std::f64::consts::PI / 180.0).tan();
        let mut max_center_err = 0.0f64;
        let mut max_radius_err = 0.0f64;
        for st in &cl.stations {
            if st.s_mm < 20.0 || st.s_mm > 100.0 || (st.s_mm - 60.0).abs() < 6.0 {
                continue;
            }
            let exp_x = if st.s_mm <= 60.0 {
                0.0
            } else {
                (st.s_mm - 60.0) * tan_b
            };
            let c_err = ((st.point[0] - exp_x).powi(2) + st.point[1].powi(2)).sqrt();
            let r_err = (st.inscribed_radius_mm - inner_r).abs();
            if c_err > max_center_err {
                max_center_err = c_err;
            }
            if r_err > max_radius_err {
                max_radius_err = r_err;
            }
        }
        assert!(
            max_center_err <= 0.5,
            "centerline max error {max_center_err} mm > 0.5 mm"
        );
        assert!(
            max_radius_err <= 0.4,
            "inscribed radius max error {max_radius_err} mm > 0.4 mm"
        );
    }

    #[test]
    fn binary_codec_sanitized_stl_and_mesh_store_release_work_cleanly() {
        let mut field = vec![-1000.0f32; 16 * 16 * 16];
        for z in 4..12 {
            for y in 4..12 {
                for x in 4..12 {
                    field[z * 256 + y * 16 + x] = 1000.0;
                }
            }
        }
        let affine = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let mesh = marching_tetrahedra_zyx(&field, [16, 16, 16], affine, 0.0, -1000.0).unwrap();
        let topo = mesh.audit_topology();
        assert!(topo.watertight);

        let bytes = mesh.to_bytes().unwrap();
        let decoded = TriMesh::from_bytes(&bytes).unwrap();
        assert_eq!(decoded.positions, mesh.positions);
        assert_eq!(decoded.indices, mesh.indices);

        let stl = encode_sanitized_stl(&decoded).unwrap();
        assert_eq!(stl.len(), 84 + 50 * decoded.indices.len());
        assert_eq!(&stl[0..80], SANITIZED_STL_HEADER);

        let mut store = SurgicalMeshStore::default();
        let h = store
            .insert(decoded, None, Some("series-1".into()))
            .unwrap();
        assert!(store.allocated_bytes() > 0);
        let (_, bvh) = store.get_with_bvh(h).unwrap();
        assert!(bvh.node_count() > 0);
        assert_eq!(store.release_series(&["series-1".into()]), 1);
        assert_eq!(store.allocated_bytes(), 0);
        assert!(store.get(h).is_err());
    }

    #[test]
    fn disconnected_z_islands_and_cropped_dual_shell_stay_watertight() {
        // Two hollow spheres separated by 4 completely empty Z slices: exercises `StreamingMt` stale-slice clearing
        // across multi-slice gaps and sub-volume `CropBox` extraction.
        let dims = [32usize, 32, 48];
        let mut voxels = vec![-1000i16; dims[0] * dims[1] * dims[2]];
        let centers = [[16.0f64, 16.0, 12.0], [16.0, 16.0, 34.0]];
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let mut hu = 40i16;
                    for c in centers {
                        let r = ((x as f64 - c[0]).powi(2)
                            + (y as f64 - c[1]).powi(2)
                            + (z as f64 - c[2]).powi(2))
                        .sqrt();
                        if r < 4.2 {
                            hu = 30;
                        } else if r < 8.5 {
                            hu = 1200;
                        }
                    }
                    voxels[z * dims[0] * dims[1] + y * dims[0] + x] = hu;
                }
            }
        }
        let affine = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let crop = crate::mesh::extract::CropBox {
            min: [2, 2, 1],
            max: [29, 29, 46],
        };
        let ext = extract_dual_shell(&grid, 620.0, Some(crop), true).unwrap();
        assert!(ext.periosteum.audit_topology().watertight);
        assert!(ext.endosteum.audit_topology().watertight);
        assert!(ext.cortex.audit_topology().watertight);
    }

    /// Exact Möller 3D triangle-triangle intersection test for triangles with DISJOINT vertex indices.
    fn tris_intersect_disjoint(
        a0: [f64; 3],
        a1: [f64; 3],
        a2: [f64; 3],
        b0: [f64; 3],
        b1: [f64; 3],
        b2: [f64; 3],
    ) -> bool {
        let sub = |u: [f64; 3], v: [f64; 3]| [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
        let dot = |u: [f64; 3], v: [f64; 3]| u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
        let cross = |u: [f64; 3], v: [f64; 3]| {
            [
                u[1] * v[2] - u[2] * v[1],
                u[2] * v[0] - u[0] * v[2],
                u[0] * v[1] - u[1] * v[0],
            ]
        };
        let seg_hits_tri =
            |p0: [f64; 3], p1: [f64; 3], t0: [f64; 3], t1: [f64; 3], t2: [f64; 3]| {
                let dir = sub(p1, p0);
                let e1 = sub(t1, t0);
                let e2 = sub(t2, t0);
                let h = cross(dir, e2);
                let det = dot(e1, h);
                if det.abs() < 1e-12 {
                    return false;
                }
                let inv = 1.0 / det;
                let s = sub(p0, t0);
                let u = inv * dot(s, h);
                if !(-1e-9..=1.0 + 1e-9).contains(&u) {
                    return false;
                }
                let q = cross(s, e1);
                let v = inv * dot(dir, q);
                if v < -1e-9 || u + v > 1.0 + 1e-9 {
                    return false;
                }
                let t = inv * dot(e2, q);
                (1e-9..=1.0 - 1e-9).contains(&t)
            };
        seg_hits_tri(a0, a1, b0, b1, b2)
            || seg_hits_tri(a1, a2, b0, b1, b2)
            || seg_hits_tri(a2, a0, b0, b1, b2)
            || seg_hits_tri(b0, b1, a0, a1, a2)
            || seg_hits_tri(b1, b2, a0, a1, a2)
            || seg_hits_tri(b2, b0, a0, a1, a2)
    }

    fn count_disjoint_self_intersections(mesh: &TriMesh) -> usize {
        let cell = 2.0f64;
        let mut grid: HashMap<(i32, i32, i32), Vec<usize>> = HashMap::new();
        let mut boxes: Vec<([f64; 3], [f64; 3])> = Vec::with_capacity(mesh.indices.len());
        for (ti, &[ia, ib, ic]) in mesh.indices.iter().enumerate() {
            let p = [
                mesh.positions[ia as usize],
                mesh.positions[ib as usize],
                mesh.positions[ic as usize],
            ];
            let lo = [
                p[0][0].min(p[1][0]).min(p[2][0]) as f64,
                p[0][1].min(p[1][1]).min(p[2][1]) as f64,
                p[0][2].min(p[1][2]).min(p[2][2]) as f64,
            ];
            let hi = [
                p[0][0].max(p[1][0]).max(p[2][0]) as f64,
                p[0][1].max(p[1][1]).max(p[2][1]) as f64,
                p[0][2].max(p[1][2]).max(p[2][2]) as f64,
            ];
            boxes.push((lo, hi));
            for gx in (lo[0] / cell).floor() as i32..=(hi[0] / cell).floor() as i32 {
                for gy in (lo[1] / cell).floor() as i32..=(hi[1] / cell).floor() as i32 {
                    for gz in (lo[2] / cell).floor() as i32..=(hi[2] / cell).floor() as i32 {
                        grid.entry((gx, gy, gz)).or_default().push(ti);
                    }
                }
            }
        }
        let mut checked: HashSet<(usize, usize)> = HashSet::new();
        let mut hits = 0usize;
        for bucket in grid.values() {
            for i in 0..bucket.len() {
                for j in (i + 1)..bucket.len() {
                    let t1 = bucket[i].min(bucket[j]);
                    let t2 = bucket[i].max(bucket[j]);
                    if !checked.insert((t1, t2)) {
                        continue;
                    }
                    let f1 = mesh.indices[t1];
                    let f2 = mesh.indices[t2];
                    if f1.iter().any(|v| f2.contains(v)) {
                        continue;
                    }
                    let (lo1, hi1) = boxes[t1];
                    let (lo2, hi2) = boxes[t2];
                    if hi1[0] < lo2[0]
                        || hi2[0] < lo1[0]
                        || hi1[1] < lo2[1]
                        || hi2[1] < lo1[1]
                        || hi1[2] < lo2[2]
                        || hi2[2] < lo1[2]
                    {
                        continue;
                    }
                    let to64 = |idx: u32| {
                        let v = mesh.positions[idx as usize];
                        [v[0] as f64, v[1] as f64, v[2] as f64]
                    };
                    if tris_intersect_disjoint(
                        to64(f1[0]),
                        to64(f1[1]),
                        to64(f1[2]),
                        to64(f2[0]),
                        to64(f2[1]),
                        to64(f2[2]),
                    ) {
                        hits += 1;
                    }
                }
            }
        }
        hits
    }

    #[test]
    fn finding_2_and_3_rejects_unreconstructable_series_and_ignores_dicom_padding() {
        use crate::geometry::Geometry;
        use crate::model::{PixelBuffer, Series, SourceSeries};

        let dims = [16usize, 16, 16];
        let mut voxels = vec![40i16; dims[0] * dims[1] * dims[2]];
        // Insert a 6x6x6 block of DICOM padding tagged as 2000 (above 620 HU bone threshold).
        for z in 5..11 {
            for y in 5..11 {
                for x in 5..11 {
                    voxels[z * 256 + y * 16 + x] = 2000;
                }
            }
        }
        let mut series = SourceSeries {
            info: Series {
                id: "s-pad".into(),
                modality: "CT".into(),
                value_unit: "HU".into(),
                dimensions: dims,
                spacing: [1.0, 1.0, 1.0],
                origin: [0.0, 0.0, 0.0],
                direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                components: 1,
                can_reconstruct: false,
                spacing_known: true,
                orientation_known: true,
                padding_range: Some([2000.0, 2000.0]),
                ..Series::default()
            },
            frames: Vec::new(),
            geometry: Geometry {
                order: (0..dims[2]).collect(),
                spacing: [1.0, 1.0, 1.0],
                origin: [0.0, 0.0, 0.0],
                direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                can_reconstruct: false,
                has_physical_geometry: true,
                warnings: Vec::new(),
            },
            documents: Vec::new(),
        };
        let pixels = PixelBuffer::I16(voxels);

        // Finding 2: can_reconstruct == false MUST be rejected (likewise missing spacing or orientation).
        assert!(VolumeGrid::from_series_pixels(&pixels, &series).is_err());
        series.info.can_reconstruct = true;
        series.geometry.can_reconstruct = true;
        series.info.spacing_known = false;
        assert!(VolumeGrid::from_series_pixels(&pixels, &series).is_err());
        series.info.spacing_known = true;
        series.info.orientation_known = false;
        assert!(VolumeGrid::from_series_pixels(&pixels, &series).is_err());
        series.info.orientation_known = true;

        for (modality, unit) in [("MR", "a.u."), ("MR", "HU"), ("CT", "HU_MOD")] {
            let mut source = series.clone();
            source.info.modality = modality.into();
            source.info.value_unit = unit.into();
            assert!(matches!(
                VolumeGrid::from_series_pixels(&pixels, &source),
                Err(MeshError::Invalid(message)) if message.contains("Hounsfield")
            ));
        }

        // Finding 3: reconstructable CT containing only 40 HU soft tissue + padding=2000 -> 0 triangles.
        let grid = VolumeGrid::from_series_pixels(&pixels, &series).unwrap();
        let ext = extract_dual_shell(&grid, 620.0, None, true).unwrap();
        assert_eq!(
            ext.periosteum.indices.len(),
            0,
            "padding must not become periosteum"
        );
        assert_eq!(
            ext.endosteum.indices.len(),
            0,
            "padding must not become endosteum"
        );
        assert_eq!(
            ext.cortex.indices.len(),
            0,
            "padding must not become cortex"
        );

        // Also verify NaN padding (F32 buffer with non-injective modality LUT padding masked to NaN) produces 0 triangles.
        let mut f32_voxels = vec![40.0f32; dims[0] * dims[1] * dims[2]];
        for z in 5..11 {
            for y in 5..11 {
                for x in 5..11 {
                    f32_voxels[z * 256 + y * 16 + x] = f32::NAN;
                }
            }
        }
        let f32_pixels = PixelBuffer::F32(f32_voxels);
        let mut nan_series = series.clone();
        nan_series.info.padding_range = None;
        let nan_grid = VolumeGrid::from_series_pixels(&f32_pixels, &nan_series).unwrap();
        let nan_ext = extract_dual_shell(&nan_grid, 620.0, None, true).unwrap();
        assert_eq!(nan_ext.periosteum.indices.len(), 0);
        assert_eq!(nan_ext.cortex.indices.len(), 0);
    }

    #[test]
    fn finding_5_and_6_permuted_axes_preserve_canal_and_subthreshold_slices_preserve_z_bounds() {
        // Finding 6: 700 HU cube in 600 HU surroundings, threshold 620 HU, 3 mm Z spacing -> Z bounds 9.60..29.40 mm.
        let dims = [16usize, 16, 14];
        let mut cube = vec![600i16; dims[0] * dims[1] * dims[2]];
        for z in 4..=9 {
            for y in 4..=11 {
                for x in 4..=11 {
                    cube[z * 256 + y * 16 + x] = 700;
                }
            }
        }
        let aff_cube = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 3.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let grid_cube = VolumeGrid::new(dims, aff_cube, VolumeSamples::I16(&cube)).unwrap();
        let ext_cube = extract_dual_shell(&grid_cube, 620.0, None, true).unwrap();
        for mesh in [&ext_cube.periosteum, &ext_cube.cortex] {
            let topo = mesh.audit_topology();
            assert!(topo.watertight);
            assert!(
                (topo.bounds_min[2] as f64 - 9.60).abs() < 0.02,
                "expected z_min=9.60, got {}",
                topo.bounds_min[2]
            );
            assert!(
                (topo.bounds_max[2] as f64 - 29.40).abs() < 0.02,
                "expected z_max=29.40, got {}",
                topo.bounds_max[2]
            );
        }

        // Finding 5: Hollow tube spanning the ROI must produce identical endosteum after permuting voxel axes.
        let [nx, ny, nz] = [28usize, 28, 36];
        let mut tube = vec![40i16; nx * ny * nz];
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let r = ((x as f64 - 13.5).powi(2) + (y as f64 - 13.5).powi(2)).sqrt();
                    let hu = if r < 4.5 {
                        30
                    } else if r < 9.5 {
                        1200
                    } else {
                        40
                    };
                    tube[z * nx * ny + y * nx + x] = hu;
                }
            }
        }
        let aff_id = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let g0 = VolumeGrid::new([nx, ny, nz], aff_id, VolumeSamples::I16(&tube)).unwrap();
        let e0 = extract_dual_shell(&g0, 620.0, None, false)
            .unwrap()
            .endosteum
            .audit_topology();
        assert!(e0.watertight && e0.triangle_count > 1000);

        // Permute storage order `(px, py, pz) = (z, x, y)` so patient Z is stored along voxel X!
        let mut perm_buf = vec![0i16; nz * nx * ny];
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    perm_buf[y * (nz * nx) + x * nz + z] = tube[z * nx * ny + y * nx + x];
                }
            }
        }
        let aff_perm = [
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let g1 = VolumeGrid::new([nz, nx, ny], aff_perm, VolumeSamples::I16(&perm_buf)).unwrap();
        let e1 = extract_dual_shell(&g1, 620.0, None, false)
            .unwrap()
            .endosteum
            .audit_topology();
        assert!(e1.watertight, "permuted endosteum must stay watertight");
        assert_eq!(
            e1.triangle_count, e0.triangle_count,
            "permuted voxel axes must preserve exact endosteum"
        );
        assert!((e1.signed_volume_mm3 - e0.signed_volume_mm3).abs() < 1e-3);
    }

    #[test]
    fn finding_4_and_12_canal_obstruction_narrowing_pca_and_sampling_limit() {
        // Finding 4a: Canal interrupted by 23 solid slices must NOT bridge solid bone and must withhold min_radius_mm.
        let (mut voxels, dims, affine, _, _) = make_bent_hollow_bone_volume(0.0);
        for z in 48..71 {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let r = ((x as f64 - 22.0).powi(2) + (y as f64 - 22.0).powi(2)).sqrt();
                    if r <= 12.0 {
                        voxels[z * dims[0] * dims[1] + y * dims[0] + x] = 1200;
                    }
                }
            }
        }
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let endo = extract_dual_shell(&grid, 625.0, None, false)
            .unwrap()
            .endosteum;
        let bvh = MeshBvh::build(&endo);
        let cl = extract_canal_centerline(&endo, &bvh, Some([0.0, 0.0, 1.0]), 2.0, 4.0).unwrap();
        assert!(
            !cl.continuous,
            "obstructed canal must not report continuous=true"
        );
        assert_eq!(
            cl.segments.len(),
            2,
            "obstructed canal must split into 2 segments"
        );
        assert!(
            cl.missing_slice_count >= 10,
            "expected >=10 missing slices, got {}",
            cl.missing_slice_count
        );
        assert!(
            cl.min_radius_mm.is_none(),
            "whole-canal min_radius_mm must be withheld when obstructed"
        );
        assert!(
            cl.arc_length_mm < 72.0,
            "arc length {} must exclude the 23 mm solid bone gap",
            cl.arc_length_mm
        );

        // Finding 4b: 10 mm long narrowing with true radius 0.40 mm must be measured (~0.40 mm, never skipped).
        let ndims = [32usize, 32, 60];
        let mut nvox = vec![1200i16; ndims[0] * ndims[1] * ndims[2]];
        for z in 2..58 {
            let z_mm = z as f64 * 0.5;
            let r_canal = if (10.0..=20.0).contains(&z_mm) {
                0.40
            } else {
                1.40
            };
            for y in 0..ndims[1] {
                for x in 0..ndims[0] {
                    let px = (x as f64 - 16.0) * 0.15;
                    let py = (y as f64 - 16.0) * 0.15;
                    let r = (px * px + py * py).sqrt();
                    let hu = if r < r_canal {
                        30
                    } else if r < 2.2 {
                        1200
                    } else {
                        40
                    };
                    nvox[z * ndims[0] * ndims[1] + y * ndims[0] + x] = hu;
                }
            }
        }
        let naff = [
            [0.15, 0.0, 0.0, -2.4],
            [0.0, 0.15, 0.0, -2.4],
            [0.0, 0.0, 0.5, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let ngrid = VolumeGrid::new(ndims, naff, VolumeSamples::I16(&nvox)).unwrap();
        let nendo = extract_dual_shell(&ngrid, 620.0, None, false)
            .unwrap()
            .endosteum;
        let nbvh = MeshBvh::build(&nendo);
        let ncl = extract_canal_centerline(&nendo, &nbvh, Some([0.0, 0.0, 1.0]), 1.0, 2.0).unwrap();
        assert!(
            ncl.continuous,
            "narrowed continuous canal must stay continuous"
        );
        let min_r = ncl
            .min_radius_mm
            .expect("continuous canal must report min_radius_mm");
        assert!(
            (min_r - 0.40).abs() < 0.15,
            "expected ~0.40 mm narrowing, got {min_r}"
        );

        // Finding 12a: 100 mm X-aligned hollow prism with axis_hint=None must pick +X and cover ~96 mm.
        let pdims = [108usize, 18, 18];
        let mut pvox = vec![40i16; pdims[0] * pdims[1] * pdims[2]];
        for z in 4..14 {
            for y in 4..14 {
                for x in 4..104 {
                    let inside_lumen = (6..=11).contains(&y) && (6..=11).contains(&z);
                    pvox[z * pdims[0] * pdims[1] + y * pdims[0] + x] =
                        if inside_lumen { 30 } else { 1200 };
                }
            }
        }
        let paff = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let pgrid = VolumeGrid::new(pdims, paff, VolumeSamples::I16(&pvox)).unwrap();
        let pendo = extract_dual_shell(&pgrid, 620.0, None, false)
            .unwrap()
            .endosteum;
        let pbvh = MeshBvh::build(&pendo);
        let pcl = extract_canal_centerline(&pendo, &pbvh, None, 2.0, 2.0).unwrap();
        assert!(
            pcl.axis[0].abs() > 0.99,
            "PCA must recover X axis, got {:?}",
            pcl.axis
        );
        assert!(
            pcl.arc_length_mm > 90.0,
            "expected ~96 mm centerline along X, got {}",
            pcl.arc_length_mm
        );

        // Finding 12b: Excessive station count must return explicit Invalid error instead of silently truncating.
        let scaled = TriMesh {
            positions: pendo
                .positions
                .iter()
                .map(|p| [p[0] * 5.0, p[1], p[2]])
                .collect(),
            indices: pendo.indices.clone(),
        };
        let sbvh = MeshBvh::build(&scaled);
        assert!(extract_canal_centerline(&scaled, &sbvh, Some([1.0, 0.0, 0.0]), 0.1, 2.0).is_err());
    }

    #[test]
    fn smoothing_keeps_a_regular_tetrahedron_from_collapsing_to_its_centroid() {
        let mut mesh = TriMesh {
            positions: vec![[1., 1., 1.], [1., -1., -1.], [-1., 1., -1.], [-1., -1., 1.]],
            indices: vec![[0, 1, 2], [0, 3, 1], [0, 2, 3], [1, 3, 2]],
        };
        taubin_smooth(&mut mesh, 1, 0.75, 0.0, 3.0).unwrap();
        assert!(mesh.audit_topology().watertight);
        assert!(mesh.positions[0][0] > 0.0 && mesh.positions[0][0] < 1.0);
    }

    #[test]
    fn smoothing_quantized_ct_surface_keeps_disjoint_faces_separate() {
        let n = 40;
        let mut voxels = Vec::with_capacity(n * n * n);
        for z in 0..n {
            for y in 0..n {
                for x in 0..n {
                    let dx = x as f64 - 20.0;
                    let dy = 1.1 * (y as f64 - 20.0);
                    let dz = 0.8 * (z as f64 - 20.0);
                    let distance = (dx * dx + dy * dy + dz * dz).sqrt();
                    voxels.push((500.0 + 190.0 * (12.0 - distance).round()) as i16);
                }
            }
        }
        let affine = [
            [1., 0., 0., 0.],
            [0., 1., 0., 0.],
            [0., 0., 1., 0.],
            [0., 0., 0., 1.],
        ];
        let grid = VolumeGrid::new([n; 3], affine, VolumeSamples::I16(&voxels)).unwrap();
        let mut surface = extract_dual_shell(&grid, 500.0, None, false)
            .unwrap()
            .periosteum;
        let orig = surface.positions.clone();
        assert_eq!(count_disjoint_self_intersections(&surface), 0);
        taubin_smooth(&mut surface, 6, 0.5, -0.53, 0.35).unwrap();
        assert_ne!(surface.positions, orig);
        assert!(surface.audit_topology().watertight);
        assert_eq!(count_disjoint_self_intersections(&surface), 0);
    }

    #[test]
    fn finding_8_and_9_smooth_prevents_self_intersection_and_qem_avoids_f32_degenerates() {
        // Synthetic convex CT ellipsoid (~19k faces) exercising both Finding 8 (6 default Taubin iters -> 0 self
        // intersections) and Finding 9 (10% and 60% QEM decimation -> 0 degenerate faces at f32 precision).
        let dims = [52usize, 44, 60];
        let mut voxels = vec![40i16; dims[0] * dims[1] * dims[2]];
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let dx = (x as f64 - 26.0) / 18.0;
                    let dy = (y as f64 - 22.0) / 14.0;
                    let dz = (z as f64 - 30.0) / 22.0;
                    let r = (dx * dx + dy * dy + dz * dz).sqrt();
                    let t = ((1.0 - r) / 0.06 + 0.5).clamp(0.0, 1.0);
                    voxels[z * dims[0] * dims[1] + y * dims[0] + x] =
                        (40.0 + t * 1160.0).round() as i16;
                }
            }
        }
        let aff = [
            [1.0, 0.0, 0.0, -26.0],
            [0.0, 1.0, 0.0, -22.0],
            [0.0, 0.0, 1.0, -30.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let grid = VolumeGrid::new(dims, aff, VolumeSamples::I16(&voxels)).unwrap();
        let orig = extract_dual_shell(&grid, 620.0, None, false)
            .unwrap()
            .periosteum;
        assert!(orig.audit_topology().watertight);
        assert_eq!(count_disjoint_self_intersections(&orig), 0);

        // Finding 8: 6 default Taubin iterations must leave 0 disjoint self-intersections and stay watertight.
        let mut smoothed = orig.clone();
        taubin_smooth(&mut smoothed, 6, 0.5, -0.53, 0.35).unwrap();
        assert!(smoothed.audit_topology().watertight);
        assert_eq!(
            count_disjoint_self_intersections(&smoothed),
            0,
            "bounded Taubin smoothing must not fold convex ellipsoid through itself"
        );

        // Finding 9: 10% and 60% QEM reduction must produce 0 degenerate faces after f32 quantization.
        let target_90 = (orig.indices.len() * 9) / 10;
        let dec_90 = decimate_qem(&orig, target_90, None).unwrap();
        let t90 = dec_90.audit_topology();
        assert!(
            t90.watertight && t90.degenerate_triangles == 0,
            "10% QEM audit failed: {t90:?}"
        );

        let target_40 = (orig.indices.len() * 4) / 10;
        let dec_40 = decimate_qem(&orig, target_40, None).unwrap();
        let t40 = dec_40.audit_topology();
        assert!(
            t40.watertight && t40.degenerate_triangles == 0,
            "60% QEM audit failed: {t40:?}"
        );

        // Finding 8 (adversarial binary staircase ellipsoid): 6 default Taubin iterations must STILL produce 0 disjoint
        // self-intersections, and 10%/60% QEM must produce 0 degenerate faces.
        let mut step_voxels = vec![40i16; dims[0] * dims[1] * dims[2]];
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let dx = (x as f64 - 26.0) / 18.0;
                    let dy = (y as f64 - 22.0) / 14.0;
                    let dz = (z as f64 - 30.0) / 22.0;
                    if dx * dx + dy * dy + dz * dz <= 1.0 {
                        step_voxels[z * dims[0] * dims[1] + y * dims[0] + x] = 1200;
                    }
                }
            }
        }
        let step_grid = VolumeGrid::new(dims, aff, VolumeSamples::I16(&step_voxels)).unwrap();
        let step_orig = extract_dual_shell(&step_grid, 620.0, None, false)
            .unwrap()
            .periosteum;
        assert!(step_orig.audit_topology().watertight);
        let mut step_sm = step_orig.clone();
        taubin_smooth(&mut step_sm, 6, 0.5, -0.53, 0.35).unwrap();
        assert!(step_sm.audit_topology().watertight);
        assert_eq!(
            count_disjoint_self_intersections(&step_sm),
            0,
            "bounded Taubin smoothing must not fold staircase ellipsoid through itself"
        );
        for keep_pct in [90usize, 40] {
            let dec =
                decimate_qem(&step_orig, (step_orig.indices.len() * keep_pct) / 100, None).unwrap();
            let topo = dec.audit_topology();
            assert!(
                topo.watertight && topo.degenerate_triangles == 0,
                "staircase ellipsoid QEM keep {keep_pct}% failed: {topo:?}"
            );
        }
    }

    #[test]
    fn finding_10_11_and_7_13_exact_plane_split_tangent_guard_and_atomic_store_cap() {
        // Finding 11: Exact 1 x 1 x 10 mm block must not be cut by outside (z=-0.001) or tangent (z=0.0) planes.
        let block = TriMesh {
            positions: vec![
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 10.0],
                [1.0, 0.0, 10.0],
                [1.0, 1.0, 10.0],
                [0.0, 1.0, 10.0],
            ],
            indices: vec![
                [0, 2, 1],
                [0, 3, 2], // bottom z=0
                [4, 5, 6],
                [4, 6, 7], // top z=10
                [0, 1, 5],
                [0, 5, 4], // y=0
                [1, 2, 6],
                [1, 6, 5], // x=1
                [2, 3, 7],
                [2, 7, 6], // y=1
                [3, 0, 4],
                [3, 4, 7], // x=0
            ],
        };
        assert!(block.audit_topology().watertight);
        let outside = split_mesh_by_plane(&block, [0.0, 0.0, -0.001], [0.0, 0.0, 1.0]).unwrap();
        assert_eq!(outside.cut_loop_count, 0);
        assert!(outside.negative.indices.is_empty());
        assert_eq!(outside.positive.indices.len(), block.indices.len());

        let tangent = split_mesh_by_plane(&block, [0.0, 0.0, 0.0], [0.0, 0.0, 1.0]).unwrap();
        assert_eq!(tangent.cut_loop_count, 0);
        assert!(tangent.negative.indices.is_empty());
        assert_eq!(tangent.positive.indices.len(), block.indices.len());

        let mid = split_mesh_by_plane(&block, [0.0, 0.0, 5.0], [0.0, 0.0, 1.0]).unwrap();
        assert_eq!(mid.cut_loop_count, 1);
        let mp = mid.positive.audit_topology();
        let mn = mid.negative.audit_topology();
        assert!(mp.watertight && mn.watertight);
        assert!((mp.bounds_min[2] - 5.0).abs() < 1e-5 && (mn.bounds_max[2] - 5.0).abs() < 1e-5);
        assert!(
            (mp.signed_volume_mm3 - 5.0).abs() < 1e-4 && (mn.signed_volume_mm3 - 5.0).abs() < 1e-4
        );

        // Finding 10: Sweep axial cuts across 30 grid-aligned, half-grid, and near-vertex Z planes on hollow cortex.
        let (voxels, dims, affine, _, _) = make_bent_hollow_bone_volume(12.0);
        let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
        let cortex = extract_dual_shell(&grid, 625.0, None, true).unwrap().cortex;
        let orig_vol = cortex.audit_topology().signed_volume_mm3;
        for step in 0..30 {
            let z = 30.0
                + step as f64 * 2.0
                + if step % 3 == 1 {
                    0.5
                } else if step % 3 == 2 {
                    1e-4
                } else {
                    0.0
                };
            let sp = split_mesh_by_plane(&cortex, [0.0, 0.0, z], [0.0, 0.0, 1.0]).unwrap();
            let tp = sp.positive.audit_topology();
            let tn = sp.negative.audit_topology();
            assert!(
                tp.watertight && tp.degenerate_triangles == 0,
                "axial cut z={z} positive not watertight: {tp:?}"
            );
            assert!(
                tn.watertight && tn.degenerate_triangles == 0,
                "axial cut z={z} negative not watertight: {tn:?}"
            );
            let vol_err =
                ((tp.signed_volume_mm3 + tn.signed_volume_mm3) - orig_vol).abs() / orig_vol;
            assert!(
                vol_err < 1e-3,
                "axial cut z={z} volume error {vol_err:.5} exceeded 0.1%"
            );
        }

        // Finding 7 & 13: Store strictly enforces max_bytes, inserts sibling batches atomically, and rejects
        // oversized lazy BVH builds without evicting existing handles or exceeding max_bytes.
        let mesh_bytes = cortex.allocated_bytes();
        let tiny_cap = mesh_bytes + mesh_bytes / 2;
        let mut store = SurgicalMeshStore::new(tiny_cap);
        let h_keep = store.insert(block.clone(), None, None).unwrap();
        // Trying to insert 2 copies of `cortex` atomically exceeds `tiny_cap` -> MUST fail without evicting `h_keep`.
        assert!(
            store
                .insert_batch(vec![
                    (cortex.clone(), None, None),
                    (cortex.clone(), None, None)
                ])
                .is_err()
        );
        assert!(
            store.get(h_keep).is_ok(),
            "failed atomic batch must not evict existing handles"
        );
        assert!(store.allocated_bytes() <= tiny_cap);

        // Single cortex fits without BVH, but lazy BVH pushes it over `tiny_cap` -> MUST fail without exceeding cap.
        let h_big = store.insert(cortex, None, None).unwrap();
        assert!(store.allocated_bytes() <= tiny_cap);
        assert!(store.get_with_bvh(h_big).is_err());
        assert!(store.allocated_bytes() <= tiny_cap);
    }
}
