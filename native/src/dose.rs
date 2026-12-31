//! RT Dose (PS3.3 C.8.8.3): the planes of a dose in one file, and what its stored values are.

use crate::{
    geometry::cross,
    ingest::{number, numbers, text, valid_orientation},
};
use dicom_core::Tag;
use dicom_object::InMemDicomObject;

pub struct DoseGrid {
    /// What a stored value is multiplied by to give the dose (Dose Grid Scaling); None where the file gives no number
    /// that can be: its values are then the stored ones.
    pub scaling: Option<f64>,
    /// The doses are in gray, and not relative to some other dose.
    gray: bool,
    /// Where each frame's first pixel lies.
    planes: Option<Vec<[f64; 3]>>,
}

impl DoseGrid {
    /// None where the file is no RT Dose.
    pub fn read(obj: &InMemDicomObject, frames: usize) -> Option<Self> {
        if text(obj, Tag(0x0008, 0x0016)) != dicom_dictionary_std::uids::RT_DOSE_STORAGE {
            return None;
        }
        Some(Self {
            scaling: number(obj, Tag(0x3004, 0x000e)).filter(|scaling| *scaling > 0.),
            gray: text(obj, Tag(0x3004, 0x0002)) == "GY",
            planes: planes(obj, frames),
        })
    }

    pub fn position(&self, frame: usize) -> Option<[f64; 3]> {
        self.planes.as_ref()?.get(frame).copied()
    }

    /// The unit of the scaled values; None where the values are the stored ones.
    pub fn unit(&self) -> Option<&'static str> {
        self.scaling?;
        Some(if self.gray { "Gy" } else { "a.u." })
    }
}

/// The planes of a dose with several frames, by its Grid Frame Offset Vector (C.8.8.3.2): distances from Image
/// Position along the cross product of the row and column directions where the first is 0, or the planes' own z where
/// the first is that of Image Position and the grid lies along the patient's x and y. Any other vector says nothing
/// certain about where the planes are.
fn planes(obj: &InMemDicomObject, frames: usize) -> Option<Vec<[f64; 3]>> {
    if frames < 2 {
        return None;
    }
    let origin: [f64; 3] = numbers(obj, Tag(0x0020, 0x0032))?;
    let orientation = numbers(obj, Tag(0x0020, 0x0037)).filter(|&o| valid_orientation(o))?;
    let offsets = obj.get(Tag(0x3004, 0x000c))?.to_multi_float64().ok()?;
    let [rising, falling] =
        [1., -1.].map(|sign| (offsets.windows(2)).all(|pair| (pair[1] - pair[0]) * sign > 0.));
    if offsets.len() != frames || offsets.iter().any(|v| !v.is_finite()) || !(rising || falling) {
        return None;
    }
    let close = |a: f64, b: f64, by: f64| (a - b).abs() <= by;
    let axial = (orientation.iter().zip([1., 0., 0., 0., 1., 0.])).all(|(&a, b)| close(a, b, 1e-6));
    let first = if offsets[0] == 0. {
        0.
    } else if axial && close(offsets[0], origin[2], 1e-3) {
        origin[2]
    } else {
        return None;
    };
    let [x, y, z, u, v, w] = orientation;
    let normal = cross([x, y, z], [u, v, w]);
    Some(
        offsets
            .iter()
            .map(|offset| [0, 1, 2].map(|axis| origin[axis] + (offset - first) * normal[axis]))
            .collect(),
    )
}
