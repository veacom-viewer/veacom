//! The wall on whole degrees, smoothed and pinned to the round window, and the measures taken along it.

use anyhow::{Result, bail, ensure};

use super::Params;
use super::signal::{interp, savgol_interp};
use super::wall::Track;

/// First and last index of each run of `true`.
pub(crate) fn runs(flags: &[bool]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, &f) in flags.iter().enumerate() {
        match (f, start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                out.push((s, i - 1));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        out.push((s, flags.len() - 1));
    }
    out
}

/// Wall radius and height on whole degrees from 0 to the last measured degree; index = degree.
#[derive(Clone, Debug, PartialEq)]
pub struct WallCurve {
    pub theta: Vec<i32>,
    pub r: Vec<f64>,
    pub z: Vec<f64>,
    pub join_deg: i32,
    pub end_deg: i32,
    pub carried: Vec<bool>,
}

/// Wall radius and height on whole degrees from 0 to the last measured degree, pinned to the round window at 0.
/// Carried degrees are not used: the wall runs straight between the measured degrees on each side of them. From
/// `min_join_deg` (or the first tracked degree) on, a Savitzky-Golay quadratic over `smooth_window_deg` smooths it.
pub(crate) fn wall_curve(tr: &Track, r_rw: f64, p: &Params) -> Result<WallCurve> {
    let measured: Vec<usize> = (0..tr.theta.len()).filter(|&i| !tr.carried[i]).collect();
    let (Some(&first), Some(&last)) = (measured.first(), measured.last()) else {
        bail!("the track has no measured degree");
    };
    let th_m: Vec<f64> = measured.iter().map(|&i| f64::from(tr.theta[i])).collect();
    let r_m: Vec<f64> = measured.iter().map(|&i| tr.r[i]).collect();
    let z_m: Vec<f64> = measured.iter().map(|&i| tr.z[i]).collect();
    let (t_lo, t_hi) = (tr.theta[first], tr.theta[last]);
    if t_lo < 0 {
        bail!("the track starts below 0 degrees");
    }
    let join = t_lo.max(p.min_join_deg);
    let n = t_hi as usize + 1;
    let theta: Vec<f64> = (0..n).map(|i| i as f64).collect();
    let mut r: Vec<f64> = theta.iter().map(|&t| interp(t, &th_m, &r_m)).collect();
    let mut z: Vec<f64> = theta.iter().map(|&t| interp(t, &th_m, &z_m)).collect();
    let w = p.smooth_window_deg | 1;
    let j = join.max(0) as usize;
    // The Python reads r[join] here and raises IndexError.
    ensure!(
        j < n,
        "the join at {join} degrees lies past the last measured degree, {t_hi}"
    );
    if n > w + 2 && n.saturating_sub(j) > w + 2 {
        let rs = savgol_interp(&r[j..], w)?;
        let zs = savgol_interp(&z[j..], w)?;
        r[j..].copy_from_slice(&rs);
        z[j..].copy_from_slice(&zs);
    }
    let (rj, zj) = (r[j], z[j]);
    let knots = [0.0, f64::from(join)];
    for i in 0..j.min(n) {
        r[i] = interp(theta[i], &knots, &[r_rw, rj]);
        z[i] = interp(theta[i], &knots, &[0.0, zj]);
    }
    let mut carried = vec![false; n];
    for (&t, _) in tr.theta.iter().zip(&tr.carried).filter(|&(_, &c)| c) {
        // The Python raises IndexError for a carried degree past the last measured one. One below 0 it would count
        // from the end, through numpy's negative indexing, and flag another degree; that is refused here. `track_wall`
        // gives neither: only forward degrees are carried, and the track ends on a measured one.
        let Some(c) = usize::try_from(t).ok().and_then(|t| carried.get_mut(t)) else {
            bail!("the carried degree {t} lies outside the wall, 0 to {t_hi} degrees");
        };
        *c = true;
    }
    Ok(WallCurve {
        theta: (0..n as i32).collect(),
        r,
        z,
        join_deg: join,
        end_deg: t_hi,
        carried,
    })
}

/// A, B, wall lengths, the angle reached at a length, and the wall at a few angles; None beyond the track.
#[derive(Clone, Debug, PartialEq)]
pub struct Measures {
    /// The wall radius at 0 degrees plus at 180. The wall is pinned to the round window at 0 unless `join_deg` is 0.
    pub a: Option<f64>,
    /// Wall radius at 90 plus at 270 degrees.
    pub b: Option<f64>,
    pub end_deg: i32,
    pub join_deg: i32,
    pub l_end: f64,
    /// Wall length from 0 degrees to 360, 540, 630, 720 and 900.
    pub length_to_deg: Vec<(i32, Option<f64>)>,
    /// Angle reached at 20, 24, 28 and 31.5 mm of wall.
    pub deg_at_mm: Vec<(f64, Option<f64>)>,
    pub r_at_deg: Vec<(i32, Option<f64>)>,
    pub z_at_deg: Vec<(i32, Option<f64>)>,
}

impl Measures {
    pub fn length_to(&self, deg: i32) -> Option<f64> {
        self.length_to_deg
            .iter()
            .find(|(d, _)| *d == deg)
            .and_then(|(_, v)| *v)
    }

    #[cfg(test)]
    pub(super) fn deg_at(&self, mm: f64) -> Option<f64> {
        self.deg_at_mm
            .iter()
            .find(|(m, _)| *m == mm)
            .and_then(|(_, v)| *v)
    }
}

pub(crate) fn measures(cv: &WallCurve) -> Measures {
    let n = cv.r.len();
    let mut length = vec![0.0; n];
    let mut prev: Option<[f64; 3]> = None;
    for i in 0..n {
        let th = f64::from(cv.theta[i]).to_radians();
        let p = [cv.r[i] * th.cos(), cv.r[i] * th.sin(), cv.z[i]];
        if let Some(q) = prev {
            let d = [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
            length[i] = length[i - 1] + ((d[0] * d[0] + d[1] * d[1]) + d[2] * d[2]).sqrt();
        }
        prev = Some(p);
    }
    let end = cv.end_deg;
    let at = |values: &[f64], d: i32| (d <= end).then(|| values[d as usize]);
    let theta: Vec<f64> = cv.theta.iter().map(|&t| f64::from(t)).collect();
    let l_end = length[n - 1];
    Measures {
        a: (end >= 180).then(|| cv.r[0] + cv.r[180]),
        b: (end >= 270).then(|| cv.r[90] + cv.r[270]),
        end_deg: end,
        join_deg: cv.join_deg,
        l_end,
        length_to_deg: [360, 540, 630, 720, 900]
            .into_iter()
            .map(|d| (d, at(&length, d)))
            .collect(),
        deg_at_mm: [20.0, 24.0, 28.0, 31.5]
            .into_iter()
            .map(|mm| (mm, (l_end >= mm).then(|| interp(mm, &length, &theta))))
            .collect(),
        r_at_deg: (0..=720).step_by(90).map(|d| (d, at(&cv.r, d))).collect(),
        z_at_deg: (0..=720).step_by(180).map(|d| (d, at(&cv.z, d))).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::wall::Stop;
    use super::*;

    #[test]
    fn runs_cover_the_ends() {
        assert_eq!(runs(&[true, true, false, true]), vec![(0, 1), (3, 3)]);
        assert_eq!(runs(&[false, false]), vec![]);
    }

    /// The wall of a track with a constant radius and height, one carried degree in it.
    fn curve_with_carried(theta: std::ops::RangeInclusive<i32>, carried: i32) -> Result<WallCurve> {
        let theta: Vec<i32> = theta.collect();
        let track = Track {
            r: vec![4.0; theta.len()],
            z: vec![0.5; theta.len()],
            carried: theta.iter().map(|&t| t == carried).collect(),
            theta,
            stop_forward: Stop::EndOfLumen,
            stop_backward: Stop::EndOfLumen,
            joined_deg: 0,
        };
        wall_curve(&track, 5.0, &Params::default())
    }

    #[test]
    fn a_carried_degree_outside_the_wall_is_refused() {
        // Each comment says what `wall_curve` in `prepare/reference.py` does with the same track.
        // Carried at 35 of 0 to 40: flagged at 35.
        let inside = curve_with_carried(0..=40, 35).unwrap();
        assert_eq!(
            (inside.end_deg, runs(&inside.carried)),
            (40, vec![(35, 35)])
        );
        // Carried at 40, past the last measured degree: "IndexError: index 40 is out of bounds for axis 0 with size 40".
        let past = curve_with_carried(0..=40, 40).unwrap_err().to_string();
        assert_eq!(
            past,
            "the carried degree 40 lies outside the wall, 0 to 39 degrees"
        );
        // Carried at -1 of -1 to 39: numpy counts from the end and flags degree 39, a measured one.
        let below = curve_with_carried(-1..=39, -1).unwrap_err().to_string();
        assert_eq!(
            below,
            "the carried degree -1 lies outside the wall, 0 to 39 degrees"
        );
    }
}
