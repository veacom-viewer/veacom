//! Measures true incremental OS process RSS and extraction latency of the surgical mesh kernel
//! on a full clinical-scale `512 x 512 x 910` int16 lower-limb CT volume (~455 MiB baseline).

use std::io::Write;
use std::process::Command;
use std::time::Instant;
use veacom_core::mesh::service::{
    MeshCenterlineRequest, MeshExtractOptions, MeshSdfRequest, MeshSmoothDecimateRequest,
    MeshSplitRequest, MeshStlRequest, centerline_handle, extract_from_volume_grid,
    sdf_query_handle, smooth_decimate_handle, split_plane_handle, stl_export_handle,
};
use veacom_core::mesh::{SurgicalMeshStore, VolumeGrid, VolumeSamples};

fn read_os_rss_mb() -> (f64, f64) {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            let mut cur_kb = 0.0f64;
            let mut hwm_kb = 0.0f64;
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    if let Some(tok) = rest.split_whitespace().next() {
                        cur_kb = tok.parse().unwrap_or(0.0);
                    }
                } else if let Some(rest) = line.strip_prefix("VmHWM:")
                    && let Some(tok) = rest.split_whitespace().next()
                {
                    hwm_kb = tok.parse().unwrap_or(0.0);
                }
            }
            return (cur_kb / 1024.0, hwm_kb.max(cur_kb) / 1024.0);
        }
    }
    let pid = std::process::id().to_string();
    let out = Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    let mb = out / 1024.0;
    (mb, mb)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Full clinical-scale 512 x 512 x 910 int16 CT (~238.5M voxels, ~455 MiB resident baseline)
    // containing a hollow bent femoral diaphysis matching `make-lowerlimb-ct.mjs` preset `full`.
    let dims = [512usize, 512, 910];
    let sx = 420.0 / 511.0;
    let sy = 420.0 / 511.0;
    let sz = 1.0;
    let origin = [-210.0, -210.0, -430.0];
    let affine = [
        [sx, 0.0, 0.0, origin[0]],
        [0.0, sy, 0.0, origin[1]],
        [0.0, 0.0, sz, origin[2]],
        [0.0, 0.0, 0.0, 1.0],
    ];

    let total_voxels = dims[0] * dims[1] * dims[2];
    let mut voxels = vec![40i16; total_voxels];
    let plane = dims[0] * dims[1];
    // Right femoral diaphysis spanning z = 80..320 mm (slices 510..750), inner R = 5.75 mm, outer R = 11.25 mm,
    // with a smooth 12 mm mediolateral bow so the canal is genuinely curved.
    let z_lo = 510usize;
    let z_hi = 750usize;
    for z in z_lo..=z_hi {
        let pz = origin[2] + z as f64 * sz;
        let u = (pz - 80.0) / 240.0;
        let cx = -115.0 + 12.0 * (u * std::f64::consts::PI).sin();
        let cy = 5.0 - 4.0 * (u * std::f64::consts::PI).sin();
        let x0 = (((cx - 14.0) - origin[0]) / sx).floor().max(1.0) as usize;
        let x1 = (((cx + 14.0) - origin[0]) / sx)
            .ceil()
            .min((dims[0] - 2) as f64) as usize;
        let y0 = (((cy - 14.0) - origin[1]) / sy).floor().max(1.0) as usize;
        let y1 = (((cy + 14.0) - origin[1]) / sy)
            .ceil()
            .min((dims[1] - 2) as f64) as usize;
        let slice_off = z * plane;
        for y in y0..=y1 {
            let py = origin[1] + y as f64 * sy;
            let dy = py - cy;
            let row_off = slice_off + y * dims[0];
            for x in x0..=x1 {
                let px = origin[0] + x as f64 * sx;
                let dx = px - cx;
                let r = (dx * dx + dy * dy).sqrt();
                let hu = if r <= 5.75 {
                    30
                } else if r <= 11.25 {
                    1200
                } else {
                    40
                };
                voxels[row_off + x] = hu;
            }
        }
    }

    // Measure resident OS RSS with the 512 x 512 x 910 CT fully loaded (pre-surgical baseline).
    let (baseline_rss_mb, baseline_hwm_mb) = read_os_rss_mb();
    let mut peak_rss_mb = baseline_rss_mb;
    let sample_peak = |peak: &mut f64| {
        let (cur, hwm) = read_os_rss_mb();
        *peak = peak.max(cur).max(hwm);
    };

    let mut store = SurgicalMeshStore::default();
    let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels))?;
    let t_ext = Instant::now();
    let (ext, _) = extract_from_volume_grid(
        &mut store,
        &grid,
        None,
        &MeshExtractOptions {
            threshold_hu: 620.0,
            crop: None,
            include_cortex: true,
            smooth_iterations: 0,
            smooth_lambda: 0.5,
            smooth_mu: -0.53,
            smooth_max_disp_mm: 0.25,
            target_triangles: None,
            max_error_mm: None,
            build_bvh: true,
            include_geometry: false,
        },
    )?;
    let extract_ms = t_ext.elapsed().as_secs_f64() * 1000.0;
    sample_peak(&mut peak_rss_mb);

    let (endo_sm, _) = smooth_decimate_handle(
        &mut store,
        &MeshSmoothDecimateRequest {
            handle: ext.endosteum_handle,
            smooth_iterations: 4,
            smooth_lambda: 0.5,
            smooth_mu: -0.53,
            smooth_max_disp_mm: 0.25,
            target_triangles: None,
            max_error_mm: None,
            build_bvh: true,
            include_geometry: false,
        },
    )?;
    sample_peak(&mut peak_rss_mb);

    let cortex_handle = ext.cortex_handle.ok_or("missing cortex handle")?;
    let (sd, _) = smooth_decimate_handle(
        &mut store,
        &MeshSmoothDecimateRequest {
            handle: cortex_handle,
            smooth_iterations: 6,
            smooth_lambda: 0.5,
            smooth_mu: -0.53,
            smooth_max_disp_mm: 0.25,
            target_triangles: Some(120_000),
            max_error_mm: None,
            build_bvh: true,
            include_geometry: false,
        },
    )?;
    sample_peak(&mut peak_rss_mb);

    let (sp1, _) = split_plane_handle(
        &mut store,
        &MeshSplitRequest {
            handle: sd.handle,
            origin: [-103.0, 1.0, 200.0],
            normal: [0.1, -0.15, 0.9836],
            build_bvh: false,
            include_geometry: false,
        },
    )?;
    sample_peak(&mut peak_rss_mb);

    let (sp2, _) = split_plane_handle(
        &mut store,
        &MeshSplitRequest {
            handle: sp1.negative_handle,
            origin: [-108.0, 2.5, 140.0],
            normal: [0.05, 0.1, 0.9937],
            build_bvh: false,
            include_geometry: false,
        },
    )?;
    sample_peak(&mut peak_rss_mb);

    let cl = centerline_handle(
        &mut store,
        &MeshCenterlineRequest {
            handle: endo_sm.handle,
            axis_hint: Some([0.0, 0.0, 1.0]),
            step_mm: 2.0,
            trim_mm: 10.0,
        },
    )?;
    let probe_points: Vec<[f64; 3]> = cl.stations.iter().take(200).map(|s| s.point).collect();
    let _sdf = sdf_query_handle(
        &mut store,
        &MeshSdfRequest {
            handle: endo_sm.handle,
            points: probe_points,
        },
    )?;
    let stl = stl_export_handle(&mut store, &MeshStlRequest { handle: sd.handle })?;
    sample_peak(&mut peak_rss_mb);

    let peak_store_bytes = [
        ext.store_bytes,
        endo_sm.store_bytes,
        sd.store_bytes,
        sp1.store_bytes,
        sp2.store_bytes,
    ]
    .into_iter()
    .max()
    .unwrap_or(0);

    let _ = store.clear();
    let post_release_store_bytes = store.allocated_bytes();
    let (final_rss_mb, final_hwm_mb) = read_os_rss_mb();
    peak_rss_mb = peak_rss_mb.max(final_rss_mb).max(final_hwm_mb);
    let incremental_rss_mb = (peak_rss_mb - baseline_rss_mb.max(baseline_hwm_mb)).max(0.0);

    let report = serde_json::json!({
        "dims": dims,
        "baselineRssMb": (baseline_rss_mb * 100.0).round() / 100.0,
        "peakRssMb": (peak_rss_mb * 100.0).round() / 100.0,
        "incrementalRssMb": (incremental_rss_mb * 100.0).round() / 100.0,
        "peakStoreMb": ((peak_store_bytes as f64 / (1024.0 * 1024.0)) * 100.0).round() / 100.0,
        "extractMs": (extract_ms * 100.0).round() / 100.0,
        "sp1Loops": sp1.cut_loop_count,
        "sp2Loops": sp2.cut_loop_count,
        "sp1Watertight": sp1.positive.watertight && sp1.negative.watertight,
        "sp2Watertight": sp2.positive.watertight && sp2.negative.watertight,
        "stlBytes": stl.len(),
        "postReleaseStoreBytes": post_release_store_bytes,
    });
    writeln!(std::io::stdout().lock(), "{report}")?;
    Ok(())
}
