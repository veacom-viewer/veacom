//! The engine's `cochlea` operation (research, not for clinical use): the app's inner-ear outline in, the cochlear
//! frame, the outer wall by degree and the measures out, in the shape the app's 3D scene takes
//! (`src/imaging/cochleaScene.ts`, `SceneInputs`).
//!
//! The outline comes from the page, so everything about it is checked before the construction runs: the grid's size,
//! the mask's length, the affine and the two points. A bad request is refused, never a panic.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use super::volume::spacing;
use super::{Affine, Mask, Params, summarize, trace};

/// The longest side of the outline's grid, in voxels. The app sends 192 (19.2 mm at 0.1 mm).
const MAX_SIDE: usize = 256;
/// The shortest: a grid smaller than this cannot hold a cochlea at any spacing the app uses.
const MIN_SIDE: usize = 8;
/// The shortest step of the grid along one of its axes, in mm: a tenth of the app's 0.1 mm (the fixtures hold 0.1 to
/// 0.2). A grid of `MAX_SIDE` voxels at 0.01 mm is 2.56 mm long, less than the least distance a round window lies from
/// the axis (`r_rw_lo_mm`, 3 mm), so no finer grid holds a basal turn.
const MIN_STEP_MM: f64 = 0.01;
/// The longest: a hundred times the app's. One voxel of 10 mm is wider than the largest distance a round window lies
/// from the axis (`r_rw_hi_mm`, 8 mm), so a coarser grid shows no turn.
const MAX_STEP_MM: f64 = 10.0;

/// What the app sends: the lumen as a mask on a grid, the grid's voxel-to-world affine (row-major 4 × 4, world mm), and
/// the round window and apex points in world mm. `mask` is the mask's voxels in C order (the last axis fastest),
/// packed eight to a byte, most significant bit first (numpy's `packbits`), as hexadecimal.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeasureRequest {
    pub shape: [usize; 3],
    pub affine: [[f64; 4]; 4],
    pub mask: String,
    pub round_window: [f64; 3],
    pub apex: [f64; 3],
}

/// Why there is no answer: the request was not one the operation takes, or the construction found no cochlea in it.
#[derive(Debug, PartialEq)]
pub enum MeasureError {
    Invalid(String),
    Failed(String),
}

#[derive(Serialize)]
pub struct FrameOut {
    origin: [f64; 3],
    x: [f64; 3],
    y: [f64; 3],
    z: [f64; 3],
    r_rw: f64,
    ccw: bool,
}

#[derive(Serialize)]
pub struct CurveOut {
    theta: Vec<i32>,
    r: Vec<f64>,
    z: Vec<f64>,
    carried: Vec<bool>,
    join_deg: i32,
    end_deg: i32,
}

#[derive(Serialize)]
#[allow(
    non_snake_case,
    reason = "the scene's keys, as the research repository writes them"
)]
pub struct MeasuresOut {
    A: Option<f64>,
    B: Option<f64>,
    L360: Option<f64>,
    end_deg: i32,
    r_at_deg: BTreeMap<String, f64>,
}

/// The measurement on one outline, as the 3D scene takes it.
#[derive(Serialize)]
pub struct SceneInputs {
    frame: FrameOut,
    curve: CurveOut,
    measures: MeasuresOut,
    round_window: [f64; 3],
}

fn invalid(reason: &str) -> MeasureError {
    MeasureError::Invalid(reason.into())
}

/// The mask the request holds, after checking its grid and length.
fn unpack(request: &MeasureRequest) -> Result<Mask, MeasureError> {
    if request
        .shape
        .iter()
        .any(|&side| !(MIN_SIDE..=MAX_SIDE).contains(&side))
    {
        return Err(invalid("the outline's grid is out of range"));
    }
    let voxels: usize = request.shape.iter().product();
    let bytes = voxels.div_ceil(8);
    let hex = request.mask.as_bytes();
    if hex.len() != 2 * bytes {
        return Err(invalid("the mask does not fill its grid"));
    }
    let nibble = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let mut packed = Vec::with_capacity(bytes);
    for &[first, second] in hex.as_chunks::<2>().0 {
        let (Some(high), Some(low)) = (nibble(first), nibble(second)) else {
            return Err(invalid("the mask is not lowercase hexadecimal"));
        };
        packed.push(high << 4 | low);
    }
    let data: Vec<bool> = (0..voxels)
        .map(|i| (packed[i / 8] >> (7 - i % 8)) & 1 == 1)
        .collect();
    if !data.iter().any(|&inside| inside) {
        return Err(invalid("the mask is empty"));
    }
    Mask::new(request.shape, data).map_err(|e| MeasureError::Invalid(e.to_string()))
}

fn check_affine(affine: &Affine) -> Result<(), MeasureError> {
    if !affine.iter().flatten().all(|value| value.is_finite()) || affine[3] != [0.0, 0.0, 0.0, 1.0]
    {
        return Err(invalid("the outline's affine is not a finite affine"));
    }
    let m = |r: usize, c: usize| affine[r][c];
    let det = m(0, 0) * (m(1, 1) * m(2, 2) - m(1, 2) * m(2, 1))
        - m(0, 1) * (m(1, 0) * m(2, 2) - m(1, 2) * m(2, 0))
        + m(0, 2) * (m(1, 0) * m(2, 1) - m(1, 1) * m(2, 0));
    // Finite entries can overflow in the products: an infinite determinant, or NaN from the difference of two.
    if !det.is_finite() {
        return Err(invalid("the outline's affine has no finite determinant"));
    }
    if det.abs() < 1e-12 {
        return Err(invalid("the outline's affine is singular"));
    }
    // The columns are the grid's steps. A length that overflows is not in the range either.
    if spacing(affine)
        .iter()
        .any(|step| !(MIN_STEP_MM..=MAX_STEP_MM).contains(step))
    {
        return Err(invalid("the outline's voxel size is out of range"));
    }
    Ok(())
}

/// Runs the cochlea construction (`ref-v2`) on the request's outline.
pub fn measure_request(request: &MeasureRequest) -> Result<SceneInputs, MeasureError> {
    check_affine(&request.affine)?;
    if !request
        .round_window
        .iter()
        .chain(&request.apex)
        .all(|value| value.is_finite())
    {
        return Err(invalid("a point is not finite"));
    }
    let mask = unpack(request)?;
    let params = Params::default();
    let traced = trace(
        &mask,
        &request.affine,
        request.round_window,
        request.apex,
        &params,
    )
    .map_err(|e| MeasureError::Failed(e.to_string()))?;
    let summary = summarize(&traced, &params);
    let (frame, curve, measures) = (&traced.frame, &traced.curve, &summary.measures);
    Ok(SceneInputs {
        frame: FrameOut {
            origin: frame.origin,
            x: frame.x,
            y: frame.y,
            z: frame.z,
            r_rw: frame.r_rw,
            ccw: frame.ccw,
        },
        curve: CurveOut {
            theta: curve.theta.clone(),
            r: curve.r.clone(),
            z: curve.z.clone(),
            carried: curve.carried.clone(),
            join_deg: curve.join_deg,
            end_deg: curve.end_deg,
        },
        measures: MeasuresOut {
            A: measures.a,
            B: measures.b,
            L360: measures.length_to(360),
            end_deg: measures.end_deg,
            r_at_deg: measures
                .r_at_deg
                .iter()
                .filter_map(|&(deg, r)| r.map(|r| (deg.to_string(), r)))
                .collect(),
        },
        round_window: request.round_window,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/cochlea");

    fn fixture(name: &str) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(format!("{DIR}/{name}.json")).unwrap()).unwrap()
    }

    fn affine_of(doc: &serde_json::Value) -> Affine {
        std::array::from_fn(|r| std::array::from_fn(|c| doc["affine"][r][c].as_f64().unwrap()))
    }

    /// The parity phantom `phantom_fine_r_cochlea` as the app would send it.
    fn phantom() -> MeasureRequest {
        let doc = fixture("phantom_fine_r_cochlea");
        let mut packed = Vec::new();
        flate2::read::ZlibDecoder::new(
            &std::fs::read(format!("{DIR}/phantom_fine_r_cochlea.mask.zlib")).unwrap()[..],
        )
        .read_to_end(&mut packed)
        .unwrap();
        let num = |v: &serde_json::Value| v.as_f64().unwrap();
        MeasureRequest {
            shape: std::array::from_fn(|i| doc["shape"][i].as_u64().unwrap() as usize),
            affine: affine_of(&doc),
            mask: packed.iter().map(|b| format!("{b:02x}")).collect(),
            round_window: std::array::from_fn(|i| num(&doc["round_window"][i])),
            apex: std::array::from_fn(|i| num(&doc["seed_point"][i])),
        }
    }

    #[test]
    fn measures_the_parity_phantom_as_the_scene_vectors_expect() {
        let reply = serde_json::to_value(measure_request(&phantom()).unwrap()).unwrap();
        // tests/fixtures/inner-ear-scene-vectors.json in the app: A 9.290194, B 8.214719 on this phantom.
        assert!((reply["measures"]["A"].as_f64().unwrap() - 9.290194).abs() < 1e-5);
        assert!((reply["measures"]["B"].as_f64().unwrap() - 8.214719).abs() < 1e-5);
        assert_eq!(reply["curve"]["end_deg"], 937);
        assert_eq!(reply["curve"]["theta"].as_array().unwrap().len(), 938);
        assert!(reply["measures"]["r_at_deg"]["180"].is_f64());
    }

    /// Every value of `got` against `want`: numbers within 1e-6, everything else exactly. The vectors write numpy's
    /// booleans as 0 and 1.
    fn assert_same(got: &serde_json::Value, want: &serde_json::Value, at: &str) {
        use serde_json::Value;
        match (got, want) {
            (Value::Number(a), Value::Number(b)) => {
                let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
                assert!((a - b).abs() < 1e-6, "{at}: {a} against {b}");
            }
            (Value::Bool(a), Value::Number(b)) => {
                assert_eq!(Some(u64::from(*a)), b.as_u64(), "{at}");
            }
            (Value::Array(a), Value::Array(b)) => {
                assert_eq!(a.len(), b.len(), "{at}: length");
                for (i, (a, b)) in a.iter().zip(b).enumerate() {
                    assert_same(a, b, &format!("{at}[{i}]"));
                }
            }
            (Value::Object(a), Value::Object(b)) => {
                let mut keys: Vec<_> = a.keys().collect();
                let mut wanted: Vec<_> = b.keys().collect();
                keys.sort();
                wanted.sort();
                assert_eq!(keys, wanted, "{at}: keys");
                for (key, value) in a {
                    assert_same(value, &b[key], &format!("{at}.{key}"));
                }
            }
            _ => assert_eq!(got, want, "{at}"),
        }
    }

    #[test]
    fn answers_what_the_apps_scene_takes() {
        // The app's scene test feeds these inputs (written by the research repository's reference.py on the same
        // phantom) to src/imaging/cochleaScene.ts: the reply must hold the same values, to rounding.
        let vectors: serde_json::Value = serde_json::from_slice(
            &std::fs::read(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../tests/fixtures/inner-ear-scene-vectors.json"
            ))
            .unwrap(),
        )
        .unwrap();
        let wanted = &vectors["inputs"];
        let reply = serde_json::to_value(measure_request(&phantom()).unwrap()).unwrap();
        for part in ["frame", "curve", "measures", "round_window"] {
            assert_same(&reply[part], &wanted[part], part);
        }
    }

    #[test]
    fn refuses_what_it_cannot_measure_without_panicking() {
        let good = phantom();
        let with = |change: &dyn Fn(&mut MeasureRequest)| {
            let mut request = phantom();
            change(&mut request);
            measure_request(&request).err()
        };
        // A grid out of range, with a mask that fills it, so only the grid's size can refuse it.
        for shape in [[300, 10, 10], [4, 4, 4]] {
            let refused = with(&|r| {
                let voxels: usize = shape.iter().product();
                let mut packed = vec![0u8; voxels.div_ceil(8)];
                packed[0] = 0x80;
                r.shape = shape;
                r.mask = packed.iter().map(|b| format!("{b:02x}")).collect();
            });
            assert_eq!(
                refused,
                Some(invalid("the outline's grid is out of range")),
                "{shape:?}"
            );
        }
        assert!(matches!(
            with(&|r| {
                r.mask.pop();
            }),
            Some(MeasureError::Invalid(_))
        ));
        assert!(matches!(
            with(&|r| r.mask = r.mask.to_uppercase()),
            Some(MeasureError::Invalid(_))
        ));
        assert!(matches!(
            with(&|r| r.mask = "0".repeat(good.mask.len())),
            Some(MeasureError::Invalid(_))
        ));
        assert_eq!(
            with(&|r| r.affine[0][0] = f64::NAN),
            Some(invalid("the outline's affine is not a finite affine"))
        );
        assert_eq!(
            with(&|r| r.affine = [[0.0; 4], [0.0; 4], [0.0; 4], [0.0, 0.0, 0.0, 1.0]]),
            Some(invalid("the outline's affine is singular"))
        );
        // One step of the phantom's 0.1 mm grid at 0.005 mm, then one at 20 mm.
        for (axis, step) in [(0, 0.005), (2, 20.0)] {
            assert_eq!(
                with(&|r| r.affine[axis][axis] = step),
                Some(invalid("the outline's voxel size is out of range")),
                "{step} mm"
            );
        }
        assert!(matches!(
            with(&|r| r.round_window[1] = f64::INFINITY),
            Some(MeasureError::Invalid(_))
        ));
        // One voxel: a mask the construction cannot use is an error, not a panic.
        let lone = with(&|r| {
            let voxels: usize = r.shape.iter().product();
            let mut packed = vec![0u8; voxels.div_ceil(8)];
            packed[voxels / 16] = 0x80;
            r.mask = packed.iter().map(|b| format!("{b:02x}")).collect();
        });
        assert!(matches!(lone, Some(MeasureError::Failed(_))), "{lone:?}");
    }

    #[test]
    fn refuses_an_affine_whose_numbers_overflow_or_whose_steps_are_out_of_range() {
        let grid = |a: f64, b: f64, c: f64| -> Affine {
            [
                [a, 0.0, 0.0, 0.0],
                [0.0, b, 0.0, 0.0],
                [0.0, 0.0, c, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ]
        };
        // Finite entries, but 1e155 * 1e155 is infinite: an infinite determinant.
        let no_determinant = Err(invalid("the outline's affine has no finite determinant"));
        assert_eq!(check_affine(&grid(1e155, 1e155, 1e155)), no_determinant);
        // Every entry 1e200: the difference of two infinite products, NaN, which is not below the singular threshold.
        let mut full = grid(1e200, 1e200, 1e200);
        for row in &mut full[..3] {
            row[..3].fill(1e200);
        }
        assert_eq!(check_affine(&full), no_determinant);
        let out_of_range = Err(invalid("the outline's voxel size is out of range"));
        assert_eq!(check_affine(&grid(0.005, -0.1, 0.1)), out_of_range);
        assert_eq!(check_affine(&grid(0.1, -0.1, 20.0)), out_of_range);
        // The determinant is finite, -1e198, but the first column's length overflows.
        assert_eq!(check_affine(&grid(1e200, -0.1, 0.1)), out_of_range);
        // The ends of the range are in it.
        assert_eq!(check_affine(&grid(0.01, 0.01, 0.01)), Ok(()));
        assert_eq!(check_affine(&grid(10.0, 10.0, 10.0)), Ok(()));
    }

    #[test]
    fn takes_the_affine_of_every_phantom() {
        // Steps of 0.1 mm, and 0.156 and 0.2 mm on the CT phantom.
        let cases = fixture("fixtures")["phantom_cases"].clone();
        let cases = cases.as_array().unwrap();
        assert_eq!(cases.len(), 6);
        for name in cases {
            let name = name.as_str().unwrap();
            assert_eq!(check_affine(&affine_of(&fixture(name))), Ok(()), "{name}");
        }
    }

    #[test]
    fn refuses_unknown_fields() {
        let json = r#"{"shape":[8,8,8],"affine":[[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]],"mask":"","roundWindow":[0,0,0],"apex":[0,0,0],"extra":1}"#;
        assert!(serde_json::from_str::<MeasureRequest>(json).is_err());
    }
}
