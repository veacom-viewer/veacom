//! The port's numpy and scipy routines against the libraries themselves, on random inputs and the libraries' answers
//! written by a script outside this repository, floats as IEEE bit patterns so that equality is exact:
//! `COCHLEA_PRIMITIVES=/path/primitives.json cargo test --release cochlea::against_numpy -- --ignored --nocapture`.
//! A routine that claims to reproduce the library's rounding must match it bit for bit; the others print their
//! largest difference and are held to a bound.

use serde_json::Value;

use super::linalg::{self, V3};
use super::volume::{self, Affine};
use super::wall::{self, Row};
use super::{Mask, Params, curve, signal};

fn float(v: &Value) -> f64 {
    f64::from_bits(
        v.as_u64()
            .unwrap_or_else(|| panic!("not a bit pattern: {v}")),
    )
}

fn floats(v: &Value) -> Vec<f64> {
    v.as_array().unwrap().iter().map(float).collect()
}

fn floats32(v: &Value) -> Vec<f32> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| f32::from_bits(x.as_u64().unwrap() as u32))
        .collect()
}

fn flags(v: &Value) -> Vec<bool> {
    v.as_str().unwrap().bytes().map(|b| b == b'1').collect()
}

fn indices(v: &Value) -> Vec<usize> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_u64().unwrap() as usize)
        .collect()
}

fn shape3(v: &Value) -> [usize; 3] {
    std::array::from_fn(|i| v[i].as_u64().unwrap() as usize)
}

fn points(v: &Value) -> Vec<V3> {
    floats(v).chunks(3).map(|c| [c[0], c[1], c[2]]).collect()
}

fn same_bits(a: &[f64], b: &[f64]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.to_bits() == y.to_bits())
}

fn worst(a: &[f64], b: &[f64]) -> f64 {
    assert_eq!(a.len(), b.len());
    a.iter()
        .zip(b)
        .map(|(x, y)| (x - y).abs())
        .fold(0.0, f64::max)
}

fn report(name: &str, cases: usize, exact: usize, largest: f64) {
    eprintln!("{name:16} {cases:4} cases, {exact:4} bit for bit, largest difference {largest:.1e}");
}

fn exact_section(doc: &Value, name: &str, mut check: impl FnMut(&Value) -> bool) {
    let cases = doc[name].as_array().unwrap();
    let exact = cases.iter().filter(|c| check(c)).count();
    report(name, cases.len(), exact, 0.0);
    assert_eq!(
        exact,
        cases.len(),
        "{name}: {} of {} differ",
        cases.len() - exact,
        cases.len()
    );
}

#[test]
#[ignore = "needs COCHLEA_PRIMITIVES"]
fn routines_match_numpy_and_scipy() {
    let path =
        std::env::var("COCHLEA_PRIMITIVES").expect("COCHLEA_PRIMITIVES names the vectors file");
    let doc: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();

    exact_section(&doc, "arange", |c| {
        same_bits(
            &wall::arange(float(&c["start"]), float(&c["stop"]), float(&c["step"])).unwrap(),
            &floats(&c["out"]),
        )
    });
    exact_section(&doc, "sum", |c| {
        let x = floats(&c["x"]);
        let sum = linalg::pairwise_sum(&x).to_bits() == float(&c["sum"]).to_bits();
        sum && (x.is_empty() || linalg::mean(&x).to_bits() == float(&c["mean"]).to_bits())
    });
    exact_section(&doc, "mean_rows", |c| {
        same_bits(&linalg::mean_rows(&points(&c["rows"])), &floats(&c["mean"]))
    });
    exact_section(&doc, "median", |c| {
        linalg::median(&floats(&c["x"])).to_bits() == float(&c["median"]).to_bits()
    });
    exact_section(&doc, "interp", |c| {
        let (xp, fp) = (floats(&c["xp"]), floats(&c["fp"]));
        let got: Vec<f64> = floats(&c["x"])
            .iter()
            .map(|&x| signal::interp(x, &xp, &fp))
            .collect();
        same_bits(&got, &floats(&c["out"]))
    });
    exact_section(&doc, "median3", |c| {
        same_bits(&signal::median3(&floats(&c["x"])), &floats(&c["out"]))
    });
    exact_section(&doc, "find_peaks", |c| {
        signal::find_peaks(&floats(&c["x"]), float(&c["prominence"])) == indices(&c["peaks"])
    });
    exact_section(&doc, "gaussian", |c| {
        let mut data = floats32(&c["data"]);
        volume::gaussian_filter(&mut data, shape3(&c["shape"]), float(&c["sigma"]));
        let want = floats32(&c["out"]);
        data.iter()
            .zip(&want)
            .all(|(a, b)| a.to_bits() == b.to_bits())
    });
    exact_section(&doc, "label2d", |c| {
        let [nr, nz] = [
            c["shape"][0].as_u64().unwrap() as usize,
            c["shape"][1].as_u64().unwrap() as usize,
        ];
        let mask = flags(&c["mask"]);
        let (lab, n) = wall::label(|v| mask[v], nr, nz);
        n as u64 == c["n"].as_u64().unwrap()
            && lab.iter().map(|&l| l as usize).collect::<Vec<_>>() == indices(&c["labels"])
    });
    exact_section(&doc, "lcc", |c| {
        let mask = Mask::new(shape3(&c["shape"]), flags(&c["mask"])).unwrap();
        volume::largest_component(&mask).data == flags(&c["out"])
    });
    exact_section(&doc, "map_coordinates", |c| {
        let mask = Mask::new(shape3(&c["shape"]), flags(&c["mask"])).unwrap();
        let want = floats32(&c["out"]);
        points(&c["coords"])
            .iter()
            .zip(&want)
            .all(|(p, w)| (wall::trilinear(&mask, *p) as f32).to_bits() == w.to_bits())
    });
    exact_section(&doc, "crop", |c| {
        let mask = Mask::new(shape3(&c["shape"]), flags(&c["mask"])).unwrap();
        let aff: Affine = {
            let a = floats(&c["affine"]);
            std::array::from_fn(|r| std::array::from_fn(|k| a[r * 4 + k]))
        };
        let (sub, a2) = volume::crop_mask(&mask, &aff, float(&c["margin"])).unwrap();
        let flat: Vec<f64> = a2.iter().flatten().copied().collect();
        sub.shape.to_vec() == indices(&c["out_shape"])
            && same_bits(&flat, &floats(&c["out_affine"]))
            && sub.data == flags(&c["out"])
            && volume::largest_component(&sub).data == flags(&c["lcc"])
    });
    exact_section(&doc, "sections", |c| {
        let (rs, zs, val) = (floats(&c["rs"]), floats(&c["zs"]), floats32(&c["val"]));
        let st = wall::blob_stats(&indices(&c["blob"]), &val, &rs, &zs);
        let stats = st.r_out.to_bits() == float(&c["r_out"]).to_bits()
            && st.z_out.to_bits() == float(&c["z_out"]).to_bits()
            && st.area as u64 == c["area"].as_u64().unwrap();
        let bulges = c["piece"].is_null() || {
            let got = wall::edge_bulges(
                &indices(&c["piece"]),
                &val,
                &rs,
                &zs,
                float(&c["prominence"]),
            );
            let want: Vec<(f64, f64)> = c["bulges"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| (float(&b[0]), float(&b[1])))
                .collect();
            got.len() == want.len()
                && got
                    .iter()
                    .zip(&want)
                    .all(|(g, w)| g.0.to_bits() == w.0.to_bits() && g.1.to_bits() == w.1.to_bits())
        };
        stats && bulges
    });
    exact_section(&doc, "settle", |c| {
        let carried = flags(&c["carried"]);
        let rows: Vec<Row> = carried
            .iter()
            .enumerate()
            .map(|(i, &carried)| Row {
                theta: 91 + i as i32,
                r: 1.0,
                z: 2.0,
                carried,
            })
            .collect();
        let p = Params {
            min_run_deg: c["min_run_deg"].as_u64().unwrap() as usize,
            max_carried_deg: c["max_carried_deg"].as_u64().unwrap() as usize,
            ..Params::default()
        };
        let settled: Vec<bool> = wall::settle(rows, &p).iter().map(|r| r.carried).collect();
        let runs: Vec<(usize, usize)> = c["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r[0].as_u64().unwrap() as usize,
                    r[1].as_u64().unwrap() as usize,
                )
            })
            .collect();
        settled == flags(&c["out"]) && curve::runs(&carried) == runs
    });

    // Routines that come from another solve than the library's: bounded, not bit for bit.
    let mut largest = 0.0f64;
    let cases = doc["savgol"].as_array().unwrap();
    for c in cases {
        let w = c["window"].as_u64().unwrap() as usize;
        largest = largest.max(worst(
            &signal::savgol_interp(&floats(&c["x"]), w).unwrap(),
            &floats(&c["out"]),
        ));
        largest = largest.max(worst(
            &signal::savgol_coeffs(w).unwrap(),
            &floats(&c["coeffs"]),
        ));
    }
    report("savgol", cases.len(), 0, largest);
    assert!(largest < 1e-12);

    let (mut largest, cases) = (0.0f64, doc["slope"].as_array().unwrap());
    for c in cases {
        let want = float(&c["slope"]);
        largest = largest
            .max((signal::slope(&floats(&c["t"]), &floats(&c["y"])) - want).abs() / want.abs());
    }
    report("slope (relative)", cases.len(), 0, largest);
    assert!(largest < 1e-10);

    let (mut largest, cases) = (0.0f64, doc["eigen"].as_array().unwrap());
    for c in cases {
        let m = floats(&c["m"]);
        let (mut vals, _) = linalg::symmetric_eigen(std::array::from_fn(|r| {
            std::array::from_fn(|k| m[r * 3 + k])
        }));
        vals.sort_by(f64::total_cmp);
        let want = floats(&c["vals"]);
        let scale = want.iter().fold(0.0f64, |a, v| a.max(v.abs()));
        largest = largest.max(worst(&vals, &want) / scale);
    }
    report("eigen (relative)", cases.len(), 0, largest);
    assert!(largest < 1e-13);

    let (mut largest, cases) = (0.0f64, doc["solve"].as_array().unwrap());
    for c in cases {
        let (a, b) = (floats(&c["a"]), floats(&c["b"]));
        let x = linalg::solve::<4, 1>(
            std::array::from_fn(|r| std::array::from_fn(|k| a[r * 4 + k])),
            std::array::from_fn(|r| [b[r]]),
        )
        .unwrap();
        let want = floats(&c["x"]);
        let scale = want.iter().fold(0.0f64, |acc, v| acc.max(v.abs()));
        largest = largest.max(worst(&x.map(|r| r[0]), &want) / scale);
    }
    report("solve (relative)", cases.len(), 0, largest);
    assert!(largest < 1e-10);

    let (mut largest, mut exact, cases) = (0.0f64, 0, doc["edt"].as_array().unwrap());
    for c in cases {
        let (shape, sp, mask) = (shape3(&c["shape"]), floats(&c["sp"]), flags(&c["mask"]));
        let sp = [sp[0], sp[1], sp[2]];
        let outside: Vec<f64> = volume::squared_distance(|v| mask[v], shape, sp)
            .iter()
            .map(|d| d.sqrt())
            .collect();
        let inside: Vec<f64> = volume::squared_distance(|v| !mask[v], shape, sp)
            .iter()
            .map(|d| d.sqrt())
            .collect();
        let (wo, wi) = (floats(&c["outside"]), floats(&c["inside"]));
        exact += usize::from(same_bits(&outside, &wo) && same_bits(&inside, &wi));
        largest = largest.max(worst(&outside, &wo)).max(worst(&inside, &wi));
    }
    report("edt", cases.len(), exact, largest);
    assert!(largest < 1e-12);

    let (mut largest, mut exact, cases) = (0.0f64, 0, doc["surface"].as_array().unwrap());
    for c in cases {
        let mask = Mask::new(shape3(&c["shape"]), flags(&c["mask"])).unwrap();
        let a = floats(&c["affine"]);
        let aff: Affine = std::array::from_fn(|r| std::array::from_fn(|k| a[r * 4 + k]));
        let s = volume::surface_points(&mask, &aff, 1.0).unwrap();
        let (got_p, got_n): (Vec<f64>, Vec<f64>) = (
            s.points.iter().flatten().copied().collect(),
            s.normals.iter().flatten().copied().collect(),
        );
        let (want_p, want_n) = (floats(&c["points"]), floats(&c["normals"]));
        assert_eq!(got_p.len(), want_p.len(), "surface point count");
        exact += usize::from(same_bits(&got_p, &want_p) && same_bits(&got_n, &want_n));
        largest = largest
            .max(worst(&got_p, &want_p))
            .max(worst(&got_n, &want_n));
    }
    report("surface", cases.len(), exact, largest);
    assert!(largest < 1e-12);

    let (mut largest, cases) = (0.0f64, doc["curves"].as_array().unwrap());
    for c in cases {
        let theta: Vec<i32> = c["theta"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t.as_i64().unwrap() as i32)
            .collect();
        let track = wall::Track {
            r: floats(&c["r"]),
            z: floats(&c["z"]),
            carried: flags(&c["carried"]),
            theta,
            stop_forward: wall::Stop::EndOfLumen,
            stop_backward: wall::Stop::EndOfLumen,
            joined_deg: 0,
        };
        let p = Params {
            smooth_window_deg: c["smooth_window_deg"].as_u64().unwrap() as usize,
            min_join_deg: c["min_join_deg"].as_i64().unwrap() as i32,
            ..Params::default()
        };
        let cv = curve::wall_curve(&track, float(&c["r_rw"]), &p).unwrap();
        assert_eq!(
            (cv.join_deg as i64, cv.end_deg as i64),
            (
                c["join_deg"].as_i64().unwrap(),
                c["end_deg"].as_i64().unwrap()
            )
        );
        assert_eq!(cv.carried, flags(&c["curve_carried"]));
        largest = largest
            .max(worst(&cv.r, &floats(&c["curve_r"])))
            .max(worst(&cv.z, &floats(&c["curve_z"])));
        let m = curve::measures(&cv);
        let want = &c["measures"];
        let mut got: Vec<(String, Option<f64>)> = vec![
            ("A".into(), m.a),
            ("B".into(), m.b),
            ("L_end".into(), Some(m.l_end)),
        ];
        got.extend(m.length_to_deg.iter().map(|(d, v)| (format!("L{d}"), *v)));
        got.extend(
            m.deg_at_mm
                .iter()
                .map(|(mm, v)| (format!("deg_at_{mm}mm"), *v)),
        );
        got.extend(m.r_at_deg.iter().map(|(d, v)| (format!("r_at_{d}"), *v)));
        got.extend(m.z_at_deg.iter().map(|(d, v)| (format!("z_at_{d}"), *v)));
        for (key, value) in got {
            match (value, want[&key].is_null()) {
                (None, true) => {}
                (Some(v), false) => {
                    largest = largest.max(
                        (v - float(&want[&key])).abs()
                            / if key.starts_with("deg") { 100.0 } else { 1.0 },
                    )
                }
                (v, _) => panic!("{key}: {v:?} against {}", want[&key]),
            }
        }
        assert_eq!(m.end_deg as i64, want["end_deg"].as_i64().unwrap());
        assert_eq!(m.join_deg as i64, want["join_deg"].as_i64().unwrap());
    }
    report("wall and measures", cases.len(), 0, largest);
    assert!(largest < 1e-9);
}
