use super::{CropBox, MeshError, VolumeGrid};
use std::collections::VecDeque;

pub(super) struct BoneComponent {
    source_min: [usize; 3],
    row_stride: usize,
    plane_stride: usize,
    bits: Vec<u64>,
    threshold: f32,
    pub bounds: CropBox,
}

impl BoneComponent {
    /// Flood face-connected runs along X. Queue entries and bits use crop-local indices.
    pub fn from_seed(
        grid: &VolumeGrid<'_>,
        crop: CropBox,
        dims: [usize; 3],
        seed: [usize; 3],
        threshold: f32,
    ) -> Result<Self, MeshError> {
        if (0..3).any(|a| seed[a] < crop.min[a] || seed[a] > crop.max[a]) {
            return Err(MeshError::Invalid(
                "componentSeed is outside the extraction crop".into(),
            ));
        }
        let foreground = |x, y, z| {
            grid.sample_valid_f32(x, y, z)
                .is_some_and(|v| v >= threshold)
        };
        if !foreground(seed[0], seed[1], seed[2]) {
            return Err(MeshError::Invalid(
                "componentSeed must be a non-padding voxel at or above thresholdHu".into(),
            ));
        }

        let [nx, ny, nz] = dims;
        let plane_stride = nx * ny;
        let mut bits = vec![0u64; (plane_stride * nz).div_ceil(64)];
        let mut bounds = CropBox {
            min: seed,
            max: seed,
        };
        let mut queue = VecDeque::new();
        let mut enqueue_runs = |queue: &mut VecDeque<[u32; 2]>, lo, hi, y, z| {
            let row = z * plane_stride + y * nx;
            let gy = crop.min[1] + y;
            let gz = crop.min[2] + z;
            let mut x = lo;
            while x <= hi {
                let index = row + x;
                if bits[index / 64] & (1u64 << (index % 64)) != 0
                    || !foreground(crop.min[0] + x, gy, gz)
                {
                    x += 1;
                    continue;
                }
                // Every discovered run is marked in full before enqueueing it.
                let mut first = x;
                while first > 0 && foreground(crop.min[0] + first - 1, gy, gz) {
                    first -= 1;
                }
                let mut last = x;
                while last + 1 < nx && foreground(crop.min[0] + last + 1, gy, gz) {
                    last += 1;
                }
                for i in row + first..=row + last {
                    bits[i / 64] |= 1u64 << (i % 64);
                }
                let min = [crop.min[0] + first, gy, gz];
                let max = [crop.min[0] + last, gy, gz];
                for a in 0..3 {
                    bounds.min[a] = bounds.min[a].min(min[a]);
                    bounds.max[a] = bounds.max[a].max(max[a]);
                }
                // The caller limits the crop to 300M voxels.
                queue.push_back([(row + first) as u32, last as u32]);
                x = last + 1;
            }
        };
        let [x, y, z] = std::array::from_fn(|a| seed[a] - crop.min[a]);
        enqueue_runs(&mut queue, x, x, y, z);
        while let Some([index, last]) = queue.pop_front() {
            let index = index as usize;
            let first = index % nx;
            let last = last as usize;
            let y = index / nx % ny;
            let z = index / plane_stride;
            if y > 0 {
                enqueue_runs(&mut queue, first, last, y - 1, z);
            }
            if y + 1 < ny {
                enqueue_runs(&mut queue, first, last, y + 1, z);
            }
            if z > 0 {
                enqueue_runs(&mut queue, first, last, y, z - 1);
            }
            if z + 1 < nz {
                enqueue_runs(&mut queue, first, last, y, z + 1);
            }
        }
        Ok(Self {
            source_min: crop.min,
            row_stride: nx,
            plane_stride,
            bits,
            threshold,
            bounds,
        })
    }

    #[inline]
    pub fn sample(&self, point: [usize; 3], value: f32) -> f32 {
        if value >= self.threshold {
            let [x, y, z] = std::array::from_fn(|a| point[a] - self.source_min[a]);
            let index = z * self.plane_stride + y * self.row_stride + x;
            if self.bits[index / 64] & (1u64 << (index % 64)) == 0 {
                return self.threshold - 1500.;
            }
        }
        value
    }
}
