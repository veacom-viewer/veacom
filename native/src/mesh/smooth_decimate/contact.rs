//! Uniform grid broad phase for contact between disjoint faces.
use super::triangle_contact::intersects_beyond_shared;
use crate::{mesh::TriMesh, parallel};

#[derive(Clone, Copy)]
struct Bounds {
    lo: [f32; 3],
    hi: [f32; 3],
}

impl Bounds {
    fn overlaps(self, other: Self) -> bool {
        (0..3).all(|i| self.lo[i] <= other.hi[i] && other.lo[i] <= self.hi[i])
    }
}

#[derive(Clone, Copy)]
struct CellRange {
    lo: [usize; 3],
    hi: [usize; 3],
}

impl CellRange {
    fn cells(self, dims: [usize; 3], mut visit: impl FnMut(usize)) {
        for z in self.lo[2]..=self.hi[2] {
            for y in self.lo[1]..=self.hi[1] {
                let row = (z * dims[1] + y) * dims[0];
                for x in self.lo[0]..=self.hi[0] {
                    visit(row + x);
                }
            }
        }
    }
    fn count(self) -> usize {
        (0..3).map(|i| self.hi[i] - self.lo[i] + 1).product()
    }
}

pub(super) fn has_contact(mesh: &TriMesh) -> bool {
    let n = mesh.indices.len();
    let mut lo = [f32::INFINITY; 3];
    let mut hi = [f32::NEG_INFINITY; 3];
    let mut widths = [0f64; 3];
    let bounds: Vec<_> = mesh
        .indices
        .iter()
        .map(|face| {
            let [a, b, c] = face.map(|id| mesh.positions[id as usize]);
            let bb = Bounds {
                lo: std::array::from_fn(|i| a[i].min(b[i]).min(c[i])),
                hi: std::array::from_fn(|i| a[i].max(b[i]).max(c[i])),
            };
            for i in 0..3 {
                lo[i] = lo[i].min(bb.lo[i]);
                hi[i] = hi[i].max(bb.hi[i]);
                widths[i] += f64::from(bb.hi[i]) - f64::from(bb.lo[i]);
            }
            bb
        })
        .collect();
    let mut dims: [usize; 3] = std::array::from_fn(|i| {
        if widths[i] == 0.0 {
            return 1;
        }
        ((f64::from(hi[i]) - f64::from(lo[i])) * n as f64 / widths[i]).clamp(1., 512.) as usize
    });
    // Bound the grid and its entries on long, skew or sparsely sampled meshes.
    let mut ranges = Vec::with_capacity(n);
    let cell_count = loop {
        let cells = dims.iter().product::<usize>();
        if cells <= 2 * n {
            let scale: [f32; 3] = std::array::from_fn(|i| {
                if hi[i] > lo[i] {
                    dims[i] as f32 / (hi[i] - lo[i])
                } else {
                    0.
                }
            });
            ranges.clear();
            let mut entries = 0usize;
            for bb in &bounds {
                let index = |p: f32, i: usize| (((p - lo[i]) * scale[i]) as usize).min(dims[i] - 1);
                let range = CellRange {
                    lo: std::array::from_fn(|i| index(bb.lo[i], i)),
                    hi: std::array::from_fn(|i| index(bb.hi[i], i)),
                };
                entries += range.count();
                if entries > 8 * n {
                    break;
                }
                ranges.push(range);
            }
            if ranges.len() == n {
                break cells;
            }
        }
        for dim in &mut dims {
            *dim = dim.div_ceil(2);
        }
    };
    let mut offsets = vec![0usize; cell_count + 1];
    for &r in &ranges {
        r.cells(dims, |i| offsets[i + 1] += 1);
    }
    for i in 0..cell_count {
        offsets[i + 1] += offsets[i];
    }
    let mut heads = offsets[..cell_count].to_vec();
    let mut entries = vec![0u32; offsets[cell_count]];
    for (id, &r) in ranges.iter().enumerate() {
        r.cells(dims, |i| {
            entries[heads[i]] = id as u32;
            heads[i] += 1
        });
    }
    let threads = if n < 8192 {
        1
    } else {
        parallel::available(4).min(4)
    };
    let chunk_size = cell_count.div_ceil(threads * 8);
    let jobs = (0..cell_count).step_by(chunk_size);
    parallel::try_for_each("mesh-smooth-contacts", threads, jobs, |start| {
        for i in start..(start + chunk_size).min(cell_count) {
            let ids = &entries[offsets[i]..offsets[i + 1]];
            if ids.len() < 2 {
                continue;
            }
            let cell = [
                i % dims[0],
                (i / dims[0]) % dims[1],
                i / (dims[0] * dims[1]),
            ];
            for (k, &a) in ids.iter().enumerate() {
                let fa = mesh.indices[a as usize];
                let min_a = ranges[a as usize].lo;
                for &b in &ids[k + 1..] {
                    if !bounds[a as usize].overlaps(bounds[b as usize]) {
                        continue;
                    }
                    let min_b = ranges[b as usize].lo;
                    if (0..3).any(|d| cell[d] != min_a[d].max(min_b[d])) {
                        continue;
                    }
                    let fb = mesh.indices[b as usize];
                    let mut shared_a = 0u8;
                    let mut shared_b = 0u8;
                    for (ia, &va) in fa.iter().enumerate() {
                        for (ib, &vb) in fb.iter().enumerate() {
                            if va == vb {
                                shared_a |= 1 << ia;
                                shared_b |= 1 << ib;
                            }
                        }
                    }
                    let p = |v: u32| mesh.positions[v as usize];
                    if intersects_beyond_shared(fa.map(p), fb.map(p), shared_a, shared_b) {
                        return Err(());
                    }
                }
            }
        }
        Ok(())
    })
    .is_err()
}
