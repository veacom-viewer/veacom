//! Shared high-level surgical mesh service operations called identically by the desktop pipe transport
//! (`native/src/main.rs`) and the browser WebAssembly engine (`web/engine/src/api.rs`).

use crate::clock::Instant;
use crate::mesh::bvh::MeshBvh;
use crate::mesh::centerline::{CanalCenterline, extract_canal_centerline};
use crate::mesh::extract::{CropBox, extract_dual_shell_with_seed};
use crate::mesh::smooth_decimate::{decimate_qem, taubin_smooth};
use crate::mesh::split::split_mesh_by_plane;
use crate::mesh::stl::encode_sanitized_stl;
use crate::mesh::{
    MeshError, SurgicalMeshStore, TopologyAudit, TriMesh, VolumeGrid, VolumeSamples,
    encode_mesh_bundle,
};
use crate::parallel;
use serde::{Deserialize, Serialize};

const MAX_SMOOTH_ITERATIONS: usize = 40;
const MAX_SDF_BATCH_POINTS: usize = 50_000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CropDto {
    pub min: [usize; 3],
    pub max: [usize; 3],
}

impl From<CropDto> for CropBox {
    fn from(value: CropDto) -> Self {
        Self {
            min: value.min,
            max: value.max,
        }
    }
}

fn default_threshold_hu() -> f32 {
    300.0
}
fn default_smooth_lambda() -> f32 {
    0.5
}
fn default_smooth_mu() -> f32 {
    -0.53
}
fn default_smooth_max_disp_mm() -> f32 {
    0.35
}
fn default_true() -> bool {
    true
}
fn default_step_mm() -> f64 {
    2.0
}
fn default_trim_mm() -> f64 {
    4.0
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshExtractOptions {
    #[serde(default = "default_threshold_hu")]
    pub threshold_hu: f32,
    #[serde(default)]
    pub crop: Option<CropDto>,
    /// Source voxel in the six-connected component to extract, inside the inclusive crop.
    #[serde(default)]
    pub component_seed: Option<[usize; 3]>,
    #[serde(default)]
    pub include_cortex: bool,
    #[serde(default)]
    pub smooth_iterations: usize,
    #[serde(default = "default_smooth_lambda")]
    pub smooth_lambda: f32,
    #[serde(default = "default_smooth_mu")]
    pub smooth_mu: f32,
    #[serde(default = "default_smooth_max_disp_mm")]
    pub smooth_max_disp_mm: f32,
    #[serde(default)]
    pub target_triangles: Option<usize>,
    #[serde(default)]
    pub max_error_mm: Option<f64>,
    #[serde(default = "default_true")]
    pub build_bvh: bool,
    #[serde(default = "default_true")]
    pub include_geometry: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshExtractRawRequest {
    pub dims: [usize; 3],
    pub affine: [[f64; 4]; 4],
    pub pixel_type: String,
    #[serde(default)]
    pub padding_range: Option<[f64; 2]>,
    #[serde(flatten)]
    pub options: MeshExtractOptions,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractTimingsMs {
    pub extract: f64,
    pub smooth: f64,
    pub decimate: f64,
    pub bvh: f64,
    pub total: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BvhNodeCounts {
    pub periosteum: usize,
    pub endosteum: usize,
    pub cortex: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractReply {
    pub periosteum_handle: u64,
    pub endosteum_handle: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cortex_handle: Option<u64>,
    pub periosteum: TopologyAudit,
    pub endosteum: TopologyAudit,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cortex: Option<TopologyAudit>,
    pub bvh_nodes: BvhNodeCounts,
    pub store_bytes: usize,
    pub timings_ms: ExtractTimingsMs,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshSmoothDecimateRequest {
    pub handle: u64,
    #[serde(default)]
    pub smooth_iterations: usize,
    #[serde(default = "default_smooth_lambda")]
    pub smooth_lambda: f32,
    #[serde(default = "default_smooth_mu")]
    pub smooth_mu: f32,
    #[serde(default = "default_smooth_max_disp_mm")]
    pub smooth_max_disp_mm: f32,
    #[serde(default)]
    pub target_triangles: Option<usize>,
    #[serde(default)]
    pub max_error_mm: Option<f64>,
    #[serde(default = "default_true")]
    pub build_bvh: bool,
    #[serde(default = "default_true")]
    pub include_geometry: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleMeshReply {
    pub handle: u64,
    pub topology: TopologyAudit,
    pub bvh_nodes: usize,
    pub store_bytes: usize,
    pub smooth_ms: f64,
    pub decimate_ms: f64,
    pub bvh_ms: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshSplitRequest {
    pub handle: u64,
    pub origin: [f64; 3],
    pub normal: [f64; 3],
    #[serde(default)]
    pub build_bvh: bool,
    #[serde(default = "default_true")]
    pub include_geometry: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitReply {
    pub positive_handle: u64,
    pub negative_handle: u64,
    pub cut_loop_count: usize,
    pub positive: TopologyAudit,
    pub negative: TopologyAudit,
    pub store_bytes: usize,
    pub split_ms: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshCenterlineRequest {
    pub handle: u64,
    #[serde(default)]
    pub axis_hint: Option<[f64; 3]>,
    #[serde(default = "default_step_mm")]
    pub step_mm: f64,
    #[serde(default = "default_trim_mm")]
    pub trim_mm: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshSdfRequest {
    pub handle: u64,
    pub points: Vec<[f64; 3]>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdfHitDto {
    pub signed_distance: f64,
    pub unsigned_distance: f64,
    pub closest_point: [f64; 3],
    pub normal: [f64; 3],
    pub triangle_index: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdfBatchReply {
    pub hits: Vec<SdfHitDto>,
    pub query_ms: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshStlRequest {
    pub handle: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshReleaseRequest {
    #[serde(default)]
    pub handles: Vec<u64>,
    #[serde(default)]
    pub all: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseReply {
    pub released: usize,
    pub remaining_handles: usize,
    pub store_bytes: usize,
}

fn elapsed_ms(t0: Instant) -> f64 {
    t0.elapsed().as_secs_f64() * 1000.0
}

fn validate_smooth_iterations(iterations: usize) -> Result<(), MeshError> {
    if iterations > MAX_SMOOTH_ITERATIONS {
        return Err(MeshError::Invalid(format!(
            "smoothIterations must be <= {MAX_SMOOTH_ITERATIONS}"
        )));
    }
    Ok(())
}

/// Runs dual-shell extraction (+ optional smooth, decimate, BVH) on any `VolumeGrid` and stores cached handles.
pub fn extract_from_volume_grid(
    store: &mut SurgicalMeshStore,
    grid: &VolumeGrid<'_>,
    series_id: Option<String>,
    options: &MeshExtractOptions,
) -> Result<(ExtractReply, Vec<u8>), MeshError> {
    validate_smooth_iterations(options.smooth_iterations)?;
    let t_total = Instant::now();

    let t_ext = Instant::now();
    let crop = options.crop.map(CropBox::from);
    let mut extracted = extract_dual_shell_with_seed(
        grid,
        options.threshold_hu,
        crop,
        options.include_cortex,
        options.component_seed,
    )?;
    let extract_ms = elapsed_ms(t_ext);

    let t_smooth = Instant::now();
    if options.smooth_iterations > 0 {
        taubin_smooth(
            &mut extracted.periosteum,
            options.smooth_iterations,
            options.smooth_lambda,
            options.smooth_mu,
            options.smooth_max_disp_mm,
        )?;
        taubin_smooth(
            &mut extracted.endosteum,
            options.smooth_iterations,
            options.smooth_lambda,
            options.smooth_mu,
            options.smooth_max_disp_mm,
        )?;
        if options.include_cortex {
            taubin_smooth(
                &mut extracted.cortex,
                options.smooth_iterations,
                options.smooth_lambda,
                options.smooth_mu,
                options.smooth_max_disp_mm,
            )?;
        }
    }
    let smooth_ms = elapsed_ms(t_smooth);

    let t_dec = Instant::now();
    if let Some(target) = options.target_triangles {
        extracted.periosteum = decimate_qem(&extracted.periosteum, target, options.max_error_mm)?;
        extracted.endosteum = decimate_qem(&extracted.endosteum, target, options.max_error_mm)?;
        if options.include_cortex {
            extracted.cortex = decimate_qem(&extracted.cortex, target, options.max_error_mm)?;
        }
    }
    let decimate_ms = elapsed_ms(t_dec);

    let peri_topo = extracted.periosteum.audit_topology();
    let endo_topo = extracted.endosteum.audit_topology();
    let cort_topo = if options.include_cortex {
        Some(extracted.cortex.audit_topology())
    } else {
        None
    };

    let t_bvh = Instant::now();
    let peri_bvh = options
        .build_bvh
        .then(|| MeshBvh::build(&extracted.periosteum));
    let endo_bvh = options
        .build_bvh
        .then(|| MeshBvh::build(&extracted.endosteum));
    let cort_bvh =
        (options.build_bvh && options.include_cortex).then(|| MeshBvh::build(&extracted.cortex));
    let bvh_ms = elapsed_ms(t_bvh);

    let bvh_nodes = BvhNodeCounts {
        periosteum: peri_bvh.as_ref().map_or(0, MeshBvh::node_count),
        endosteum: endo_bvh.as_ref().map_or(0, MeshBvh::node_count),
        cortex: cort_bvh.as_ref().map_or(0, MeshBvh::node_count),
    };

    let payload = if options.include_geometry {
        if options.include_cortex {
            encode_mesh_bundle(&[
                &extracted.periosteum,
                &extracted.endosteum,
                &extracted.cortex,
            ])?
        } else {
            encode_mesh_bundle(&[&extracted.periosteum, &extracted.endosteum])?
        }
    } else {
        Vec::new()
    };

    let mut batch = vec![
        (extracted.periosteum, peri_bvh, series_id.clone()),
        (extracted.endosteum, endo_bvh, series_id.clone()),
    ];
    if options.include_cortex {
        batch.push((extracted.cortex, cort_bvh, series_id));
    }
    let handles = store.insert_batch(batch)?;
    let periosteum_handle = handles[0];
    let endosteum_handle = handles[1];
    let cortex_handle = handles.get(2).copied();

    let reply = ExtractReply {
        periosteum_handle,
        endosteum_handle,
        cortex_handle,
        periosteum: peri_topo,
        endosteum: endo_topo,
        cortex: cort_topo,
        bvh_nodes,
        store_bytes: store.allocated_bytes(),
        timings_ms: ExtractTimingsMs {
            extract: extract_ms,
            smooth: smooth_ms,
            decimate: decimate_ms,
            bvh: bvh_ms,
            total: elapsed_ms(t_total),
        },
    };
    Ok((reply, payload))
}

/// Runs dual-shell extraction directly on raw little-endian voxel bytes (used for synthetic benchmarks and parity tests).
pub fn extract_from_raw_bytes(
    store: &mut SurgicalMeshStore,
    req: &MeshExtractRawRequest,
    raw_bytes: &[u8],
) -> Result<(ExtractReply, Vec<u8>), MeshError> {
    let [nx, ny, nz] = req.dims;
    let count = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or_else(|| MeshError::Invalid("Raw volume dimensions overflow".into()))?;
    match req.pixel_type.as_str() {
        "int16" => {
            let expected = count
                .checked_mul(2)
                .ok_or_else(|| MeshError::Invalid("Raw int16 byte count overflow".into()))?;
            if raw_bytes.len() != expected {
                return Err(MeshError::Invalid(format!(
                    "Raw int16 volume expected {expected} bytes, got {}",
                    raw_bytes.len()
                )));
            }
            let samples: Vec<i16> = raw_bytes
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(i16::from_le_bytes)
                .collect();
            let grid = VolumeGrid::new(req.dims, req.affine, VolumeSamples::I16(&samples))?
                .with_uniform_padding(req.padding_range);
            extract_from_volume_grid(store, &grid, None, &req.options)
        }
        "uint16" => {
            let expected = count
                .checked_mul(2)
                .ok_or_else(|| MeshError::Invalid("Raw uint16 byte count overflow".into()))?;
            if raw_bytes.len() != expected {
                return Err(MeshError::Invalid(format!(
                    "Raw uint16 volume expected {expected} bytes, got {}",
                    raw_bytes.len()
                )));
            }
            let samples: Vec<u16> = raw_bytes
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(u16::from_le_bytes)
                .collect();
            let grid = VolumeGrid::new(req.dims, req.affine, VolumeSamples::U16(&samples))?
                .with_uniform_padding(req.padding_range);
            extract_from_volume_grid(store, &grid, None, &req.options)
        }
        "float32" => {
            let expected = count
                .checked_mul(4)
                .ok_or_else(|| MeshError::Invalid("Raw float32 byte count overflow".into()))?;
            if raw_bytes.len() != expected {
                return Err(MeshError::Invalid(format!(
                    "Raw float32 volume expected {expected} bytes, got {}",
                    raw_bytes.len()
                )));
            }
            let samples: Vec<f32> = raw_bytes
                .as_chunks::<4>()
                .0
                .iter()
                .copied()
                .map(f32::from_le_bytes)
                .collect();
            let grid = VolumeGrid::new(req.dims, req.affine, VolumeSamples::F32(&samples))?
                .with_uniform_padding(req.padding_range);
            extract_from_volume_grid(store, &grid, None, &req.options)
        }
        other => Err(MeshError::Invalid(format!(
            "Unsupported raw pixelType '{other}'; expected int16, uint16, or float32"
        ))),
    }
}

pub fn smooth_decimate_handle(
    store: &mut SurgicalMeshStore,
    req: &MeshSmoothDecimateRequest,
) -> Result<(SingleMeshReply, Vec<u8>), MeshError> {
    validate_smooth_iterations(req.smooth_iterations)?;
    let (mut mesh, series_id) = {
        let entry = store.get(req.handle)?;
        (entry.mesh.clone(), entry.series_id.clone())
    };
    let t_smooth = Instant::now();
    if req.smooth_iterations > 0 {
        taubin_smooth(
            &mut mesh,
            req.smooth_iterations,
            req.smooth_lambda,
            req.smooth_mu,
            req.smooth_max_disp_mm,
        )?;
    }
    let smooth_ms = elapsed_ms(t_smooth);

    let t_dec = Instant::now();
    if let Some(target) = req.target_triangles {
        mesh = decimate_qem(&mesh, target, req.max_error_mm)?;
    }
    let decimate_ms = elapsed_ms(t_dec);

    let topology = mesh.audit_topology();
    let t_bvh = Instant::now();
    let bvh = req.build_bvh.then(|| MeshBvh::build(&mesh));
    let bvh_ms = elapsed_ms(t_bvh);
    let bvh_nodes = bvh.as_ref().map_or(0, MeshBvh::node_count);

    let payload = if req.include_geometry {
        mesh.to_bytes()?
    } else {
        Vec::new()
    };
    let handle = store.insert(mesh, bvh, series_id)?;
    Ok((
        SingleMeshReply {
            handle,
            topology,
            bvh_nodes,
            store_bytes: store.allocated_bytes(),
            smooth_ms,
            decimate_ms,
            bvh_ms,
        },
        payload,
    ))
}

pub fn split_plane_handle(
    store: &mut SurgicalMeshStore,
    req: &MeshSplitRequest,
) -> Result<(SplitReply, Vec<u8>), MeshError> {
    let (mesh_ref, series_id): (TriMesh, Option<String>) = {
        let entry = store.get(req.handle)?;
        (entry.mesh.clone(), entry.series_id.clone())
    };
    let t_split = Instant::now();
    let split = split_mesh_by_plane(&mesh_ref, req.origin, req.normal)?;
    let split_ms = elapsed_ms(t_split);

    let positive_topo = split.positive.audit_topology();
    let negative_topo = split.negative.audit_topology();
    let pos_bad = positive_topo.triangle_count > 0 && !positive_topo.watertight;
    let neg_bad = negative_topo.triangle_count > 0 && !negative_topo.watertight;
    if (pos_bad || neg_bad) && mesh_ref.audit_topology().watertight {
        return Err(MeshError::Failed(format!(
            "Plane split produced a non-watertight fragment (positive: open={}, non_manifold={}, deg={}; negative: open={}, non_manifold={}, deg={})",
            positive_topo.open_edges,
            positive_topo.non_manifold_edges,
            positive_topo.degenerate_triangles,
            negative_topo.open_edges,
            negative_topo.non_manifold_edges,
            negative_topo.degenerate_triangles,
        )));
    }
    let pos_bvh = req.build_bvh.then(|| MeshBvh::build(&split.positive));
    let neg_bvh = req.build_bvh.then(|| MeshBvh::build(&split.negative));
    let payload = if req.include_geometry {
        encode_mesh_bundle(&[&split.positive, &split.negative])?
    } else {
        Vec::new()
    };
    let handles = store.insert_batch(vec![
        (split.positive, pos_bvh, series_id.clone()),
        (split.negative, neg_bvh, series_id),
    ])?;
    let positive_handle = handles[0];
    let negative_handle = handles[1];
    Ok((
        SplitReply {
            positive_handle,
            negative_handle,
            cut_loop_count: split.cut_loop_count,
            positive: positive_topo,
            negative: negative_topo,
            store_bytes: store.allocated_bytes(),
            split_ms,
        },
        payload,
    ))
}

pub fn centerline_handle(
    store: &mut SurgicalMeshStore,
    req: &MeshCenterlineRequest,
) -> Result<CanalCenterline, MeshError> {
    let (mesh, bvh) = store.get_with_bvh(req.handle)?;
    extract_canal_centerline(mesh, bvh, req.axis_hint, req.step_mm, req.trim_mm)
}

pub fn sdf_query_handle(
    store: &mut SurgicalMeshStore,
    req: &MeshSdfRequest,
) -> Result<SdfBatchReply, MeshError> {
    if req.points.len() > MAX_SDF_BATCH_POINTS {
        return Err(MeshError::Invalid(format!(
            "SDF batch exceeds limit of {MAX_SDF_BATCH_POINTS} points"
        )));
    }
    for p in &req.points {
        if !p.iter().all(|v| v.is_finite()) {
            return Err(MeshError::Invalid(
                "SDF query point contains non-finite coordinates".into(),
            ));
        }
    }
    let (mesh, bvh) = store.get_with_bvh(req.handle)?;
    if mesh.indices.is_empty() {
        return Err(MeshError::Failed(
            "Mesh is empty; SDF query unavailable".into(),
        ));
    }
    let t0 = Instant::now();
    let n = req.points.len();
    let mut hits = vec![
        SdfHitDto {
            signed_distance: 0.0,
            unsigned_distance: 0.0,
            closest_point: [0.0; 3],
            normal: [0.0; 3],
            triangle_index: 0,
        };
        n
    ];
    let eval_chunk = |points_slice: &[[f64; 3]], out_slice: &mut [SdfHitDto]| {
        for (&pt, slot) in points_slice.iter().zip(out_slice.iter_mut()) {
            if let Some(hit) = bvh.signed_distance(mesh, pt) {
                *slot = SdfHitDto {
                    signed_distance: hit.signed_distance,
                    unsigned_distance: hit.unsigned_distance,
                    closest_point: hit.closest_point,
                    normal: hit.normal,
                    triangle_index: hit.triangle_index,
                };
            }
        }
    };
    let threads = parallel::available(4).min(4);
    if threads > 1 && n >= 64 {
        let chunk_size = n.div_ceil(threads);
        let jobs: Vec<(&[[f64; 3]], &mut [SdfHitDto])> = req
            .points
            .chunks(chunk_size)
            .zip(hits.chunks_mut(chunk_size))
            .collect();
        parallel::for_each("mesh-sdf", threads, jobs.into_iter(), |(pts, out)| {
            eval_chunk(pts, out);
        });
    } else {
        eval_chunk(&req.points, &mut hits);
    }
    Ok(SdfBatchReply {
        hits,
        query_ms: elapsed_ms(t0),
    })
}

pub fn stl_export_handle(
    store: &mut SurgicalMeshStore,
    req: &MeshStlRequest,
) -> Result<Vec<u8>, MeshError> {
    let entry = store.get(req.handle)?;
    encode_sanitized_stl(&entry.mesh)
}

pub fn release_handles(store: &mut SurgicalMeshStore, req: &MeshReleaseRequest) -> ReleaseReply {
    let released = if req.all {
        store.clear()
    } else {
        req.handles.iter().filter(|&&h| store.release(h)).count()
    };
    ReleaseReply {
        released,
        remaining_handles: store.handle_count(),
        store_bytes: store.allocated_bytes(),
    }
}
