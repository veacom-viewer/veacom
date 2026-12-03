//! The lateral wall: the lumen resampled on half-planes through the axis, one degree apart, and one cross-section
//! followed from half-plane to half-plane.

use std::collections::HashMap;

use anyhow::{Context, Result, bail, ensure};

use super::axis::Frame;
use super::curve::runs;
use super::linalg::{V3, mean, median, solve};
use super::signal::{find_peaks, median3, slope};
use super::volume::Affine;
use super::{Mask, Params};

/// The mask, interpolated, on an (angle, radius, height) grid in the frame: `data[(phi * rs.len() + i) * zs.len() +
/// j]` for whole degrees `phi`. Lumen is where the value is at least 0.5.
#[derive(Clone, Debug)]
pub struct CylinderGrid {
    pub data: Vec<f32>,
    pub rs: Vec<f64>,
    pub zs: Vec<f64>,
}

impl CylinderGrid {
    fn plane(&self) -> usize {
        self.rs.len() * self.zs.len()
    }

    pub fn slice(&self, deg: usize) -> &[f32] {
        &self.data[deg * self.plane()..(deg + 1) * self.plane()]
    }
}

/// numpy's `arange` for floats: `ceil((stop - start) / step)` values, the third on from `start + i * delta` with
/// `delta` the difference of the first two. numpy's compiled fill fuses that into one rounding where the platform has
/// a fused multiply-add, as on the arm64 Mac that wrote the fixtures; `mul_add` does so everywhere. The last bit
/// matters: where the lumen touches the array's face the samples are exactly 0 and 1, outer edges fall on the radius
/// grid, and `blob_stats` compares them for equality within two steps.
pub(crate) fn arange(start: f64, stop: f64, step: f64) -> Result<Vec<f64>> {
    ensure!(step != 0.0, "arange: the step is 0");
    let len = ((stop - start) / step).ceil();
    ensure!(
        len.is_finite(),
        "arange: cannot compute the length of {start}..{stop} by {step}"
    );
    let len = if len > 0.0 { len as usize } else { 0 };
    let mut out = Vec::new();
    out.try_reserve_exact(len)?;
    if len > 0 {
        out.push(start);
    }
    if len > 1 {
        let second = start + step;
        let delta = second - start;
        out.push(second);
        out.extend((2..len).map(|i| (i as f64).mul_add(delta, start)));
    }
    Ok(out)
}

/// scipy's `map_coordinates(mask, c, order=1, mode="constant", cval=0)`: 0 where any coordinate lies outside
/// [0, n - 1], otherwise trilinear, the weights multiplied in axis order.
pub(super) fn trilinear(mask: &Mask, c: V3) -> f64 {
    let n = mask.shape;
    let mut i0 = [0usize; 3];
    let mut w = [[0.0; 2]; 3];
    for a in 0..3 {
        if !(c[a] >= 0.0 && c[a] <= (n[a] - 1) as f64) {
            return 0.0;
        }
        let f = c[a].floor();
        i0[a] = f as usize;
        let w0 = 1.0 - (c[a] - f);
        w[a] = [w0, 1.0 - w0];
    }
    let mut acc = 0.0;
    for da in 0..2 {
        let ia = (i0[0] + da).min(n[0] - 1);
        for db in 0..2 {
            let ib = (i0[1] + db).min(n[1] - 1);
            for dc in 0..2 {
                let ic = (i0[2] + dc).min(n[2] - 1);
                if mask.data[(ia * n[1] + ib) * n[2] + ic] {
                    acc += w[0][da] * w[1][db] * w[2][dc];
                }
            }
        }
    }
    acc
}

/// The inverse of the affine: `solve` against the identity.
fn invert(aff: &Affine) -> Result<Affine> {
    let ident: Affine =
        std::array::from_fn(|r| std::array::from_fn(|c| f64::from(u8::from(r == c))));
    solve(*aff, ident)
}

/// The mask on the cylinder grid of the frame.
pub(crate) fn cyl_sample(
    mask: &Mask,
    aff: &Affine,
    fr: &Frame,
    p: &Params,
) -> Result<CylinderGrid> {
    let rs = arange(p.cyl_dr_mm / 2.0, fr.r_rw + p.cyl_r_pad_mm, p.cyl_dr_mm)?;
    let zs = arange(p.cyl_z_lo_mm, p.cyl_z_hi_mm, p.cyl_dz_mm)?;
    ensure!(
        rs.len() >= 2 && !zs.is_empty(),
        "the cylinder grid is empty"
    );
    let inv = invert(aff)?;
    let mut data = Vec::new();
    let samples = rs
        .len()
        .checked_mul(zs.len())
        .and_then(|n| n.checked_mul(360));
    data.try_reserve_exact(samples.context("the cylinder grid is too large")?)?;
    for phi in 0..360 {
        let ph = f64::from(phi).to_radians();
        let (cos, sin) = (ph.cos(), ph.sin());
        for &r in &rs {
            let (a, b) = (r * cos, r * sin);
            for &z in &zs {
                let pt: V3 = std::array::from_fn(|d| {
                    ((fr.origin[d] + a * fr.x[d]) + b * fr.y[d]) + z * fr.z[d]
                });
                let vox: V3 = std::array::from_fn(|e| {
                    ((pt[0] * inv[e][0] + pt[1] * inv[e][1]) + pt[2] * inv[e][2]) + inv[e][3]
                });
                data.push(trilinear(mask, vox) as f32);
            }
        }
    }
    Ok(CylinderGrid { data, rs, zs })
}

/// Face-connected components (scipy's default `label` in 2D), numbered by their first pixel in C order.
pub(super) fn label(on: impl Fn(usize) -> bool, nr: usize, nz: usize) -> (Vec<u32>, u32) {
    let mut lab = vec![0u32; nr * nz];
    let mut next = 0u32;
    let mut stack = Vec::new();
    for seed in 0..nr * nz {
        if lab[seed] != 0 || !on(seed) {
            continue;
        }
        next += 1;
        lab[seed] = next;
        stack.push(seed);
        while let Some(v) = stack.pop() {
            let (i, j) = (v / nz, v % nz);
            let mut visit = |w: usize| {
                if lab[w] == 0 && on(w) {
                    lab[w] = next;
                    stack.push(w);
                }
            };
            if i > 0 {
                visit(v - nz);
            }
            if i + 1 < nr {
                visit(v + nz);
            }
            if j > 0 {
                visit(v - 1);
            }
            if j + 1 < nz {
                visit(v + 1);
            }
        }
    }
    (lab, next)
}

/// Pixels of each label, in C order; index 0 is unused.
fn members(lab: &[u32], n: u32) -> Vec<Vec<usize>> {
    let mut out = vec![Vec::new(); n as usize + 1];
    for (v, &l) in lab.iter().enumerate() {
        if l > 0 {
            out[l as usize].push(v);
        }
    }
    out
}

/// How many pixels of `blob` carry each label of `lab` (index = label, 0 not counted).
fn overlap(blob: &[usize], lab: &[u32], n: u32) -> Vec<usize> {
    let mut counts = vec![0usize; n as usize + 1];
    for &v in blob {
        counts[lab[v] as usize] += 1;
    }
    counts[0] = 0;
    counts
}

/// numpy's `bincount(hit).argmax()`: the label most of `blob` falls on, the lowest of a tie; None if none.
fn most_overlapping(counts: &[usize]) -> Option<u32> {
    let mut best = 0;
    for (l, &c) in counts.iter().enumerate().skip(1) {
        if c > counts[best] {
            best = l;
        }
    }
    (counts[best] > 0).then_some(best as u32)
}

/// Row by row (one row per height): the outer edge of a cross-section at the 0.5 level between grid points, and
/// whether bone lies beyond it. Where it does not, the lumen continues past the blob, which was cut there.
fn outer_edge(
    blob: &[usize],
    val: &[f32],
    rs: &[f64],
    nz: usize,
) -> (Vec<usize>, Vec<f64>, Vec<bool>) {
    let nr = rs.len();
    let dr = rs[1] - rs[0];
    let mut outer = vec![usize::MAX; nz];
    for &v in blob {
        let (i, j) = (v / nz, v % nz);
        if outer[j] == usize::MAX || i > outer[j] {
            outer[j] = i;
        }
    }
    let rows: Vec<usize> = (0..nz).filter(|&j| outer[j] != usize::MAX).collect();
    let mut r_o = Vec::with_capacity(rows.len());
    let mut wall = Vec::with_capacity(rows.len());
    for &j in &rows {
        let i = outer[j];
        let v0 = val[i * nz + j];
        let v1 = val[(i + 1).min(nr - 1) * nz + j];
        let frac = ((v0 - 0.5) / (v0 - v1).max(1e-6)).clamp(0.0, 1.0);
        r_o.push(rs[i] + dr * f64::from(frac));
        wall.push(v1 < 0.5);
    }
    (rows, r_o, wall)
}

#[derive(Clone, Copy, Debug)]
pub(super) struct BlobStats {
    pub(super) r_out: f64,
    pub(super) z_out: f64,
    pub(super) area: usize,
}

/// Outer wall of a cross-section that stands on its own: its outermost point, and the height of that point.
pub(super) fn blob_stats(blob: &[usize], val: &[f32], rs: &[f64], zs: &[f64]) -> BlobStats {
    let dr = rs[1] - rs[0];
    let (rows, mut r_o, _) = outer_edge(blob, val, rs, zs.len());
    if rows.len() >= 3 {
        // a one-row spike does not set the wall
        r_o = median3(&r_o);
    }
    let mut k = 0;
    for (i, &r) in r_o.iter().enumerate() {
        if r > r_o[k] {
            k = i;
        }
    }
    let near: Vec<f64> = rows
        .iter()
        .zip(&r_o)
        .filter(|&(_, &r)| r >= r_o[k] - 2.0 * dr)
        .map(|(&j, _)| zs[j])
        .collect();
    BlobStats {
        r_out: r_o[k],
        z_out: mean(&near),
        area: blob.len(),
    }
}

/// (radius, height) of each bulge in the outer edge of a cross-section that was cut at a radius. A bulge is a local
/// maximum that stands out by `prominence` on both sides. Rows where the lumen continues past the cut are higher
/// ground, so an edge that only falls away from the cut has no bulge. The section's own floor and roof are low ground.
pub(super) fn edge_bulges(
    piece: &[usize],
    val: &[f32],
    rs: &[f64],
    zs: &[f64],
    prominence: f64,
) -> Vec<(f64, f64)> {
    let dr = rs[1] - rs[0];
    let (rows, r_o, wall) = outer_edge(piece, val, rs, zs.len());
    let (high, low) = (1e3, -1e3);
    let first = rows[0];
    let mut full = vec![low; rows[rows.len() - 1] - first + 3];
    for ((&j, &r), &w) in rows.iter().zip(&r_o).zip(&wall) {
        full[j - first + 1] = if w { r } else { high };
    }
    let full = median3(&full);
    let mut out = Vec::new();
    for k in find_peaks(&full, prominence) {
        if !(low < full[k] && full[k] < high) {
            continue;
        }
        let floor = full[k] - 2.0 * dr;
        let (mut lo, mut hi) = (k, k);
        while floor <= full[lo - 1] && full[lo - 1] < high {
            lo -= 1;
        }
        while floor <= full[hi + 1] && full[hi + 1] < high {
            hi += 1;
        }
        out.push((full[k], mean(&zs[first + lo - 1..first + hi])));
    }
    out
}

/// Why a track stopped, in the Python's words.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    EndOfLumen,
    Limit,
    WallJump,
    AreaJump,
    WallDrop,
    NotInsideAndAbove,
    NoWallToMeasure,
}

#[cfg(test)]
impl Stop {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::EndOfLumen => "end of lumen",
            Self::Limit => "limit",
            Self::WallJump => "wall jump",
            Self::AreaJump => "area jump",
            Self::WallDrop => "wall drop",
            Self::NotInsideAndAbove => "not inside and above the turn below",
            Self::NoWallToMeasure => "no wall to measure",
        }
    }
}

/// The raw track, sorted by angle: wall radius and height at each whole degree, and whether the degree was carried
/// (its value is the trend's, not a measurement).
#[derive(Clone, Debug, PartialEq)]
pub struct Track {
    pub theta: Vec<i32>,
    pub r: Vec<f64>,
    pub z: Vec<f64>,
    pub carried: Vec<bool>,
    pub stop_forward: Stop,
    pub stop_backward: Stop,
    pub joined_deg: usize,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Row {
    pub(super) theta: i32,
    pub(super) r: f64,
    pub(super) z: f64,
    pub(super) carried: bool,
}

/// A few measured degrees between carried ones are not trusted: runs shorter than `min_run_deg` count as carried.
/// The track then ends before the first carried run longer than `max_carried_deg`, and on a measured degree.
pub(super) fn settle(rows: Vec<Row>, p: &Params) -> Vec<Row> {
    if rows.is_empty() {
        return rows;
    }
    let mut c: Vec<bool> = rows.iter().map(|r| r.carried).collect();
    let measured: Vec<bool> = c.iter().map(|&x| !x).collect();
    for (lo, hi) in runs(&measured) {
        // the first run continues the start section: kept
        if lo > 0 && hi - lo + 1 < p.min_run_deg {
            c[lo..=hi].fill(true);
        }
    }
    let mut end = c.len();
    for (lo, hi) in runs(&c) {
        if hi - lo + 1 > p.max_carried_deg {
            end = lo;
            break;
        }
    }
    while end > 0 && c[end - 1] {
        end -= 1;
    }
    rows.into_iter()
        .zip(c)
        .take(end)
        .map(|(row, carried)| Row { carried, ..row })
        .collect()
}

/// Wall radius and height expected at `theta`: a line through the last measured samples, slope bounded. The line,
/// not the last sample, carries the prediction, so one step cannot drag it.
fn predict(hist: &[(f64, f64, f64)], theta: i32, trend: usize) -> (f64, f64) {
    // Python's hist[-0:] is the whole list.
    let h = &hist[if trend == 0 {
        0
    } else {
        hist.len().saturating_sub(trend)
    }..];
    if h.len() >= 10 {
        let t: Vec<f64> = h.iter().map(|s| s.0).collect();
        let r: Vec<f64> = h.iter().map(|s| s.1).collect();
        let z: Vec<f64> = h.iter().map(|s| s.2).collect();
        let sr = slope(&t, &r).clamp(-0.02, 0.005);
        let sz = slope(&t, &z).clamp(-0.01, 0.02);
        let dt = f64::from(theta) - mean(&t);
        return (mean(&r) + sr * dt, mean(&z) + sz * dt);
    }
    let last = h[h.len() - 1];
    (last.1, last.2)
}

struct Slices<'a> {
    cyl: &'a CylinderGrid,
    labels: Vec<Option<(Vec<u32>, u32)>>,
}

impl Slices<'_> {
    fn comps(&mut self, deg: usize) -> &(Vec<u32>, u32) {
        let cyl = self.cyl;
        self.labels[deg].get_or_insert_with(|| {
            let sl = cyl.slice(deg);
            label(|v| sl[v] >= 0.5, cyl.rs.len(), cyl.zs.len())
        })
    }
}

/// Follow one lumen cross-section from half-plane to half-plane, back toward 0 deg and forward to the apex.
///
/// Going forward, a degree is *measured* when the tracked turn has a cross-section of its own, or, where it is
/// joined to a turn outside it, when its outer edge still shows a bulge of its own. Otherwise the degree is
/// *carried*: the track goes on along the trend of the measured samples and the value is not used. The track ends
/// at the last measured degree once more than `max_carried_deg` in a row are carried. A turn must also lie inside
/// and above the same turn one lap earlier; where it does not, the track ends.
pub(crate) fn track_wall(cyl: &CylinderGrid, r_rw: f64, p: &Params, vox_mm: f64) -> Result<Track> {
    let (rs, zs) = (&cyl.rs, &cyl.zs);
    let nz = zs.len();
    let prominence = p.prominence_vox * vox_mm;
    // The Python would take a negative start through numpy's negative indexing; it is refused here.
    ensure!((0..360).contains(&p.start_deg), "start_deg must be 0..360");
    let start = p.start_deg;
    let mut slices = Slices {
        cyl,
        labels: vec![None; 360],
    };

    let (lab, n) = slices.comps(start as usize).clone();
    let start_val = cyl.slice(start as usize);
    let mut best: Option<Vec<usize>> = None;
    let mut best_r = -1.0;
    for b in members(&lab, n).into_iter().skip(1) {
        let st = blob_stats(&b, start_val, rs, zs);
        let heights: Vec<f64> = b.iter().map(|&v| zs[v % nz]).collect();
        let zc = mean(&heights);
        if st.area >= 20
            && st.r_out <= r_rw + p.start_r_slack_mm
            && (-2.0..=3.0).contains(&zc)
            && st.r_out > best_r
        {
            best_r = st.r_out;
            best = Some(b);
        }
    }
    let Some(best) = best else {
        bail!("no starting cross-section at the start angle");
    };
    let st0 = blob_stats(&best, start_val, rs, zs);
    // Wall by angle, for the lap-to-lap check.
    let mut seen: HashMap<i32, (f64, f64)> = HashMap::new();
    seen.insert(start, (st0.r_out, st0.z_out));

    // Backward.
    let mut bwd = Vec::new();
    let mut stop_backward = Stop::EndOfLumen;
    {
        let (mut blob, mut theta, mut prev) = (best.clone(), start, st0);
        let mut areas: Vec<f64> = Vec::new();
        loop {
            theta -= 1;
            if theta < 0 {
                stop_backward = Stop::Limit;
                break;
            }
            let (lab_n, n) = slices.comps(theta as usize);
            let Some(next_label) = most_overlapping(&overlap(&blob, lab_n, *n)) else {
                break;
            };
            let nxt: Vec<usize> = (0..lab_n.len())
                .filter(|&v| lab_n[v] == next_label)
                .collect();
            let st = blob_stats(&nxt, cyl.slice(theta as usize), rs, zs);
            let ref_area = if areas.is_empty() {
                prev.area as f64
            } else {
                median(&areas[areas.len().saturating_sub(15)..])
            };
            if (st.r_out - prev.r_out).abs() > p.jump_mm {
                stop_backward = Stop::WallJump;
                break;
            }
            if st.area as f64 > p.area_ratio * ref_area {
                stop_backward = Stop::AreaJump;
                break;
            }
            bwd.push(Row {
                theta,
                r: st.r_out,
                z: st.z_out,
                carried: false,
            });
            seen.insert(theta, (st.r_out, st.z_out));
            areas.push(st.area as f64);
            blob = nxt;
            prev = st;
        }
    }

    // Forward.
    let mut fwd = Vec::new();
    let mut stop_forward = Stop::EndOfLumen;
    let mut joined = 0usize;
    {
        let (mut blob, mut theta) = (best, start);
        let mut hist = vec![(f64::from(start), st0.r_out, st0.z_out)];
        let mut run_carried = 0usize;
        loop {
            theta += 1;
            if theta > p.max_deg {
                stop_forward = Stop::Limit;
                break;
            }
            let deg = theta.rem_euclid(360) as usize;
            let sl = cyl.slice(deg);
            let (lab_n, n) = slices.comps(deg);
            let counts = overlap(&blob, lab_n, *n);
            let hits: usize = counts.iter().sum();
            let least = f64::max(3.0, 0.02 * hits as f64);
            let ids: Vec<u32> = (1..counts.len())
                .filter(|&l| counts[l] > 0 && counts[l] as f64 >= least)
                .map(|l| l as u32)
                .collect();
            if ids.is_empty() {
                break;
            }
            let (r_pred, z_pred) = predict(&hist, theta, p.trend_deg);
            let mut all = members(lab_n, *n);
            let cands: Vec<Vec<usize>> = ids
                .iter()
                .map(|&l| std::mem::take(&mut all[l as usize]))
                .collect();
            let stats: Vec<BlobStats> = cands.iter().map(|c| blob_stats(c, sl, rs, zs)).collect();
            let err: Vec<f64> = stats.iter().map(|t| (t.r_out - r_pred).abs()).collect();
            let k = (0..err.len()).fold(0, |k, i| if err[i] < err[k] { i } else { k });
            let mut carried = false;
            let (nxt, r, z);
            let outermost = (0..stats.len()).fold(0, |k, i| {
                if stats[i].r_out > stats[k].r_out {
                    i
                } else {
                    k
                }
            });
            if err[k] <= p.jump_mm {
                // a cross-section of its own
                (r, z) = (stats[k].r_out, stats[k].z_out);
                nxt = cands[k].clone();
            } else if stats[outermost].r_out > r_pred + p.jump_mm {
                // joined to a turn outside it: cut there, look for a bulge
                joined += 1;
                let big = &cands[outermost];
                let cut = r_pred + p.jump_mm;
                let mut inside = vec![false; rs.len() * nz];
                for &v in big {
                    if rs[v / nz] <= cut {
                        inside[v] = true;
                    }
                }
                let (lab_c, nc) = label(|v| inside[v], rs.len(), nz);
                let Some(piece) = most_overlapping(&overlap(&blob, &lab_c, nc)) else {
                    stop_forward = Stop::WallDrop;
                    break;
                };
                nxt = (0..lab_c.len())
                    .filter(|&v| lab_c[v] == piece)
                    .collect::<Vec<_>>();
                let found = edge_bulges(&nxt, sl, rs, zs, prominence)
                    .into_iter()
                    .filter(|&(br, bz)| {
                        (br - r_pred).abs() <= p.jump_mm && (bz - z_pred).abs() <= p.z_band_mm
                    })
                    .map(|(br, bz)| {
                        (
                            (br - r_pred).abs() / p.jump_mm + (bz - z_pred).abs() / p.z_band_mm,
                            br,
                            bz,
                        )
                    })
                    .min_by(|a, b| {
                        a.0.total_cmp(&b.0)
                            .then(a.1.total_cmp(&b.1))
                            .then(a.2.total_cmp(&b.2))
                    });
                if let Some((_, br, bz)) = found {
                    (r, z) = (br, bz);
                } else {
                    (r, z) = (r_pred, z_pred);
                    carried = true;
                }
            } else {
                stop_forward = Stop::WallDrop;
                break;
            }
            if let Some(&(lap_r, lap_z)) = seen.get(&(theta - 360))
                && (r > lap_r - p.nest_r_mm || z < lap_z + p.nest_z_mm)
            {
                stop_forward = Stop::NotInsideAndAbove;
                break;
            }
            run_carried = if carried { run_carried + 1 } else { 0 };
            if run_carried > p.max_carried_deg {
                stop_forward = Stop::NoWallToMeasure;
                break;
            }
            fwd.push(Row {
                theta,
                r,
                z,
                carried,
            });
            seen.insert(theta, (r, z));
            if !carried {
                hist.push((f64::from(theta), r, z));
            }
            blob = nxt;
        }
    }
    let fwd = settle(fwd, p);

    let mut rows: Vec<Row> = bwd.into_iter().rev().collect();
    rows.push(Row {
        theta: start,
        r: st0.r_out,
        z: st0.z_out,
        carried: false,
    });
    rows.extend(fwd);
    Ok(Track {
        theta: rows.iter().map(|r| r.theta).collect(),
        r: rows.iter().map(|r| r.r).collect(),
        z: rows.iter().map(|r| r.z).collect(),
        carried: rows.iter().map(|r| r.carried).collect(),
        stop_forward,
        stop_backward,
        joined_deg: joined,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arange_matches_numpy() {
        let zs = arange(-3.0, 7.5, 0.05).unwrap();
        assert_eq!(zs.len(), 210);
        assert_eq!(zs[2], -2.9000000000000004);
        assert_eq!(zs[209], 7.449999999999963);
        let rs = arange(0.025, 5.200134446983003 + 1.0, 0.05).unwrap();
        assert_eq!(rs.len(), 124);
        assert_eq!(rs[1] - rs[0], 0.05000000000000001);
        assert_eq!(rs[2], 0.12500000000000003);
        assert_eq!(rs[123], 6.175000000000002);
    }

    #[test]
    fn arange_refuses_what_numpy_refuses() {
        // numpy raises ZeroDivisionError, and ValueError for an uncountable length.
        assert!(arange(0.0, 1.0, 0.0).is_err());
        assert!(arange(0.0, f64::INFINITY, 0.1).is_err());
        assert!(arange(0.0, f64::NAN, 0.1).is_err());
        assert_eq!(arange(1.0, 0.0, 0.1).unwrap(), Vec::<f64>::new());
    }

    #[test]
    fn interpolation_is_zero_outside_the_array() {
        let m = Mask {
            shape: [1, 1, 4],
            data: vec![true, false, true, true],
        };
        let at = |k: f64| trilinear(&m, [0.0, 0.0, k]);
        assert_eq!(at(-1e-9), 0.0);
        assert_eq!(at(0.0), 1.0);
        assert_eq!(at(0.25), 0.75);
        assert_eq!(at(3.0), 1.0);
        assert_eq!(at(3.0 + 1e-9), 0.0);
        assert_eq!(trilinear(&m, [1e-12, 0.0, 0.0]), 0.0);
    }

    #[test]
    fn labels_follow_scipy_order() {
        // scipy.ndimage.label on this array gives [[0,0,1,0,0],[2,0,1,0,2],[2,0,0,0,2],[2,2,2,2,2]].
        let a = [0, 0, 1, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1];
        let (lab, n) = label(|v| a[v] == 1, 4, 5);
        assert_eq!(n, 2);
        assert_eq!(
            lab,
            vec![0, 0, 1, 0, 0, 2, 0, 1, 0, 2, 2, 0, 0, 0, 2, 2, 2, 2, 2, 2]
        );
    }

    #[test]
    fn settle_trusts_long_runs_only() {
        let p = Params {
            min_run_deg: 5,
            max_carried_deg: 3,
            ..Params::default()
        };
        let rows: Vec<Row> = [0, 0, 1, 0, 0, 1, 1, 1, 1, 0]
            .iter()
            .enumerate()
            .map(|(i, &c)| Row {
                theta: i as i32,
                r: 0.0,
                z: 0.0,
                carried: c == 1,
            })
            .collect();
        // [0, 1] is kept (it continues the start), [3, 4] is too short and counts as carried, which makes 2..=8 one
        // carried run longer than 3: the track ends before it.
        let out = settle(rows, &p);
        assert_eq!(out.len(), 2);
        assert!(out.iter().all(|r| !r.carried));
    }
}
