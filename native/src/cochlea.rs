//! Cochlea reference construction: the modiolar axis, the cochlear frame and the lateral wall from a lumen label,
//! then the basal-turn sizes A and B, wall lengths and the angle reached at a length.
//!
//! A port of `prepare/reference.py` (parameters `ref-v2`, sha256 `e9920c90…`) from the cochlea research repository,
//! where its criteria and results are recorded (`phase0/REFERENCE_PROTOCOL.md`, `phase0/REFERENCE_RESULTS.md`). The
//! axis is the rotation axis of the spiral motion (rotation, translation and uniform scaling) whose velocity field is
//! tangent to the lumen surface, after Wimmer et al. 2019 (arXiv:1907.01870), fitted with robust reweighting.
//!
//! Each step keeps the Python's order of operations and its numpy and scipy defaults, so the two agree to rounding;
//! where they differ, the function says so. Two of numpy's compiled loops (`arange`'s fill and `interp`) fuse a
//! multiply and an add into one rounding on the arm64 Mac that wrote the fixtures; the port fuses them everywhere.
//! `tests/fixtures/cochlea` holds what the Python returns on six phantoms; `against_numpy.rs` checks each numpy and
//! scipy routine against the libraries on random inputs written outside this repository.
//!
//! Not validated for clinical use. The engine's `cochlea` operation runs it on the inner-ear outline the app's research
//! model draws (`request.rs`); nothing else reaches it.

mod axis;
mod curve;
mod linalg;
mod request;
mod signal;
mod volume;
mod wall;

#[cfg(test)]
mod against_numpy;
#[cfg(test)]
mod tests;

use anyhow::{Result, ensure};

pub use axis::{FitDiagnostics, Frame, GateDiagnostics, StartDiagnostics};
pub use curve::{Measures, WallCurve};
pub use request::{MeasureError, MeasureRequest, SceneInputs, measure_request};
pub use volume::Affine;
pub use wall::{CylinderGrid, Stop, Track};

/// The construction's parameters: the same names and defaults as `Params` in the Python.
#[derive(Clone, Debug, PartialEq)]
pub struct Params {
    pub version: String,
    // surface normals
    pub normal_sigma_vox: f64,
    pub crop_margin_mm: f64,
    // axis fit
    /// Start centres: (1 - m) * round window + m * apex landmark.
    pub start_mix: Vec<f64>,
    pub start_ball_mm: Vec<f64>,
    pub eval_ball_mm: f64,
    pub inlier_cos: f64,
    /// |gamma| per radian; a surface of revolution has 0.
    pub pitch_lo: f64,
    pub pitch_hi: f64,
    pub axis_to_mid_mm: f64,
    pub r_rw_lo_mm: f64,
    pub r_rw_hi_mm: f64,
    pub gate_iters: usize,
    pub gate_r_margin_mm: f64,
    pub gate_z_lo_mm: f64,
    pub gate_z_hi_mm: f64,
    pub gate_sector_lo_deg: f64,
    pub gate_sector_hi_deg: f64,
    pub gate_sector_below_z_mm: f64,
    pub irls_iters: usize,
    pub cauchy_k: f64,
    pub max_points: usize,
    // cylindrical resampling
    pub cyl_dr_mm: f64,
    pub cyl_dz_mm: f64,
    pub cyl_r_pad_mm: f64,
    pub cyl_z_lo_mm: f64,
    pub cyl_z_hi_mm: f64,
    // lateral wall tracking
    pub start_deg: i32,
    pub start_r_slack_mm: f64,
    /// A measured wall lies within this of the trend; also where a joined section is cut.
    pub jump_mm: f64,
    /// Backward track only: the vestibule joining shows as an area jump.
    pub area_ratio: f64,
    /// A bulge in a joined section counts within this of the expected height.
    pub z_band_mm: f64,
    /// A bulge counts if it stands out of the outer edge by this many voxels.
    pub prominence_vox: f64,
    /// A turn lies inside the same turn one lap earlier by at least this...
    pub nest_r_mm: f64,
    /// ...and above it by at least this.
    pub nest_z_mm: f64,
    pub trend_deg: usize,
    /// More degrees than this in a row without a measured wall end the track.
    pub max_carried_deg: usize,
    /// Fewer measured degrees than this in a row, between carried ones, count as carried.
    pub min_run_deg: usize,
    pub min_join_deg: i32,
    pub max_deg: i32,
    // measures
    pub smooth_window_deg: usize,
    pub claimed_deg: i32,
}

impl Default for Params {
    fn default() -> Self {
        Self {
            version: "ref-v2".into(),
            normal_sigma_vox: 1.0,
            crop_margin_mm: 2.0,
            start_mix: vec![0.5, 0.7, 0.85],
            start_ball_mm: vec![3.5, 4.5, 5.5],
            eval_ball_mm: 6.5,
            inlier_cos: 0.25,
            pitch_lo: 0.03,
            pitch_hi: 0.20,
            axis_to_mid_mm: 4.5,
            r_rw_lo_mm: 3.0,
            r_rw_hi_mm: 8.0,
            gate_iters: 3,
            gate_r_margin_mm: 0.5,
            gate_z_lo_mm: -0.6,
            gate_z_hi_mm: 7.0,
            gate_sector_lo_deg: -110.0,
            gate_sector_hi_deg: -5.0,
            gate_sector_below_z_mm: 1.0,
            irls_iters: 25,
            cauchy_k: 2.0,
            max_points: 60000,
            cyl_dr_mm: 0.05,
            cyl_dz_mm: 0.05,
            cyl_r_pad_mm: 1.0,
            cyl_z_lo_mm: -3.0,
            cyl_z_hi_mm: 7.5,
            start_deg: 90,
            start_r_slack_mm: 0.6,
            jump_mm: 0.25,
            area_ratio: 1.5,
            z_band_mm: 0.45,
            prominence_vox: 0.75,
            nest_r_mm: 0.3,
            nest_z_mm: 0.3,
            trend_deg: 60,
            max_carried_deg: 90,
            min_run_deg: 5,
            min_join_deg: 30,
            max_deg: 1150,
            smooth_window_deg: 61,
            claimed_deg: 720,
        }
    }
}

/// A boolean lumen volume, C order: voxel (i, j, k) is `data[(i * shape[1] + j) * shape[2] + k]`.
#[derive(Clone, Debug)]
pub struct Mask {
    pub shape: [usize; 3],
    pub data: Vec<bool>,
}

impl Mask {
    pub fn new(shape: [usize; 3], data: Vec<bool>) -> Result<Self> {
        ensure!(
            shape.iter().try_fold(1usize, |n, &d| n.checked_mul(d)) == Some(data.len()),
            "the mask holds {} voxels, not the {shape:?} its shape needs",
            data.len()
        );
        Ok(Self { shape, data })
    }
}

/// Every stage of the construction, kept: frame, fit diagnostics, the resampled lumen, the track, the wall.
#[derive(Clone, Debug)]
pub struct Trace {
    pub frame: Frame,
    pub fit: FitDiagnostics,
    pub cyl: CylinderGrid,
    pub track: Track,
    pub curve: WallCurve,
}

/// What a trace is reported as: frame, fit diagnostics, how the track went, the measures.
#[derive(Clone, Debug)]
pub struct Summary {
    pub params: Params,
    pub frame: Frame,
    pub fit: FitDiagnostics,
    pub track: TrackSummary,
    pub measures: Measures,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TrackSummary {
    pub stop_forward: Stop,
    pub stop_backward: Stop,
    pub tracked_from_deg: i32,
    pub tracked_to_deg: i32,
    pub carried_deg_to_360: usize,
    pub carried_deg_to_720: usize,
    /// First and last degree of each run of carried degrees.
    pub carried_runs: Vec<(usize, usize)>,
    pub longest_carried_run_deg: usize,
    pub joined_deg: usize,
}

/// The full construction. `mask` is the lumen to use (one class or several merged), `affine` maps voxel indices to
/// world mm, `round_window` and `apex` are world mm. Hygiene: the largest 26-connected component. `apex` only places
/// the regions the axis fit starts from; it does not enter the axis.
///
/// The Python's `start_mix` and `start_ball_mm` overrides are the fields of the same names in `p`.
pub fn trace(
    mask: &Mask,
    affine: &Affine,
    round_window: [f64; 3],
    apex: [f64; 3],
    p: &Params,
) -> Result<Trace> {
    let (sub, aff) = volume::crop_mask(mask, affine, p.crop_margin_mm)?;
    let sub = volume::largest_component(&sub);
    let surface = volume::surface_points(&sub, &aff, p.normal_sigma_vox)?;
    let (frame, fit) = axis::fit_axis(&surface, round_window, apex, p)?;
    // Not in the Python. The cylinder grid grows with the round window's distance from the axis (1000 mm would ask for
    // 1.5e9 samples), and twice the top of its plausible range is no cochlea.
    ensure!(
        frame.r_rw <= 2.0 * p.r_rw_hi_mm,
        "the round window lies {:.1} mm from the axis, more than {} mm",
        frame.r_rw,
        2.0 * p.r_rw_hi_mm
    );
    let cyl = wall::cyl_sample(&sub, &aff, &frame, p)?;
    let vox_mm = volume::spacing(&aff)
        .into_iter()
        .fold(f64::NEG_INFINITY, f64::max);
    let track = wall::track_wall(&cyl, frame.r_rw, p, vox_mm)?;
    let curve = curve::wall_curve(&track, frame.r_rw, p)?;
    Ok(Trace {
        frame,
        fit,
        cyl,
        track,
        curve,
    })
}

/// The Python's `summarize` without the rounded copy of the wall; the wall itself is `t.curve`.
pub fn summarize(t: &Trace, p: &Params) -> Summary {
    let cv = &t.curve;
    let runs = curve::runs(&cv.carried);
    let carried_to = |deg: usize| cv.carried.iter().take(deg + 1).filter(|&&c| c).count();
    Summary {
        params: p.clone(),
        frame: t.frame.clone(),
        fit: t.fit.clone(),
        track: TrackSummary {
            stop_forward: t.track.stop_forward,
            stop_backward: t.track.stop_backward,
            tracked_from_deg: t.track.theta.iter().copied().min().unwrap_or(0),
            tracked_to_deg: cv.end_deg,
            carried_deg_to_360: carried_to(360),
            carried_deg_to_720: carried_to(720),
            longest_carried_run_deg: runs.iter().map(|&(a, b)| b - a + 1).max().unwrap_or(0),
            carried_runs: runs,
            joined_deg: t.track.joined_deg,
        },
        measures: curve::measures(cv),
    }
}

/// `trace` then `summarize`.
#[cfg(test)]
fn construct(
    mask: &Mask,
    affine: &Affine,
    round_window: [f64; 3],
    apex: [f64; 3],
    p: &Params,
) -> Result<Summary> {
    Ok(summarize(&trace(mask, affine, round_window, apex, p)?, p))
}

/// Angle between two axes, in degrees, and their distance at the round-window level of the first, in mm.
#[cfg(test)]
fn axis_difference(a: &Frame, b: &Frame) -> (f64, f64) {
    let angle = linalg::dot(a.z, b.z)
        .abs()
        .clamp(-1.0, 1.0)
        .acos()
        .to_degrees();
    let d = linalg::sub(a.origin, b.origin);
    let perp = linalg::sub(d, linalg::scale(b.z, linalg::dot(d, b.z)));
    (angle, linalg::norm(perp))
}
