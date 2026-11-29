//! Volume steps: crop, largest component, then the inner boundary voxels and their outward normals from a smoothed
//! signed distance.

use anyhow::{Result, bail, ensure};

use super::Mask;
use super::linalg::V3;

/// Voxel index (i, j, k, 1) to world mm, row-major.
pub type Affine = [[f64; 4]; 4];

/// The length of each voxel axis in world mm: numpy's column norms of the affine's 3x3 part.
pub(crate) fn spacing(aff: &Affine) -> V3 {
    std::array::from_fn(|c| {
        ((aff[0][c] * aff[0][c] + aff[1][c] * aff[1][c]) + aff[2][c] * aff[2][c]).sqrt()
    })
}

impl Mask {
    fn len3(&self) -> usize {
        self.shape.iter().product()
    }

    fn strides(&self) -> [usize; 3] {
        [self.shape[1] * self.shape[2], self.shape[2], 1]
    }
}

/// Crop to the bounding box of the mask plus a margin; return the crop and its affine.
pub(crate) fn crop_mask(mask: &Mask, affine: &Affine, margin_mm: f64) -> Result<(Mask, Affine)> {
    ensure!(
        mask.data.len() == mask.len3(),
        "the mask does not match its shape"
    );
    let sp = spacing(affine);
    let [n0, n1, n2] = mask.shape;
    let (mut lo, mut hi) = ([usize::MAX; 3], [0usize; 3]);
    for i in 0..n0 {
        for j in 0..n1 {
            let row = &mask.data[(i * n1 + j) * n2..(i * n1 + j + 1) * n2];
            let (Some(first), Some(last)) =
                (row.iter().position(|&v| v), row.iter().rposition(|&v| v))
            else {
                continue;
            };
            for (a, at) in [i, j].into_iter().enumerate() {
                lo[a] = lo[a].min(at);
                hi[a] = hi[a].max(at);
            }
            lo[2] = lo[2].min(first);
            hi[2] = hi[2].max(last);
        }
    }
    if lo[0] == usize::MAX {
        bail!("the lumen mask is empty");
    }
    let mut start = [0usize; 3];
    let mut stop = [0usize; 3];
    for a in 0..3 {
        let pad = (margin_mm / sp[a]).ceil();
        ensure!(
            pad.is_finite() && pad >= 0.0,
            "invalid voxel spacing or crop margin"
        );
        let pad = pad as usize;
        start[a] = lo[a].saturating_sub(pad);
        stop[a] = (hi[a] + pad + 1).min(mask.shape[a]);
    }
    let shape = [stop[0] - start[0], stop[1] - start[1], stop[2] - start[2]];
    let mut data = Vec::with_capacity(shape.iter().product());
    for i in start[0]..stop[0] {
        for j in start[1]..stop[1] {
            let base = (i * n1 + j) * n2;
            data.extend_from_slice(&mask.data[base + start[2]..base + stop[2]]);
        }
    }
    let mut aff = *affine;
    for (r, row) in aff.iter_mut().enumerate().take(3) {
        let a = affine[r];
        row[3] =
            ((a[0] * start[0] as f64 + a[1] * start[1] as f64) + a[2] * start[2] as f64) + a[3];
    }
    Ok((Mask { shape, data }, aff))
}

/// The largest 26-connected component. Components are numbered by their first voxel in C order, as scipy's `label`
/// numbers them, so a tie in size keeps the same one.
pub(crate) fn largest_component(mask: &Mask) -> Mask {
    let [n0, n1, n2] = mask.shape;
    let st = mask.strides();
    let mut label = vec![0u32; mask.data.len()];
    let mut sizes = vec![0usize];
    let mut stack = Vec::new();
    for seed in 0..mask.data.len() {
        if !mask.data[seed] || label[seed] != 0 {
            continue;
        }
        let id = sizes.len() as u32;
        sizes.push(0);
        label[seed] = id;
        stack.push(seed);
        while let Some(v) = stack.pop() {
            sizes[id as usize] += 1;
            let (i, j, k) = (v / st[0], (v / st[1]) % n1, v % n2);
            for i2 in i.saturating_sub(1)..=(i + 1).min(n0 - 1) {
                for j2 in j.saturating_sub(1)..=(j + 1).min(n1 - 1) {
                    for k2 in k.saturating_sub(1)..=(k + 1).min(n2 - 1) {
                        let w = i2 * st[0] + j2 * st[1] + k2;
                        if mask.data[w] && label[w] == 0 {
                            label[w] = id;
                            stack.push(w);
                        }
                    }
                }
            }
        }
    }
    if sizes.len() <= 2 {
        return mask.clone();
    }
    let mut best = 1;
    for (id, &size) in sizes.iter().enumerate().skip(2) {
        if size > sizes[best] {
            best = id;
        }
    }
    let best = best as u32;
    Mask {
        shape: mask.shape,
        data: label.iter().map(|&l| l == best).collect(),
    }
}

/// Lower envelope of the parabolas `f[q] + (w (p - q))^2` (Felzenszwalb and Huttenlocher), written to `out`.
/// Infinite `f` marks no feature on that sample; a line without any stays infinite.
fn envelope(f: &[f64], w: f64, out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    let w2 = w * w;
    let mut k = 0usize;
    let mut any = false;
    for q in 0..n {
        let fq = f[q];
        if fq == f64::INFINITY {
            continue;
        }
        if !any {
            any = true;
            v[0] = q;
            z[0] = f64::NEG_INFINITY;
            z[1] = f64::INFINITY;
            continue;
        }
        let mut s;
        loop {
            let p = v[k];
            s = ((fq - f[p]) / w2 / (q - p) as f64 + (q + p) as f64) / 2.0;
            if s <= z[k] && k > 0 {
                k -= 1;
            } else {
                break;
            }
        }
        k += 1;
        v[k] = q;
        z[k] = s;
        z[k + 1] = f64::INFINITY;
    }
    if !any {
        out.fill(f64::INFINITY);
        return;
    }
    let mut j = 0;
    for (p, o) in out.iter_mut().enumerate() {
        while z[j + 1] < p as f64 {
            j += 1;
        }
        let d = (p as f64 - v[j] as f64) * w;
        *o = f[v[j]] + d * d;
    }
}

/// Squared Euclidean distance in mm² from each voxel to the nearest voxel where `feature` holds, exact, one axis
/// at a time. Axis 0 goes first, so the per-axis squares add in the order scipy's `distance_transform_edt` adds them.
pub(super) fn squared_distance(
    feature: impl Fn(usize) -> bool,
    shape: [usize; 3],
    sp: V3,
) -> Vec<f64> {
    let total: usize = shape.iter().product();
    let mut d: Vec<f64> = (0..total)
        .map(|v| if feature(v) { 0.0 } else { f64::INFINITY })
        .collect();
    let strides = [shape[1] * shape[2], shape[2], 1];
    for axis in 0..3 {
        let n = shape[axis];
        let stride = strides[axis];
        let (mut f, mut out, mut v, mut z) = (
            vec![0.0; n],
            vec![0.0; n],
            vec![0usize; n],
            vec![0.0; n + 1],
        );
        for base in 0..total {
            if !(base / stride).is_multiple_of(n) {
                continue;
            }
            for (t, x) in f.iter_mut().enumerate() {
                *x = d[base + t * stride];
            }
            envelope(&f, sp[axis], &mut out, &mut v, &mut z);
            for (t, x) in out.iter().enumerate() {
                d[base + t * stride] = *x;
            }
        }
    }
    d
}

/// scipy's `_gaussian_kernel1d` for order 0: truncated at 4 sigma.
fn gaussian_kernel(sigma: f64) -> Vec<f64> {
    let radius = (4.0 * sigma + 0.5) as i64;
    let s2 = sigma * sigma;
    let phi: Vec<f64> = (-radius..=radius)
        .map(|x| (-0.5 / s2 * (x * x) as f64).exp())
        .collect();
    let total = super::linalg::pairwise_sum(&phi);
    phi.iter().map(|v| v / total).collect()
}

/// scipy's 'reflect' extension: (d c b a | a b c d | d c b a).
fn reflect(mut i: i64, n: i64) -> usize {
    loop {
        if i < 0 {
            i = -i - 1;
        } else if i >= n {
            i = 2 * n - i - 1;
        } else {
            return i as usize;
        }
    }
}

/// scipy's `gaussian_filter` on float32 data: one axis after another, each line correlated in float64 and stored
/// back as float32, the symmetric kernel summed from its ends inward as scipy's `correlate1d` does.
pub(super) fn gaussian_filter(data: &mut [f32], shape: [usize; 3], sigma: f64) {
    if sigma <= 1e-15 {
        return;
    }
    let w = gaussian_kernel(sigma);
    let r = w.len() / 2;
    let total = data.len();
    let strides = [shape[1] * shape[2], shape[2], 1];
    for axis in 0..3 {
        let n = shape[axis];
        let stride = strides[axis];
        let mut line = vec![0.0f64; n + 2 * r];
        for base in 0..total {
            if !(base / stride).is_multiple_of(n) {
                continue;
            }
            for (t, x) in line.iter_mut().enumerate() {
                *x = f64::from(data[base + reflect(t as i64 - r as i64, n as i64) * stride]);
            }
            for i in 0..n {
                let c = i + r;
                let mut acc = line[c] * w[r];
                for j in (1..=r).rev() {
                    acc += (line[c - j] + line[c + j]) * w[r - j];
                }
                data[base + i * stride] = acc as f32;
            }
        }
    }
}

/// numpy's `gradient` of float32 data at one voxel along one axis: central differences inside, one-sided at the
/// edges, the difference taken in float32 and divided in float64.
fn gradient_at(s: &[f32], index: usize, coord: usize, n: usize, stride: usize, h: f64) -> f32 {
    if coord == 0 {
        (f64::from(s[index + stride] - s[index]) / h) as f32
    } else if coord == n - 1 {
        (f64::from(s[index] - s[index - stride]) / h) as f32
    } else {
        (f64::from(s[index + stride] - s[index - stride]) / (2.0 * h)) as f32
    }
}

/// Inner boundary voxels of the mask and their outward unit normals, both in world mm, in C order.
pub(crate) struct Surface {
    pub points: Vec<V3>,
    pub normals: Vec<V3>,
}

/// Signed distance (outside minus inside, from two exact Euclidean distance transforms with the voxel spacing),
/// smoothed in float32, differentiated; the boundary is the mask minus its face-connected erosion, with nothing
/// outside the array.
pub(crate) fn surface_points(mask: &Mask, affine: &Affine, sigma_vox: f64) -> Result<Surface> {
    let sp = spacing(affine);
    let shape = mask.shape;
    ensure!(
        shape.iter().all(|&n| n >= 2),
        "the cropped mask is too thin for a gradient: {shape:?}"
    );
    let outside = squared_distance(|v| mask.data[v], shape, sp);
    let inside = squared_distance(|v| !mask.data[v], shape, sp);
    let mut sdf: Vec<f32> = outside
        .iter()
        .zip(&inside)
        .map(|(o, i)| (o.sqrt() - i.sqrt()) as f32)
        .collect();
    drop((outside, inside));
    gaussian_filter(&mut sdf, shape, sigma_vox);

    let st = mask.strides();
    let dirs: [[f64; 3]; 3] =
        std::array::from_fn(|r| std::array::from_fn(|c| affine[r][c] / sp[c]));
    let (mut points, mut normals) = (Vec::new(), Vec::new());
    for v in 0..mask.data.len() {
        if !mask.data[v] {
            continue;
        }
        let idx = [v / st[0], (v / st[1]) % shape[1], v % shape[2]];
        let interior = (0..3).all(|a| {
            idx[a] > 0 && idx[a] + 1 < shape[a] && mask.data[v - st[a]] && mask.data[v + st[a]]
        });
        if interior {
            continue;
        }
        let g: V3 = std::array::from_fn(|a| {
            f64::from(gradient_at(&sdf, v, idx[a], shape[a], st[a], sp[a]))
        });
        let n: V3 =
            std::array::from_fn(|r| (g[0] * dirs[r][0] + g[1] * dirs[r][1]) + g[2] * dirs[r][2]);
        let len = super::linalg::norm(n);
        if len > 1e-6 {
            let f = idx.map(|x| x as f64);
            points.push(std::array::from_fn(|r| {
                ((f[0] * affine[r][0] + f[1] * affine[r][1]) + f[2] * affine[r][2]) + affine[r][3]
            }));
            normals.push(n.map(|x| x / len));
        }
    }
    Ok(Surface { points, normals })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lcg(seed: &mut u64) -> f64 {
        *seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (*seed >> 11) as f64 / (1u64 << 53) as f64
    }

    #[test]
    fn distance_matches_brute_force_with_anisotropic_spacing() {
        let shape = [7, 8, 9];
        let sp = [0.156, 0.156, 0.2];
        let mut seed = 3;
        let feature: Vec<bool> = (0..shape.iter().product())
            .map(|_| lcg(&mut seed) > 0.8)
            .collect();
        let d = squared_distance(|v| feature[v], shape, sp);
        let at = |v: usize| [v / 72, (v / 9) % 8, v % 9];
        for (v, got) in d.iter().enumerate() {
            let p = at(v);
            let best = (0..feature.len())
                .filter(|&w| feature[w])
                .map(|w| {
                    let q = at(w);
                    (0..3)
                        .map(|a| ((p[a] as f64 - q[a] as f64) * sp[a]).powi(2))
                        .sum::<f64>()
                })
                .fold(f64::INFINITY, f64::min);
            assert!((got - best).abs() < 1e-12, "voxel {p:?}: {got} vs {best}");
        }
    }

    #[test]
    fn gaussian_matches_scipy_float32() {
        // scipy.ndimage.gaussian_filter(a, 1.0) with a = (np.arange(5, dtype=np.float32) ** 2).reshape(1, 1, 5).
        let mut line: Vec<f32> = (0..5).map(|i| (i * i) as f32).collect();
        gaussian_filter(&mut line, [1, 1, 5], 1.0);
        let want = [
            0.572_887_06_f32,
            1.930_767_7,
            4.951_594_4,
            9.388_191,
            13.156_559,
        ];
        for (g, w) in line.iter().zip(want) {
            assert!((g - w).abs() <= 2e-6 * w.abs(), "{line:?}");
        }
        // b = np.zeros((3, 4, 6), np.float32); b.ravel()[:] = np.sin(np.arange(72) * 0.7) * 5
        let mut b: Vec<f32> = (0..72)
            .map(|i| ((f64::from(i) * 0.7).sin() * 5.0) as f32)
            .collect();
        gaussian_filter(&mut b, [3, 4, 6], 1.0);
        let want = [
            (0, -0.638_001_6_f32),
            (5, 0.830_338_1),
            (17, -0.295_143_04),
            (40, 0.069_253_534),
            (71, -0.007_264_095),
        ];
        for (i, w) in want {
            assert!((b[i] - w).abs() <= 1e-6, "{i}: {} vs {w}", b[i]);
        }
    }

    /// A lumen touching two faces of the array, on an oblique affine: erosion counts the faces as outside, the gradient
    /// is one-sided there. Values from `surface_points` in `prepare/reference.py` on the same input.
    #[test]
    fn surface_at_the_array_faces_matches_the_python() {
        let bits = "000000000011110001111000111100011110000000000000000011110001111000111100011110000000000000000001110001\
                    111000111100001110000000000000000000000000010000001000000000000000000000000000000000000000000000000000\
                    000000";
        let mask = Mask {
            shape: [5, 6, 7],
            data: bits.bytes().map(|b| b == b'1').collect(),
        };
        assert_eq!(mask.data.len(), 210);
        let aff: Affine = [
            [
                0.14368551506445007,
                -0.0580359861029925,
                0.023016197799353735,
                1.5,
            ],
            [
                0.06074926140014948,
                0.1372680154998761,
                -0.05443842705908628,
                -2.0,
            ],
            [0.0, 0.04610115223916897, 0.19106729782512122, 0.25],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let s = surface_points(&mask, &aff, 1.0).unwrap();
        assert_eq!(s.points.len(), 42);
        let want = [
            (
                0,
                [1.5110126072950687, -2.026047265677383, 0.8693030457145327],
                [0.32628449195844267, -0.2449444183938596, -0.912984480812853],
            ),
            (
                21,
                [1.6657107296545874, -1.991345269954616, 1.4886060914290653],
                [0.947468477471335, -0.23481728304436988, -0.2171734969599438],
            ),
            (
                41,
                [1.8720295758811414, -1.6781403045953547, 1.343639945843113],
                [0.7957967961748509, 0.6053116572454834, -0.0174715998285587],
            ),
        ];
        let close = |a: V3, b: V3| (0..3).all(|i| (a[i] - b[i]).abs() < 1e-12);
        for (i, p, n) in want {
            assert!(close(s.points[i], p) && close(s.normals[i], n), "point {i}");
        }
        let total = |v: &[V3]| {
            v.iter()
                .fold([0.0; 3], |acc, x| super::super::linalg::add(acc, *x))
        };
        assert!(close(
            total(&s.points),
            [67.36012306936863, -77.48756738905129, 52.02554216753601]
        ));
        assert!(close(
            total(&s.normals),
            [17.93513968638491, 12.09961622785091, -13.44883501168006]
        ));
    }

    #[test]
    fn components_keep_the_largest_and_the_first_of_a_tie() {
        let mut m = Mask {
            shape: [2, 4, 4],
            data: vec![false; 32],
        };
        for v in [16, 15, 14, 25] {
            m.data[v] = true;
        }
        // (0,3,2), (0,3,3) and (1,2,1) touch diagonally; (1,0,0) stands alone.
        let out = largest_component(&m);
        assert_eq!(out.data.iter().filter(|&&v| v).count(), 3);
        assert!(!out.data[16]);
        let tie = Mask {
            shape: [1, 1, 5],
            data: vec![true, false, false, false, true],
        };
        assert_eq!(
            largest_component(&tie).data,
            vec![true, false, false, false, false]
        );
    }
}
