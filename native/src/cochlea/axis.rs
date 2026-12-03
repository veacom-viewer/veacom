//! The axis: a robust fit of the spiral motion tangent to the lumen surface, from several starting regions, then
//! refined on cylinder gates in its own frame.

use anyhow::{Result, bail};

use super::Params;
use super::linalg::{
    V3, add, cross, dot, mean, mean_rows, median, norm, scale, solve, sub, symmetric_eigen,
};
use super::volume::Surface;

/// Spiral motion v(p) = cbar + c x p + gamma p with |c| = 1, about `m0`.
#[derive(Clone, Debug)]
pub(crate) struct SpiralFit {
    pub c: V3,
    pub cbar: V3,
    pub gamma: f64,
    pub p0: V3,
    pub m0: V3,
    pub resid_scale: f64,
    pub inlier_fraction: f64,
}

/// The cochlear frame: z toward the point the spiral converges on, origin the round window projected on the axis,
/// x toward the round window, y so that angles increase the way the spiral shrinks.
#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub origin: V3,
    pub x: V3,
    pub y: V3,
    pub z: V3,
    pub r_rw: f64,
    /// Turning counter-clockwise about z shrinks toward the apex: a right ear.
    pub ccw: bool,
    pub p0: V3,
    pub pitch_ratio: f64,
}

/// One starting region. The Python rounds `pitch` to 4 decimals and `axis_to_mid_mm` and `r_rw` to 3 here; this
/// keeps them whole. The sign of `pitch` follows the arbitrary sign of an eigenvector.
#[derive(Clone, Debug, PartialEq)]
pub struct StartDiagnostics {
    pub mix: f64,
    pub ball_mm: f64,
    pub n: usize,
    pub pitch: f64,
    pub axis_to_mid_mm: f64,
    pub r_rw: f64,
    pub plausible: bool,
    pub inliers: usize,
}

/// One gate refinement; `inliers` is a fraction here, as in the Python.
#[derive(Clone, Debug, PartialEq)]
pub struct GateDiagnostics {
    pub n: usize,
    pub resid_scale: f64,
    pub inliers: f64,
    pub pitch: f64,
    pub r_rw: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FitDiagnostics {
    pub surface_points: usize,
    pub starts: Vec<StartDiagnostics>,
    pub gates: Vec<GateDiagnostics>,
    pub start_plausible: bool,
    pub final_plausible: bool,
}

type Row = [f64; 7];

fn velocity(cbar: V3, c: V3, gamma: f64, q: V3) -> V3 {
    add(add(cbar, cross(c, q)), scale(q, gamma))
}

/// Robust fit of the spiral motion tangent to the oriented points: the 7x7 normal matrix is reduced to the 3x3
/// Schur complement for c, whose smallest eigenvector is c; Cauchy weights then down-weight points whose normal
/// is not perpendicular to the motion.
pub(crate) fn fit_spiral(
    points: &[V3],
    normals: &[V3],
    iters: usize,
    cauchy_k: f64,
) -> Result<SpiralFit> {
    if iters == 0 || points.is_empty() {
        bail!("the spiral fit needs points and at least one iteration");
    }
    let m0 = mean_rows(points);
    let q: Vec<V3> = points.iter().map(|p| sub(*p, m0)).collect();
    let rows: Vec<Row> = q
        .iter()
        .zip(normals)
        .map(|(q, n)| {
            let c = cross(*q, *n);
            [c[0], c[1], c[2], n[0], n[1], n[2], dot(*q, *n)]
        })
        .collect();
    let n_pts = points.len();
    let mut w = vec![1.0; n_pts];
    let (mut c, mut cbar, mut gamma) = ([0.0; 3], [0.0; 3], 0.0);
    let mut e = vec![0.0; n_pts];
    let mut s = 0.0;
    let mut speed = vec![0.0; n_pts];
    for _ in 0..iters {
        let mut m = [[0.0; 7]; 7];
        for (row, &wi) in rows.iter().zip(&w) {
            for a in 0..7 {
                let ra = row[a] * wi;
                for b in 0..7 {
                    m[a][b] += ra * row[b];
                }
            }
        }
        let m11: [[f64; 3]; 3] = std::array::from_fn(|a| std::array::from_fn(|b| m[a][b]));
        let m12: [[f64; 4]; 3] = std::array::from_fn(|a| std::array::from_fn(|b| m[a][3 + b]));
        let m22: [[f64; 4]; 4] = std::array::from_fn(|a| std::array::from_fn(|b| m[3 + a][3 + b]));
        let m12t: [[f64; 3]; 4] = std::array::from_fn(|b| std::array::from_fn(|a| m12[a][b]));
        let x = solve(m22, m12t)?;
        let schur: [[f64; 3]; 3] = std::array::from_fn(|a| {
            std::array::from_fn(|b| {
                m11[a][b] - (0..4).fold(0.0, |acc, t| acc + m12[a][t] * x[t][b])
            })
        });
        let sym: [[f64; 3]; 3] =
            std::array::from_fn(|a| std::array::from_fn(|b| (schur[a][b] + schur[b][a]) / 2.0));
        let (vals, vecs) = symmetric_eigen(sym);
        let mut j = 0;
        for k in 1..3 {
            if vals[k] < vals[j] {
                j = k;
            }
        }
        c = [vecs[0][j], vecs[1][j], vecs[2][j]];
        let rhs: [[f64; 1]; 4] =
            std::array::from_fn(|t| [(0..3).fold(0.0, |acc, a| acc + m12[a][t] * c[a])]);
        let rest = solve(m22, rhs)?;
        cbar = [-rest[0][0], -rest[1][0], -rest[2][0]];
        gamma = -rest[3][0];
        let coef = [c[0], c[1], c[2], cbar[0], cbar[1], cbar[2], gamma];
        for (i, (row, qi)) in rows.iter().zip(&q).enumerate() {
            speed[i] = norm(velocity(cbar, c, gamma, *qi)) + 1e-9;
            e[i] = row.iter().zip(coef).fold(0.0, |acc, (r, k)| acc + r * k) / speed[i];
        }
        let centre = median(&e);
        let spread: Vec<f64> = e.iter().map(|v| (v - centre).abs()).collect();
        s = 1.4826 * median(&spread) + 1e-4;
        let ks = cauchy_k * s;
        for i in 0..n_pts {
            w[i] = 1.0 / (speed[i] * speed[i]) / (1.0 + (e[i] / ks) * (e[i] / ks));
        }
        let wm = mean(&w);
        for wi in &mut w {
            *wi /= wm;
        }
    }
    let a = [
        [gamma, -c[2], c[1]],
        [c[2], gamma, -c[0]],
        [-c[1], c[0], gamma],
    ];
    let p = solve(a, [[-cbar[0]], [-cbar[1]], [-cbar[2]]])?;
    let p0 = add([p[0][0], p[1][0], p[2][0]], m0);
    let inliers = e.iter().filter(|v| v.abs() < 2.5 * s).count();
    Ok(SpiralFit {
        c,
        cbar,
        gamma,
        p0,
        m0,
        resid_scale: s,
        inlier_fraction: inliers as f64 / n_pts as f64,
    })
}

/// z toward the point the spiral converges on; origin = round window projected on the axis; x toward it.
pub(crate) fn make_frame(fit: &SpiralFit, rw: V3, centroid: V3) -> Frame {
    let s = if dot(sub(fit.p0, centroid), fit.c) >= 0.0 {
        1.0
    } else {
        -1.0
    };
    let z = scale(fit.c, s);
    let origin = add(fit.p0, scale(z, dot(sub(rw, fit.p0), z)));
    let x = sub(rw, origin);
    let r_rw = norm(x);
    let x = x.map(|v| v / r_rw);
    let ccw = fit.gamma * s < 0.0;
    let y = if ccw {
        cross(z, x)
    } else {
        cross(z, x).map(|v| -v)
    };
    Frame {
        origin,
        x,
        y,
        z,
        r_rw,
        ccw,
        p0: fit.p0,
        pitch_ratio: fit.gamma * s,
    }
}

/// Radius, angle in degrees and height of a point in the frame.
pub(crate) fn cylindrical(p: V3, fr: &Frame) -> (f64, f64, f64) {
    let d = sub(p, fr.origin);
    let (px, py, pz) = (dot(d, fr.x), dot(d, fr.y), dot(d, fr.z));
    (px.hypot(py), py.atan2(px).to_degrees(), pz)
}

fn cos_residual(fit: &SpiralFit, p: V3, n: V3) -> f64 {
    let v = velocity(fit.cbar, fit.c, fit.gamma, sub(p, fit.m0));
    dot(v, n) / (norm(v) + 1e-9)
}

/// The indices a selection keeps. Above `max_points` the Python draws a random subset (`default_rng(0)`); this
/// takes evenly spaced ones instead. No fixture reaches the limit.
fn pick(selected: Vec<usize>, max_points: usize) -> Vec<usize> {
    if selected.len() <= max_points {
        return selected;
    }
    let n = selected.len() as u64;
    // In u64: the browser engine's usize has 32 bits, and i * n would pass its top from 71,584 points.
    (0..max_points)
        .map(|i| selected[(i as u64 * n / max_points as u64) as usize])
        .collect()
}

fn within(points: &[V3], centre: V3, radius: f64) -> Vec<usize> {
    (0..points.len())
        .filter(|&i| norm(sub(points[i], centre)) <= radius)
        .collect()
}

fn gather(idx: &[usize], from: &[V3]) -> Vec<V3> {
    idx.iter().map(|&i| from[i]).collect()
}

/// Several starting regions between the round window and the apex landmark; the plausible spiral with most inliers
/// is kept, then refined on cylinder gates in its own frame. A semicircular canal is a surface of revolution and
/// fits a motion with no scaling perfectly, so a start is plausible only if its scaling per radian is in the range
/// of a cochlea and its axis passes near the cochlea.
pub(crate) fn fit_axis(
    surface: &Surface,
    rw: V3,
    apex: V3,
    p: &Params,
) -> Result<(Frame, FitDiagnostics)> {
    let (pts, nrm) = (&surface.points, &surface.normals);
    let mid = add(rw, apex).map(|v| v / 2.0);
    let ev = pick(within(pts, mid, p.eval_ball_mm), p.max_points);
    let mut diag = FitDiagnostics {
        surface_points: pts.len(),
        starts: Vec::new(),
        gates: Vec::new(),
        start_plausible: false,
        final_plausible: false,
    };
    let mut best: Option<((bool, usize), Frame)> = None;
    let mut last_fit: Option<SpiralFit> = None;
    for &m in &p.start_mix {
        let centre = add(scale(rw, 1.0 - m), scale(apex, m));
        for &ball in &p.start_ball_mm {
            let idx = pick(within(pts, centre, ball), p.max_points);
            if idx.len() < 500 {
                continue;
            }
            let sel = gather(&idx, pts);
            let fit = fit_spiral(&sel, &gather(&idx, nrm), p.irls_iters, p.cauchy_k)?;
            let fr = make_frame(&fit, rw, mean_rows(&sel));
            let d = sub(mid, fr.origin);
            let off = norm(sub(d, scale(fr.z, dot(d, fr.z))));
            let ok = p.pitch_lo <= fit.gamma.abs()
                && fit.gamma.abs() <= p.pitch_hi
                && off <= p.axis_to_mid_mm
                && p.r_rw_lo_mm <= fr.r_rw
                && fr.r_rw <= p.r_rw_hi_mm;
            let score = ev
                .iter()
                .filter(|&&i| cos_residual(&fit, pts[i], nrm[i]).abs() < p.inlier_cos)
                .count();
            diag.starts.push(StartDiagnostics {
                mix: m,
                ball_mm: ball,
                n: idx.len(),
                pitch: fit.gamma,
                axis_to_mid_mm: off,
                r_rw: fr.r_rw,
                plausible: ok,
                inliers: score,
            });
            let key = (ok, score);
            if best.as_ref().is_none_or(|(k, _)| key > *k) {
                best = Some((key, fr));
            }
            last_fit = Some(fit);
        }
    }
    let Some(((plausible, _), mut fr)) = best else {
        bail!("no starting region held enough surface points");
    };
    diag.start_plausible = plausible;
    for it in 0..p.gate_iters {
        let sel: Vec<usize> = (0..pts.len())
            .filter(|&i| {
                let (r, phi, zz) = cylindrical(pts[i], &fr);
                r <= fr.r_rw + p.gate_r_margin_mm
                    && zz >= p.gate_z_lo_mm
                    && zz <= p.gate_z_hi_mm
                    && !(phi >= p.gate_sector_lo_deg
                        && phi <= p.gate_sector_hi_deg
                        && zz < p.gate_sector_below_z_mm)
            })
            .collect();
        let idx = pick(sel, p.max_points);
        if idx.len() < 500 {
            bail!("too few surface points in gate {it}: {}", idx.len());
        }
        let chosen = gather(&idx, pts);
        let fit = fit_spiral(&chosen, &gather(&idx, nrm), p.irls_iters, p.cauchy_k)?;
        fr = make_frame(&fit, rw, mean_rows(&chosen));
        diag.gates.push(GateDiagnostics {
            n: idx.len(),
            resid_scale: fit.resid_scale,
            inliers: fit.inlier_fraction,
            pitch: fit.gamma,
            r_rw: fr.r_rw,
        });
        last_fit = Some(fit);
    }
    // As in the Python, the last fit made decides: the last gate's, or with no gates the last start's (not the best's).
    let gamma = last_fit.map_or(f64::NAN, |f| f.gamma.abs());
    diag.final_plausible = p.pitch_lo <= gamma
        && gamma <= p.pitch_hi
        && p.r_rw_lo_mm <= fr.r_rw
        && fr.r_rw <= p.r_rw_hi_mm;
    Ok((fr, diag))
}
