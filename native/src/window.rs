//! Window the selected frame or reconstructed plane. The renderer receives two numbers.
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::geometry::multiply;
use crate::model::{PixelBuffer, SourceSeries};
use crate::sampling::{FrameRef, Grid, PatientPoint, PlaneSample, Vector, plane_sample};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Window {
    pub frame: Option<FrameRef>,
    pub plane: Option<PlaneGrid>,
    pub automatic: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaneGrid {
    origin: PatientPoint,
    right: Vector,
    down: Vector,
    columns: usize,
    rows: usize,
}

/// A window measured on values, and whether it is LINEAR_EXACT.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Measured {
    pub center: f64,
    pub width: f64,
    pub exact: bool,
}

/// Ranges from here on are drawn with LINEAR even when their values are not whole numbers.
pub const LINEAR_FROM: f64 = 100.;

/// Whether two values differ by more than the rounding of the numbers they were calculated with.
pub fn apart(low: f64, high: f64) -> bool {
    high - low > 1e-6 * low.abs().max(high.abs())
}

/// Whether an image holds whole numbers only, by its pixels' type or a sample of them: a plane between its voxels
/// does not.
fn holds_whole(pixels: &PixelBuffer) -> bool {
    if !matches!(pixels, PixelBuffer::F32(_) | PixelBuffer::F64(_)) {
        return true;
    }
    let step = (pixels.len() / 1_000_000).max(1);
    (0..pixels.len())
        .step_by(step)
        .map(|i| pixels.value(i))
        .all(|v| !v.is_finite() || v.fract() == 0.)
}

/// The window that shows the values from `low` to `high`. LINEAR (PS3.3 C.11.2.1.2.1) is made for whole numbers: it
/// draws a range one unit narrower than its width, and no width below one. Of values between whole numbers (a map in
/// mm2/s, a dose in gray) it would show the upper part, or all, as white, so a narrow range of them gets
/// LINEAR_EXACT (C.11.2.1.3.2), which draws the range itself, however narrow it is.
pub fn range_window(low: f64, high: f64, whole: bool) -> Measured {
    let range = high - low;
    let exact = !whole && apart(low, high) && range < LINEAR_FROM;
    Measured {
        center: low * 0.5 + high * 0.5,
        width: if exact { range } else { range.max(1.) },
        exact,
    }
}

pub fn calculate(source: &SourceSeries, pixels: &PixelBuffer, request: &Window) -> Result<Value> {
    let [nx, ny, _] = source.info.dimensions;
    ensure!(
        source.info.components == 1 && nx > 0 && ny > 0,
        "Windowing requires a scalar image"
    );
    let plane = if let Some(p) = &request.plane {
        ensure!(
            source.info.can_reconstruct && request.frame.is_none(),
            "Invalid reconstructed plane"
        );
        let count = p.columns.saturating_mul(p.rows);
        ensure!(
            count > 0
                && count <= 16_000_000
                && [p.origin.0, p.right, p.down]
                    .iter()
                    .flatten()
                    .all(|n| n.is_finite()),
            "Invalid plane grid"
        );
        let grid = Grid::new(
            source.info.origin,
            source.info.direction,
            source.info.spacing,
        )?;
        Some((
            p.columns,
            count,
            grid.index(p.origin).0,
            multiply(grid.inverse, p.right),
            multiply(grid.inverse, p.down),
        ))
    } else {
        None
    };
    let length = plane.map_or(pixels.len(), |p| p.1);
    let sample = |i: usize| {
        if let Some((width, _, start, right, down)) = plane {
            let p = std::array::from_fn(|a| {
                start[a] + (i % width) as f64 * right[a] + (i / width) as f64 * down[a]
            });
            return match plane_sample(source, pixels, p) {
                PlaneSample::Value(v) => Some(v),
                _ => None,
            };
        }
        let value = pixels.value(i);
        let frame = request.frame.as_ref().map_or(i / (nx * ny), |f| f.index);
        (value.is_finite() && !pixels.is_padding(source, frame, value)).then_some(value)
    };
    let count = if request.automatic {
        length.min(65_536)
    } else {
        length
    };
    let mut samples = Vec::with_capacity(if request.automatic { count } else { 0 });
    let (mut low, mut high, mut whole) = (f64::INFINITY, f64::NEG_INFINITY, true);
    for n in 0..count {
        let i = if count == length || count <= 1 {
            n
        } else {
            (n as u64 * (length - 1) as u64 / (count - 1) as u64) as usize
        };
        if let Some(value) = sample(i) {
            low = low.min(value);
            high = high.max(value);
            whole = whole && value.fract() == 0.;
            if request.automatic {
                samples.push(value);
            }
        }
    }
    if low > high {
        return Ok(Value::Null);
    }
    if request.automatic {
        samples.sort_unstable_by(f64::total_cmp);
        let index = request.frame.as_ref().map(|f| f.index);
        let corner_fill = index.is_some_and(|i| source.frames[i].metadata.padding_range.is_none())
            && source.info.padding_range.is_none()
            && source.info.modality == "CT"
            && source.info.value_unit == "HU"
            && low < -1024.
            && [0, nx - 1, (ny - 1) * nx, nx * ny - 1]
                .into_iter()
                .all(|i| sample(i) == Some(low));
        let start = if corner_fill {
            samples.partition_point(|v| *v <= low)
        } else {
            0
        };
        let values = if samples.len() - start >= 16 {
            &samples[start..]
        } else {
            &samples
        };
        let percentile = |q: f64| {
            let p = (values.len() - 1) as f64 * q;
            values[p.floor() as usize] * (1. - p.fract()) + values[p.ceil() as usize] * p.fract()
        };
        let ends = (low, high);
        low = percentile(0.01);
        high = percentile(0.99);
        // Nearly all values are the same one: the few others are what there is to see.
        if !whole && !apart(low, high) {
            (low, high) = ends;
        }
    }
    let whole = whole || (request.plane.is_some() && holds_whole(pixels));
    let shown = range_window(low, high, whole);
    let mut window = json!({"windowCenter": shown.center, "windowWidth": shown.width});
    if shown.exact {
        window["exactWindow"] = Value::Bool(true);
    }
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_narrow_range_between_whole_numbers_is_drawn_from_end_to_end() {
        let window = |low, high, whole| {
            let shown = range_window(low, high, whole);
            (shown.center, shown.width, shown.exact)
        };
        assert_eq!(window(0.25, 0.75, false), (0.5, 0.5, true));
        assert_eq!(window(0., 99.5, false), (49.75, 99.5, true));
        // As before: whole numbers, wide ranges, and a single value.
        assert_eq!(window(0., 3., true), (1.5, 3., false));
        assert_eq!(window(0., 1., true), (0.5, 1., false));
        assert_eq!(window(0.5, 100.5, false), (50.5, 100., false));
        assert_eq!(window(0.25, 0.25, false), (0.25, 1., false));
        // Rounding is no range: a tilted plane in a fill of -1000.
        assert_eq!(window(-1000., -1000. + 3e-13, false).1, 1.);
        assert_eq!(window(0., 1e-9, false), (5e-10, 1e-9, true));
    }
}
