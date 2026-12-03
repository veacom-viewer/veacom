//! One-dimensional numpy and scipy routines the construction uses, with their exact meaning.

use anyhow::{Context, Result, ensure};

use super::linalg::solve;

/// scipy's `median_filter(x, size=3, mode="nearest")`.
pub(crate) fn median3(x: &[f64]) -> Vec<f64> {
    let n = x.len();
    (0..n)
        .map(|i| {
            let (a, b, c) = (x[i.saturating_sub(1)], x[i], x[(i + 1).min(n - 1)]);
            a.max(b).min(a.min(b).max(c))
        })
        .collect()
}

/// scipy's `find_peaks(x, prominence=minimum)[0]`: local maxima, a flat top counting once at its middle (rounded
/// down) and never at either end of `x`, kept when their prominence is at least `minimum`. The prominence is the
/// height above the higher of the two lowest points reached walking each way until the signal rises above the peak.
pub(crate) fn find_peaks(x: &[f64], minimum: f64) -> Vec<usize> {
    let n = x.len();
    let mut peaks = Vec::new();
    if n < 3 {
        return peaks;
    }
    let mut i = 1;
    let last = n - 1;
    while i < last {
        if x[i - 1] < x[i] {
            let mut ahead = i + 1;
            while ahead < last && x[ahead] == x[i] {
                ahead += 1;
            }
            if x[ahead] < x[i] {
                peaks.push((i + ahead - 1) / 2);
                i = ahead;
            }
        }
        i += 1;
    }
    peaks.retain(|&peak| {
        let top = x[peak];
        let mut left_min = top;
        for &v in x[..=peak].iter().rev() {
            if v > top {
                break;
            }
            left_min = left_min.min(v);
        }
        let mut right_min = top;
        for &v in &x[peak..] {
            if v > top {
                break;
            }
            right_min = right_min.min(v);
        }
        top - left_min.max(right_min) >= minimum
    });
    peaks
}

/// numpy's `interp(x, xp, fp)` for increasing `xp`: the end values beyond the ends, and in between
/// `slope * (x - xp[j]) + fp[j]` with the multiply-add fused, as numpy's compiled loop is on arm64.
pub(crate) fn interp(x: f64, xp: &[f64], fp: &[f64]) -> f64 {
    let n = xp.len();
    if x.is_nan() {
        return x;
    }
    if x < xp[0] {
        return fp[0];
    }
    if x > xp[n - 1] {
        return fp[n - 1];
    }
    // The last j with xp[j] <= x.
    let j = xp.partition_point(|&v| v <= x) - 1;
    if j == n - 1 || xp[j] == x {
        return fp[j];
    }
    let slope = (fp[j + 1] - fp[j]) / (xp[j + 1] - xp[j]);
    slope.mul_add(x - xp[j], fp[j])
}

/// Least-squares polynomial of degree `order` through (t, y), evaluated at `at`. Solved on centred abscissae by the
/// normal equations, which for the windows used here agree with numpy's `polyfit` and `polyval` to rounding.
///
/// Two inputs are refused. A sample that is not finite: the `lstsq` under scipy's `savgol_filter` raises on it. And
/// abscissae that do not determine the polynomial (fewer than three different ones): numpy's `polyfit` warns there
/// (`RankWarning`) and returns the least-squares fit of smallest norm, which the normal equations do not have.
/// `savgol_interp` never asks for the second: its windows hold three samples or more.
fn polyfit_eval(t: &[f64], y: &[f64], at: &[f64]) -> Result<Vec<f64>> {
    const ORDER: usize = 2;
    ensure!(
        y.iter().all(|v| v.is_finite()),
        "array must not contain infs or NaNs"
    );
    let centre = t.iter().sum::<f64>() / t.len() as f64;
    let mut g = [[0.0; ORDER + 1]; ORDER + 1];
    let mut rhs = [[0.0; 1]; ORDER + 1];
    for (&ti, &yi) in t.iter().zip(y) {
        let s = ti - centre;
        let pw = [1.0, s, s * s];
        for a in 0..=ORDER {
            rhs[a][0] += pw[a] * yi;
            for b in 0..=ORDER {
                g[a][b] += pw[a] * pw[b];
            }
        }
    }
    let c = solve(g, rhs).context("the abscissae do not determine a quadratic")?;
    Ok(at
        .iter()
        .map(|&x| {
            let s = x - centre;
            (c[2][0] * s + c[1][0]) * s + c[0][0]
        })
        .collect())
}

/// scipy's `savgol_coeffs(window, 2)`: weights of the least-squares quadratic at the window's centre. As scipy, it
/// refuses a window too short for a quadratic; from three samples on the system below has a solution.
pub(super) fn savgol_coeffs(window: usize) -> Result<Vec<f64>> {
    ensure!(window > 2, "polyorder must be less than window_length");
    let half = (window / 2) as f64;
    let offsets: Vec<f64> = (0..window).map(|i| i as f64 - half).collect();
    // The fit at the centre is linear in the samples: the weight of sample k is the fit of the unit impulse at k.
    let mut g = [[0.0; 3]; 3];
    for &s in &offsets {
        let pw = [1.0, s, s * s];
        for a in 0..3 {
            for b in 0..3 {
                g[a][b] += pw[a] * pw[b];
            }
        }
    }
    let u = solve(g, [[1.0], [0.0], [0.0]])?;
    Ok(offsets
        .iter()
        .map(|&s| u[0][0] + u[1][0] * s + u[2][0] * s * s)
        .collect())
}

/// scipy's `savgol_filter(x, window, 2, mode="interp")`, `window` odd and at most `x.len()`: the centred
/// least-squares quadratic inside; within half a window of either end, the quadratic fitted to the first or last
/// `window` samples. A sample that is not finite is refused in those two windows, as scipy refuses it there; further
/// in, the values around it come out NaN, as scipy's do.
pub(crate) fn savgol_interp(x: &[f64], window: usize) -> Result<Vec<f64>> {
    let n = x.len();
    // scipy refuses both: "interp" needs a window within the data, and the quadratic more than 2 samples
    // (`savgol_coeffs`).
    ensure!(
        window <= n,
        "window_length must be less than or equal to the size of x"
    );
    let half = window / 2;
    let w = savgol_coeffs(window)?;
    let mut y = vec![0.0; n];
    for i in half..n - half {
        let mut acc = x[i] * w[half];
        for j in (1..=half).rev() {
            acc += (x[i - j] + x[i + j]) * w[half - j];
        }
        y[i] = acc;
    }
    let t: Vec<f64> = (0..window).map(|i| i as f64).collect();
    let head = polyfit_eval(&t, &x[..window], &t[..half])?;
    y[..half].copy_from_slice(&head);
    let tail = polyfit_eval(&t, &x[n - window..], &t[half + 1..])?;
    y[n - half..].copy_from_slice(&tail);
    Ok(y)
}

/// The slope of numpy's `polyfit(t, y, 1)`.
pub(crate) fn slope(t: &[f64], y: &[f64]) -> f64 {
    let n = t.len() as f64;
    let (mt, my) = (t.iter().sum::<f64>() / n, y.iter().sum::<f64>() / n);
    let (mut sty, mut stt) = (0.0, 0.0);
    for (&a, &b) in t.iter().zip(y) {
        sty += (a - mt) * (b - my);
        stt += (a - mt) * (a - mt);
    }
    sty / stt
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_follow_scipy() {
        // From scipy.signal.find_peaks on the same inputs.
        assert_eq!(
            find_peaks(&[0.0, 1.0, 2.0, 2.0, 2.0, 1.0, 0.0], 0.5),
            vec![3]
        );
        assert_eq!(find_peaks(&[0.0, 1.0, 2.0, 2.0, 1.0, 0.0], 0.5), vec![2]);
        assert_eq!(
            find_peaks(&[0.0, 1.0, 2.0, 2.0, 2.0], 0.1),
            Vec::<usize>::new()
        );
        assert_eq!(find_peaks(&[0.0, 1.0, 0.0], 1.0), vec![1]);
        assert_eq!(
            find_peaks(&[0.0, 1.0, 0.0], 1.0f64.next_up()),
            Vec::<usize>::new()
        );
        assert_eq!(find_peaks(&[5.0, 1.0, 3.0, 1.0, 5.0], 0.1), vec![2]);
        // Ground above the peak stops the walk; the pads at the ends are floor.
        let x = [
            -1e3, 1.0, 1.2, 1.2, 0.9, 1e3, 0.5, 0.8, 0.3, 0.75, 0.2, -1e3,
        ];
        assert_eq!(find_peaks(&x, 0.3), vec![5, 7, 9]);
        assert_eq!(
            find_peaks(&[-1e3, 1.0, 0.2, 1e3, 1e3, 0.5, 0.4, -1e3], 0.3),
            vec![1, 3]
        );
    }

    #[test]
    fn median_filter_repeats_the_edges() {
        assert_eq!(
            median3(&[3.0, 1.0, 2.0, 5.0, 4.0]),
            vec![3.0, 2.0, 2.0, 4.0, 4.0]
        );
        assert_eq!(median3(&[7.0]), vec![7.0]);
    }

    #[test]
    fn interp_follows_numpy() {
        let (xp, fp) = ([0.0, 1.0, 3.0], [10.0, 20.0, 0.0]);
        assert_eq!(interp(-1.0, &xp, &fp), 10.0);
        assert_eq!(interp(0.5, &xp, &fp), 15.0);
        assert_eq!(interp(1.0, &xp, &fp), 20.0);
        assert_eq!(interp(2.0, &xp, &fp), 10.0);
        assert_eq!(interp(3.0, &xp, &fp), 0.0);
        assert_eq!(interp(9.0, &xp, &fp), 0.0);
    }

    #[test]
    fn savgol_matches_scipy_interp_mode() {
        // scipy.signal.savgol_filter(y, 61, 2, mode="interp") with y = sin(0.1 i) + 0.01 i ** 1.5, i < 70.
        let y: Vec<f64> = (0..70)
            .map(|i| (0.1 * f64::from(i)).sin() + 0.01 * f64::from(i).powf(1.5))
            .collect();
        let s = savgol_interp(&y, 61).unwrap();
        let want = [
            (0, 0.7023150164821486),
            (10, 0.9710881951489742),
            (29, 1.7011912992507483),
            (30, 1.7475827172393812),
            (35, 1.79284377623824),
            (39, 1.8950516184236015),
            (40, 1.9654124241569604),
            (55, 3.5712629790938077),
            (69, 6.0012152403145755),
        ];
        for (i, w) in want {
            assert!((s[i] - w).abs() < 1e-12, "{i}: {} vs {w}", s[i]);
        }
        let c = savgol_coeffs(61).unwrap();
        for (k, v) in c.iter().enumerate() {
            let j = k as f64 - 30.0;
            assert!((v - (8367.0 - 15.0 * j * j) / 226737.0).abs() < 1e-15);
        }
    }

    #[test]
    fn savgol_refuses_what_scipy_refuses() {
        let x: Vec<f64> = (0..20).map(f64::from).collect();
        // scipy: "polyorder must be less than window_length", and the window must fit the data in "interp" mode.
        assert!(savgol_interp(&x, 1).is_err());
        assert!(savgol_interp(&x, 21).is_err());
        assert!(savgol_interp(&x, 3).is_ok());
        // savgol_coeffs raises the first by itself.
        for window in 0..=2 {
            let error = savgol_coeffs(window).unwrap_err().to_string();
            assert_eq!(error, "polyorder must be less than window_length");
        }
        // savgol_filter(x, 5, 2, mode="interp") with x[1] or x[18] NaN or infinite, in the first or last window:
        // "array must not contain infs or NaNs".
        for bad in [f64::NAN, f64::INFINITY] {
            for at in [1, 18] {
                let mut x = x.clone();
                x[at] = bad;
                let error = savgol_interp(&x, 5).unwrap_err().to_string();
                assert_eq!(error, "array must not contain infs or NaNs", "x[{at}]");
            }
        }
        // With x[10] NaN, outside both windows, scipy returns NaN at 8 to 12 and numbers elsewhere.
        let mut inner = x.clone();
        inner[10] = f64::NAN;
        let y = savgol_interp(&inner, 5).unwrap();
        for (i, v) in y.iter().enumerate() {
            assert_eq!(v.is_nan(), (8..=12).contains(&i), "y[{i}]");
        }
    }

    #[test]
    fn polyfit_refuses_abscissae_that_do_not_determine_a_quadratic() {
        // numpy.polyval(numpy.polyfit([0, 1, 2], [1, 2, 5], 2), [0, 3]) is [1, 10].
        let fit = polyfit_eval(&[0.0, 1.0, 2.0], &[1.0, 2.0, 5.0], &[0.0, 3.0]).unwrap();
        assert!((fit[0] - 1.0).abs() < 1e-12 && (fit[1] - 10.0).abs() < 1e-12);
        // numpy.polyfit([0, 1], [1, 2], 2) and numpy.polyfit([0, 0, 2, 2], [1, 2, 3, 5], 2) warn (RankWarning) and
        // return the fit of smallest norm, [0.5, 0.5, 1] and [0.3125, 0.625, 1.5]. The normal equations are singular
        // there, and the port says so instead of answering NaN.
        for (t, y) in [
            (&[0.0, 1.0][..], &[1.0, 2.0][..]),
            (&[0.0, 0.0, 2.0, 2.0][..], &[1.0, 2.0, 3.0, 5.0][..]),
        ] {
            let error = polyfit_eval(t, y, &[0.0]).unwrap_err().to_string();
            assert_eq!(error, "the abscissae do not determine a quadratic");
        }
    }

    #[test]
    fn slope_is_least_squares() {
        assert!((slope(&[1.0, 2.0, 3.0, 4.0], &[2.0, 4.1, 5.9, 8.0]) - 1.98).abs() < 1e-12);
    }
}
