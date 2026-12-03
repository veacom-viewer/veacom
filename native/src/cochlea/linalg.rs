//! Small dense linear algebra and numpy's ways of adding up.

use anyhow::{Result, bail};

pub(crate) use crate::geometry::{cross, dot, sub};

pub(crate) type V3 = [f64; 3];

pub(crate) fn add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

pub(crate) fn scale(a: V3, s: f64) -> V3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

/// numpy's `norm` of a 3-vector: the square root of the squares added in order.
pub(crate) fn norm(a: V3) -> f64 {
    dot(a, a).sqrt()
}

/// numpy's `sum` of a contiguous float64 array: pairwise, eight accumulators per block of up to 128.
pub(crate) fn pairwise_sum(a: &[f64]) -> f64 {
    let n = a.len();
    if n < 8 {
        a.iter().fold(0.0, |acc, &x| acc + x)
    } else if n <= 128 {
        let mut r: [f64; 8] = std::array::from_fn(|k| a[k]);
        let mut i = 8;
        while i < n - n % 8 {
            for (k, acc) in r.iter_mut().enumerate() {
                *acc += a[i + k];
            }
            i += 8;
        }
        let mut res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
        for &x in &a[i..] {
            res += x;
        }
        res
    } else {
        let mut n2 = n / 2;
        n2 -= n2 % 8;
        pairwise_sum(&a[..n2]) + pairwise_sum(&a[n2..])
    }
}

/// numpy's `mean` of a contiguous float64 array.
pub(crate) fn mean(a: &[f64]) -> f64 {
    pairwise_sum(a) / a.len() as f64
}

/// numpy's `mean(axis=0)` of an (n, 3) array: the rows are added one after another.
pub(crate) fn mean_rows(rows: &[V3]) -> V3 {
    let mut s = [0.0; 3];
    for r in rows {
        s = add(s, *r);
    }
    let n = rows.len() as f64;
    [s[0] / n, s[1] / n, s[2] / n]
}

/// numpy's `median`: the middle value, or the mean of the two middle values. NaN for no values.
pub(crate) fn median(values: &[f64]) -> f64 {
    let n = values.len();
    if n == 0 {
        return f64::NAN;
    }
    let mut v = values.to_vec();
    let mid = n / 2;
    let (below, hi, _) = v.select_nth_unstable_by(mid, f64::total_cmp);
    let hi = *hi;
    if n % 2 == 1 {
        return hi;
    }
    let lo = below.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    (lo + hi) / 2.0
}

/// Solves `a x = b` by Gaussian elimination with partial pivoting, the method of LAPACK's `dgesv`, which numpy's
/// `solve` calls. An exactly zero pivot is a singular matrix, on which numpy raises; a non-finite one is refused too.
pub(crate) fn solve<const N: usize, const M: usize>(
    a: [[f64; N]; N],
    b: [[f64; M]; N],
) -> Result<[[f64; M]; N]> {
    let (mut a, mut b) = (a, b);
    for col in 0..N {
        let mut pivot = col;
        for row in col + 1..N {
            if a[row][col].abs() > a[pivot][col].abs() {
                pivot = row;
            }
        }
        if a[pivot][col] == 0.0 || !a[pivot][col].is_finite() {
            bail!("singular matrix");
        }
        a.swap(col, pivot);
        b.swap(col, pivot);
        for row in col + 1..N {
            let f = a[row][col] / a[col][col];
            if f == 0.0 {
                continue;
            }
            let (pivot_a, pivot_b) = (a[col], b[col]);
            for (x, p) in a[row][col..].iter_mut().zip(&pivot_a[col..]) {
                *x -= f * p;
            }
            for (x, p) in b[row].iter_mut().zip(&pivot_b) {
                *x -= f * p;
            }
        }
    }
    let mut x = [[0.0; M]; N];
    for row in (0..N).rev() {
        for k in 0..M {
            let mut s = b[row][k];
            for (c, xc) in x.iter().enumerate().skip(row + 1) {
                s -= a[row][c] * xc[k];
            }
            x[row][k] = s / a[row][row];
        }
    }
    Ok(x)
}

/// Eigenvalues and unit eigenvectors (the columns of the matrix returned) of a symmetric 3x3 matrix, by cyclic
/// Jacobi rotations, which keep their accuracy when two eigenvalues are close. Unordered; the sign of each
/// eigenvector is arbitrary, as in LAPACK.
pub(crate) fn symmetric_eigen(m: [[f64; 3]; 3]) -> (V3, [[f64; 3]; 3]) {
    let mut a = m;
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for sweep in 0..64 {
        if a[0][1] == 0.0 && a[0][2] == 0.0 && a[1][2] == 0.0 {
            break;
        }
        for (p, q) in [(0, 1), (0, 2), (1, 2)] {
            let apq = a[p][q];
            if apq == 0.0 {
                continue;
            }
            let g = 100.0 * apq.abs();
            if sweep > 3 && a[p][p].abs() + g == a[p][p].abs() && a[q][q].abs() + g == a[q][q].abs()
            {
                a[p][q] = 0.0;
                a[q][p] = 0.0;
                continue;
            }
            let theta = (a[q][q] - a[p][p]) / (2.0 * apq);
            let t = if theta.abs() > 1e150 {
                0.5 / theta
            } else {
                let t = 1.0 / (theta.abs() + (theta * theta + 1.0).sqrt());
                if theta < 0.0 { -t } else { t }
            };
            let c = 1.0 / (t * t + 1.0).sqrt();
            let s = t * c;
            let r = 3 - p - q;
            let (arp, arq) = (a[r][p], a[r][q]);
            a[p][p] -= t * apq;
            a[q][q] += t * apq;
            a[p][q] = 0.0;
            a[q][p] = 0.0;
            a[r][p] = c * arp - s * arq;
            a[p][r] = a[r][p];
            a[r][q] = s * arp + c * arq;
            a[q][r] = a[r][q];
            for row in &mut v {
                let (vp, vq) = (row[p], row[q]);
                row[p] = c * vp - s * vq;
                row[q] = s * vp + c * vq;
            }
        }
    }
    ([a[0][0], a[1][1], a[2][2]], v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairwise_sum_matches_numpy_blocks() {
        // Numbers in [-0.5, 0.5) from an LCG, each times 2^(i mod 40). Every step is exact in binary, so numpy holds
        // the same doubles, and the sizes run from about 0.01 to 1e11, so the order of the additions shows in the last
        // bits.
        let mut seed = 7u64;
        let a: Vec<f64> = (0..1003u32)
            .map(|i| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                ((seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5) * (1u64 << (i % 40)) as f64
            })
            .collect();
        // From numpy 2.5.4 on macOS arm64, for one block with a tail, a whole block, the first split and several splits:
        //     s = 7; v = []
        //     for i in range(1003):
        //         s = (s * 6364136223846793005 + 1442695040888963407) % 2**64
        //         v.append((float(s >> 11) / 2.0**53 - 0.5) * float(1 << i % 40))
        //     x = np.array(v); [float(np.add.reduce(x[:n])) for n in (100, 128, 129, 1003)]
        for (n, numpy) in [
            (100, -578741156960.7998_f64),
            (128, -588908773144.6759),
            (129, -588908773144.0625),
            (1003, -788670250831.5775),
        ] {
            assert_eq!(pairwise_sum(&a[..n]).to_bits(), numpy.to_bits(), "{n}");
            // Added from left to right the values give another double, so the input tells the two orders apart.
            let in_order: f64 = a[..n].iter().sum();
            assert_ne!(in_order.to_bits(), numpy.to_bits(), "{n}");
        }
        assert_eq!(pairwise_sum(&[1.0, 2.0, 3.0]), 6.0);
        assert_eq!(mean(&[1.0, 2.0, 3.0, 4.0]), 2.5);
    }

    #[test]
    fn median_matches_numpy() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), 2.5);
        assert!(median(&[]).is_nan());
    }

    #[test]
    fn solve_with_pivoting() {
        let a = [[0.0, 2.0, 1.0], [1.0, 1.0, 0.0], [3.0, 0.0, 1.0]];
        let x = solve::<3, 1>(a, [[5.0], [3.0], [5.0]]).unwrap();
        for (row, want) in a.iter().zip([5.0, 3.0, 5.0]) {
            let got: f64 = row.iter().zip(&x).map(|(m, xi)| m * xi[0]).sum();
            assert!((got - want).abs() < 1e-12);
        }
        assert!(solve::<2, 1>([[1.0, 2.0], [2.0, 4.0]], [[1.0], [2.0]]).is_err());
    }

    #[test]
    fn eigen_decomposes_symmetric_matrices() {
        let mut seed = 7u64;
        let mut next = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5
        };
        for _ in 0..200 {
            let (a, b, c, d, e, f) = (next(), next(), next(), next(), next(), next());
            let m = [[a, b, c], [b, d, e], [c, e, f]];
            let (vals, vecs) = symmetric_eigen(m);
            for j in 0..3 {
                let v = [vecs[0][j], vecs[1][j], vecs[2][j]];
                assert!((norm(v) - 1.0).abs() < 1e-12);
                for (i, row) in m.iter().enumerate() {
                    assert!((dot(*row, v) - vals[j] * v[i]).abs() < 1e-12);
                }
            }
        }
        // Nearly repeated eigenvalues keep orthogonal vectors.
        let (_, vecs) = symmetric_eigen([[1.0, 1e-13, 0.0], [1e-13, 1.0, 0.0], [0.0, 0.0, 2.0]]);
        let col = |j: usize| [vecs[0][j], vecs[1][j], vecs[2][j]];
        assert!(dot(col(0), col(1)).abs() < 1e-12);
    }
}
