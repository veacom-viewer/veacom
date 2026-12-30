//! The six phantom fixtures written by `checks/make_parity_fixtures.py` in the cochlea research repository: the exact
//! inputs and what the Python module returned for them. Each stage runs on the Python's own output of the stage
//! before, so a difference points at one stage; then the whole construction runs end to end and is held to the
//! targets set for the port against the Python, and to the phantom criteria of `phase0/REFERENCE_PROTOCOL.md`
//! against the truth.

use std::io::Read;

use serde_json::Value;

use super::linalg::{V3, dot, norm, scale, sub};
use super::wall::Stop;
use super::*;

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/cochlea");

struct Case {
    doc: Value,
    mask: Mask,
    affine: Affine,
    rw: V3,
    seed: V3,
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_else(|| panic!("not a number: {v}"))
}

fn opt(v: &Value) -> Option<f64> {
    v.as_f64()
}

fn vec3(v: &Value) -> V3 {
    std::array::from_fn(|i| num(&v[i]))
}

fn nums(v: &Value) -> Vec<f64> {
    v.as_array().unwrap().iter().map(num).collect()
}

fn load(dir: &str, name: &str) -> Case {
    let doc: Value =
        serde_json::from_slice(&std::fs::read(format!("{dir}/{name}.json")).unwrap()).unwrap();
    let shape: [usize; 3] = std::array::from_fn(|i| doc["shape"][i].as_u64().unwrap() as usize);
    let packed = std::fs::read(format!("{dir}/{name}.mask.zlib")).unwrap();
    let mut bytes = Vec::new();
    flate2::read::ZlibDecoder::new(&packed[..])
        .read_to_end(&mut bytes)
        .unwrap();
    let n: usize = shape.iter().product();
    assert_eq!(bytes.len(), n.div_ceil(8), "{name}: packed mask length");
    // numpy.packbits, most significant bit first
    let data = (0..n)
        .map(|i| (bytes[i / 8] >> (7 - i % 8)) & 1 == 1)
        .collect();
    let affine = std::array::from_fn(|r| std::array::from_fn(|c| num(&doc["affine"][r][c])));
    let (rw, seed) = (vec3(&doc["round_window"]), vec3(&doc["seed_point"]));
    Case {
        mask: Mask::new(shape, data).unwrap(),
        affine,
        rw,
        seed,
        doc,
    }
}

fn frame_from(v: &Value) -> Frame {
    Frame {
        origin: vec3(&v["origin"]),
        x: vec3(&v["x"]),
        y: vec3(&v["y"]),
        z: vec3(&v["z"]),
        r_rw: num(&v["r_rw"]),
        ccw: v["ccw"].as_bool().unwrap(),
        p0: vec3(&v["p0"]),
        pitch_ratio: num(&v["pitch_ratio"]),
    }
}

fn track_from(v: &Value) -> Track {
    Track {
        theta: nums(&v["theta"]).into_iter().map(|t| t as i32).collect(),
        r: nums(&v["r"]),
        z: nums(&v["z"]),
        carried: nums(&v["carried"]).into_iter().map(|c| c != 0.0).collect(),
        stop_forward: Stop::EndOfLumen,
        stop_backward: Stop::EndOfLumen,
        joined_deg: 0,
    }
}

fn curve_from(v: &Value) -> WallCurve {
    WallCurve {
        theta: nums(&v["theta"]).into_iter().map(|t| t as i32).collect(),
        r: nums(&v["r"]),
        z: nums(&v["z"]),
        join_deg: v["join_deg"].as_i64().unwrap() as i32,
        end_deg: v["end_deg"].as_i64().unwrap() as i32,
        carried: nums(&v["carried"]).into_iter().map(|c| c != 0.0).collect(),
    }
}

fn max_abs_diff(a: &[f64], b: &[f64]) -> f64 {
    assert_eq!(a.len(), b.len());
    a.iter()
        .zip(b)
        .map(|(x, y)| (x - y).abs())
        .fold(0.0, f64::max)
}

/// The parameters as the Python's `asdict(Params())` writes them: floats as floats, integers as integers.
fn params_json(p: &Params) -> Value {
    let entries: Vec<(&str, Value)> = vec![
        ("version", p.version.as_str().into()),
        ("normal_sigma_vox", p.normal_sigma_vox.into()),
        ("crop_margin_mm", p.crop_margin_mm.into()),
        ("start_mix", p.start_mix.clone().into()),
        ("start_ball_mm", p.start_ball_mm.clone().into()),
        ("eval_ball_mm", p.eval_ball_mm.into()),
        ("inlier_cos", p.inlier_cos.into()),
        ("pitch_lo", p.pitch_lo.into()),
        ("pitch_hi", p.pitch_hi.into()),
        ("axis_to_mid_mm", p.axis_to_mid_mm.into()),
        ("r_rw_lo_mm", p.r_rw_lo_mm.into()),
        ("r_rw_hi_mm", p.r_rw_hi_mm.into()),
        ("gate_iters", p.gate_iters.into()),
        ("gate_r_margin_mm", p.gate_r_margin_mm.into()),
        ("gate_z_lo_mm", p.gate_z_lo_mm.into()),
        ("gate_z_hi_mm", p.gate_z_hi_mm.into()),
        ("gate_sector_lo_deg", p.gate_sector_lo_deg.into()),
        ("gate_sector_hi_deg", p.gate_sector_hi_deg.into()),
        ("gate_sector_below_z_mm", p.gate_sector_below_z_mm.into()),
        ("irls_iters", p.irls_iters.into()),
        ("cauchy_k", p.cauchy_k.into()),
        ("max_points", p.max_points.into()),
        ("cyl_dr_mm", p.cyl_dr_mm.into()),
        ("cyl_dz_mm", p.cyl_dz_mm.into()),
        ("cyl_r_pad_mm", p.cyl_r_pad_mm.into()),
        ("cyl_z_lo_mm", p.cyl_z_lo_mm.into()),
        ("cyl_z_hi_mm", p.cyl_z_hi_mm.into()),
        ("start_deg", p.start_deg.into()),
        ("start_r_slack_mm", p.start_r_slack_mm.into()),
        ("jump_mm", p.jump_mm.into()),
        ("area_ratio", p.area_ratio.into()),
        ("z_band_mm", p.z_band_mm.into()),
        ("prominence_vox", p.prominence_vox.into()),
        ("nest_r_mm", p.nest_r_mm.into()),
        ("nest_z_mm", p.nest_z_mm.into()),
        ("trend_deg", p.trend_deg.into()),
        ("max_carried_deg", p.max_carried_deg.into()),
        ("min_run_deg", p.min_run_deg.into()),
        ("min_join_deg", p.min_join_deg.into()),
        ("max_deg", p.max_deg.into()),
        ("smooth_window_deg", p.smooth_window_deg.into()),
        ("claimed_deg", p.claimed_deg.into()),
    ];
    Value::Object(
        entries
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect(),
    )
}

/// The phantom's wall: the outer edge r_c + a_c of the tube (`checks/reference_phantom.py`).
fn true_wall(theta_deg: f64) -> f64 {
    let t = theta_deg.to_radians();
    3.9 * (-0.105 * t).exp() + 0.35 + 0.62 * (-0.06 * t).exp() + 0.38
}

/// Where the track must end and how many degrees up to 720 may be carried, per case (`checks/reference_phantom.py`);
/// a fixture written outside this repository may state it as `expect`.
fn expected_track(case: &Case, name: &str) -> ((i32, i32), (usize, usize)) {
    let expect = &case.doc["expect"];
    if !expect.is_null() {
        let pair = |v: &Value| (v[0].as_i64().unwrap(), v[1].as_i64().unwrap());
        let ((lo, hi), (c_lo, c_hi)) = (pair(&expect["end"]), pair(&expect["carried"]));
        return ((lo as i32, hi as i32), (c_lo as usize, c_hi as usize));
    }
    match name {
        "phantom_fine_r_cochlea" | "phantom_fine_l_vestibule_torus" => ((721, 1150), (0, 0)),
        "phantom_ct_r_vestibule_torus" => ((721, 1150), (0, 5)),
        "phantom_fine_r_solid_cap_400" => ((385, 405), (0, 0)),
        "phantom_fine_l_solid_cap_notch" => ((721, 1150), (0, 20)),
        "phantom_fine_r_neck_540_600" => ((721, 1150), (50, 70)),
        _ => panic!("unknown case {name}"),
    }
}

/// Stage checks: each stage on the Python's own output of the stage before. On the machine that wrote the fixtures
/// (macOS arm64) the port agrees to about 1e-12; the tolerances leave room for a last-bit difference in another
/// platform's maths library, which can move a count by a point at a threshold. The targets that bind are in
/// `check_parity` and `check_truth`.
fn check_stages(name: &str, case: &Case, p: &Params) {
    let doc = &case.doc;
    let cp = &doc["checkpoints"];
    let e = &doc["expected"];
    assert_eq!(
        case.mask.data.iter().filter(|&&v| v).count() as u64,
        doc["mask_voxels_true"].as_u64().unwrap()
    );

    let (cropped, aff) = volume::crop_mask(&case.mask, &case.affine, p.crop_margin_mm).unwrap();
    let cropped = volume::largest_component(&cropped);
    let want_shape: Vec<usize> = cp["cropped_shape"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap() as usize)
        .collect();
    assert_eq!(cropped.shape.to_vec(), want_shape, "{name}: cropped shape");
    for (r, row) in aff.iter().enumerate() {
        for (c, v) in row.iter().enumerate() {
            assert!(
                (v - num(&cp["cropped_affine"][r][c])).abs() < 1e-12,
                "{name}: cropped affine"
            );
        }
    }
    let voxels = cropped.data.iter().filter(|&&v| v).count() as u64;
    assert_eq!(
        voxels,
        cp["largest_component_voxels"].as_u64().unwrap(),
        "{name}: largest component"
    );

    let surface = volume::surface_points(&cropped, &aff, p.normal_sigma_vox).unwrap();
    assert_eq!(
        surface.points.len() as u64,
        cp["surface_points"].as_u64().unwrap(),
        "{name}: surface points"
    );
    let mean_p = linalg::mean_rows(&surface.points);
    let mean_n = linalg::mean_rows(&surface.normals);
    assert!(
        norm(sub(mean_p, vec3(&cp["surface_points_mean"]))) < 1e-8,
        "{name}: surface point mean"
    );
    assert!(
        norm(sub(mean_n, vec3(&cp["surface_normals_mean"]))) < 1e-8,
        "{name}: surface normal mean {mean_n:?}"
    );

    // Axis fit on the same surface points.
    let (frame, fit) = axis::fit_axis(&surface, case.rw, case.seed, p).unwrap();
    let want = &e["fit"];
    assert_eq!(
        fit.surface_points as u64,
        want["surface_points"].as_u64().unwrap()
    );
    let starts = want["starts"].as_array().unwrap();
    assert_eq!(fit.starts.len(), starts.len(), "{name}: starts");
    for (got, w) in fit.starts.iter().zip(starts) {
        assert_eq!(
            got.n as u64,
            w["n"].as_u64().unwrap(),
            "{name}: start points"
        );
        assert_eq!(
            got.plausible,
            w["plausible"].as_bool().unwrap(),
            "{name}: start plausible"
        );
        let inliers = w["inliers"].as_i64().unwrap();
        assert!(
            (got.inliers as i64 - inliers).abs() <= 2,
            "{name}: start inliers {} vs {inliers}",
            got.inliers
        );
        assert!(
            (got.pitch.abs() - num(&w["pitch"]).abs()).abs() <= 0.5e-4 + 1e-9,
            "{name}: start pitch"
        );
        assert!(
            (got.axis_to_mid_mm - num(&w["axis_to_mid_mm"])).abs() <= 0.5e-3 + 1e-9,
            "{name}: axis to mid"
        );
        assert!(
            (got.r_rw - num(&w["r_rw"])).abs() <= 0.5e-3 + 1e-9,
            "{name}: start r_rw"
        );
    }
    let gates = want["gates"].as_array().unwrap();
    assert_eq!(fit.gates.len(), gates.len());
    for (got, w) in fit.gates.iter().zip(gates) {
        assert_eq!(
            got.n as u64,
            w["n"].as_u64().unwrap(),
            "{name}: gate points"
        );
        assert!(
            (got.resid_scale - num(&w["resid_scale"])).abs() < 1e-8,
            "{name}: gate scale"
        );
        assert!(
            (got.inliers - num(&w["inliers"])).abs() <= 3.0 / got.n as f64,
            "{name}: gate inliers"
        );
        assert!(
            (got.pitch.abs() - num(&w["pitch"]).abs()).abs() <= 0.5e-4 + 1e-9,
            "{name}: gate pitch"
        );
        assert!(
            (got.r_rw - num(&w["r_rw"])).abs() <= 0.5e-4 + 1e-9,
            "{name}: gate r_rw"
        );
    }
    assert_eq!(
        fit.start_plausible,
        want["start_plausible"].as_bool().unwrap()
    );
    assert_eq!(
        fit.final_plausible,
        want["final_plausible"].as_bool().unwrap()
    );
    let py = frame_from(&e["frame"]);
    for (got, w, what) in [
        (frame.origin, py.origin, "origin"),
        (frame.z, py.z, "z"),
        (frame.x, py.x, "x"),
        (frame.p0, py.p0, "p0"),
    ] {
        assert!(
            norm(sub(got, w)) < 1e-7,
            "{name}: frame {what} {got:?} vs {w:?}"
        );
    }
    assert!((frame.r_rw - py.r_rw).abs() < 1e-7 && frame.ccw == py.ccw);

    // Resampling and tracking in the Python's frame.
    let cyl = wall::cyl_sample(&cropped, &aff, &py, p).unwrap();
    let shape: Vec<u64> = cp["cyl_shape"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect();
    assert_eq!(
        vec![360, cyl.rs.len() as u64, cyl.zs.len() as u64],
        shape,
        "{name}: cylinder grid"
    );
    let lumen = cyl.data.iter().filter(|&&v| v >= 0.5).count() as i64;
    let want_lumen = cp["cyl_lumen_samples"].as_i64().unwrap();
    assert!(
        (lumen - want_lumen).abs() <= 3,
        "{name}: {lumen} lumen samples, the Python {want_lumen}"
    );
    let vox_mm = volume::spacing(&aff)
        .into_iter()
        .fold(f64::NEG_INFINITY, f64::max);
    let track = wall::track_wall(&cyl, py.r_rw, p, vox_mm).unwrap();
    let raw = track_from(&e["raw_track"]);
    let summary = &e["track_summary"];
    assert_eq!(track.theta, raw.theta, "{name}: tracked degrees");
    assert_eq!(track.carried, raw.carried, "{name}: carried degrees");
    assert!(
        max_abs_diff(&track.r, &raw.r) <= 0.5e-5 + 1e-9,
        "{name}: track r"
    );
    assert!(
        max_abs_diff(&track.z, &raw.z) <= 0.5e-5 + 1e-9,
        "{name}: track z"
    );
    assert_eq!(
        track.stop_forward.as_str(),
        summary["stop_forward"].as_str().unwrap(),
        "{name}: forward stop"
    );
    assert_eq!(
        track.stop_backward.as_str(),
        summary["stop_backward"].as_str().unwrap(),
        "{name}: backward stop"
    );
    assert_eq!(
        track.joined_deg as u64,
        summary["joined_deg"].as_u64().unwrap(),
        "{name}: joined degrees"
    );

    // The wall on the Python's raw track (rounded to 5 decimals in the fixture).
    let curve = curve::wall_curve(&raw, py.r_rw, p).unwrap();
    let want = curve_from(&e["wall"]);
    assert_eq!(
        (curve.join_deg, curve.end_deg),
        (want.join_deg, want.end_deg),
        "{name}: join and end"
    );
    assert_eq!(curve.theta, want.theta);
    assert_eq!(curve.carried, want.carried, "{name}: wall carried");
    assert!(
        max_abs_diff(&curve.r, &want.r) < 2e-5,
        "{name}: wall r {}",
        max_abs_diff(&curve.r, &want.r)
    );
    assert!(
        max_abs_diff(&curve.z, &want.z) < 2e-5,
        "{name}: wall z {}",
        max_abs_diff(&curve.z, &want.z)
    );

    // The measures on the Python's wall (rounded to 5 decimals in the fixture).
    let m = curve::measures(&want);
    let wm = &e["measures"];
    let close = |got: Option<f64>, w: &Value, tol: f64, what: &str| match (got, opt(w)) {
        (Some(g), Some(w)) => assert!((g - w).abs() < tol, "{name}: {what} {g} vs {w}"),
        (None, None) => {}
        (g, w) => panic!("{name}: {what} {g:?} vs {w:?}"),
    };
    close(m.a, &wm["A"], 2e-5, "A");
    close(m.b, &wm["B"], 2e-5, "B");
    close(Some(m.l_end), &wm["L_end"], 1e-3, "L_end");
    for d in [360, 540, 630, 720, 900] {
        close(m.length_to(d), &wm[format!("L{d}")], 1e-3, "length");
    }
    for (mm, key) in [(20.0, "20"), (24.0, "24"), (28.0, "28"), (31.5, "31.5")] {
        close(
            m.deg_at(mm),
            &wm[format!("deg_at_{key}mm")],
            1e-2,
            "angle at a length",
        );
    }
    for (d, v) in &m.r_at_deg {
        close(*v, &wm["r_at_deg"][d.to_string()], 2e-5, "r at a degree");
    }
    for (d, v) in &m.z_at_deg {
        close(*v, &wm["z_at_deg"][d.to_string()], 2e-5, "z at a degree");
    }
    assert_eq!((m.end_deg, m.join_deg), (want.end_deg, want.join_deg));
}

struct Parity {
    axis_deg: f64,
    axis_mm: f64,
    a: f64,
    b: f64,
    l360: f64,
    l720: Option<f64>,
    deg_at: [Option<f64>; 3],
    end: i32,
}

/// End to end: the port's result against the Python's, under the targets set for the port.
fn check_parity(name: &str, case: &Case, s: &Summary) -> Parity {
    let e = &case.doc["expected"];
    let py = frame_from(&e["frame"]);
    let wm = &e["measures"];
    let (axis_deg, axis_mm) = axis_difference(&py, &s.frame);
    let diff = |got: Option<f64>, key: &str| match (got, opt(&wm[key])) {
        (Some(g), Some(w)) => Some(g - w),
        (None, None) => None,
        (g, w) => panic!("{name}: {key} exists on one side only: {g:?} vs {w:?}"),
    };
    let m = &s.measures;
    let out = Parity {
        axis_deg,
        axis_mm,
        a: diff(m.a, "A").unwrap(),
        b: diff(m.b, "B").unwrap(),
        l360: diff(m.length_to(360), "L360").unwrap(),
        l720: diff(m.length_to(720), "L720"),
        deg_at: [20.0, 24.0, 28.0].map(|mm| {
            let key = format!("deg_at_{mm}mm").replace(".0mm", "mm");
            diff(m.deg_at(mm), &key)
        }),
        end: m.end_deg - wm["end_deg"].as_i64().unwrap() as i32,
    };
    assert_eq!(s.frame.ccw, py.ccw, "{name}: coil direction");
    assert!(
        out.axis_deg <= 0.3,
        "{name}: axis direction {} deg from the Python",
        out.axis_deg
    );
    assert!(
        out.axis_mm <= 0.03,
        "{name}: axis position {} mm from the Python",
        out.axis_mm
    );
    assert!(
        out.a.abs() <= 0.03 && out.b.abs() <= 0.03,
        "{name}: A {} B {} from the Python",
        out.a,
        out.b
    );
    assert!(
        out.l360.abs() <= 0.08,
        "{name}: length to 360 {} from the Python",
        out.l360
    );
    if let Some(d) = out.l720 {
        assert!(d.abs() <= 0.15, "{name}: length to 720 {d} from the Python");
    }
    for d in out.deg_at.iter().flatten() {
        assert!(
            d.abs() <= 1.5,
            "{name}: angle at a length {d} from the Python"
        );
    }
    assert!(
        out.end.abs() <= 5,
        "{name}: end of track {} deg from the Python",
        out.end
    );
    out
}

/// End to end against the phantom's truth: the protocol's criteria and Amendment 1.
fn check_truth(name: &str, case: &Case, t: &Trace, s: &Summary) {
    let truth = &case.doc["truth"];
    let ct = case.doc["spacing"]
        .as_array()
        .unwrap()
        .iter()
        .map(num)
        .fold(0.0, f64::max)
        > 0.12;
    let (axis_deg_lim, axis_mm_lim, ab_lim, l_lim, deg_lim, r_lim) = if ct {
        (3.5, 0.25, 0.20, 0.40, 5.0, 0.20)
    } else {
        (2.5, 0.15, 0.10, 0.20, 3.0, 0.10)
    };
    let axis: V3 = vec3(&truth["axis_direction"]);
    let fr = &s.frame;
    let axis_deg = dot(fr.z, axis).abs().min(1.0).acos().to_degrees();
    let d = sub(fr.origin, vec3(&truth["axis_point"]));
    let axis_mm = norm(sub(d, scale(axis, dot(d, axis))));
    assert!(
        axis_deg <= axis_deg_lim,
        "{name}: axis {axis_deg} deg from the truth"
    );
    assert!(
        axis_mm <= axis_mm_lim,
        "{name}: axis {axis_mm} mm from the truth"
    );
    assert!(dot(fr.z, axis) > 0.0, "{name}: z points away from the apex");
    assert_eq!(
        fr.ccw,
        case.doc["side"].as_str() == Some("R"),
        "{name}: side"
    );
    let m = &s.measures;
    let err = |got: Option<f64>, key: &str| {
        got.unwrap_or_else(|| panic!("{name}: no {key}")) - num(&truth[key])
    };
    assert!(
        err(m.a, "A").abs() <= ab_lim && err(m.b, "B").abs() <= ab_lim,
        "{name}: A or B"
    );
    assert!(
        err(m.length_to(360), "L360").abs() <= l_lim,
        "{name}: length to 360"
    );
    let ((lo, hi), (c_lo, c_hi)) = expected_track(case, name);
    assert!(
        (lo..=hi).contains(&m.end_deg),
        "{name}: track ends at {} outside {lo}..{hi}",
        m.end_deg
    );
    let carried = s.track.carried_deg_to_720;
    assert!(
        (c_lo..=c_hi).contains(&carried),
        "{name}: {carried} carried degrees to 720"
    );
    let cv = &t.curve;
    let upto = m.end_deg.min(720) as usize;
    let worst = (0..=upto)
        .filter(|&i| !cv.carried[i])
        .map(|i| (cv.r[i] - true_wall(f64::from(cv.theta[i]))).abs())
        .fold(0.0, f64::max);
    assert!(
        worst <= r_lim,
        "{name}: wall radius {worst} mm from the truth at a measured degree"
    );
    if m.end_deg >= 720 {
        assert!(
            err(m.length_to(720), "L720").abs() <= l_lim,
            "{name}: length to 720"
        );
    }
    for mm in [20.0, 24.0, 28.0] {
        let key = format!("deg_at_{mm}mm").replace(".0mm", "mm");
        if m.end_deg >= 720 || m.deg_at(mm).is_some() {
            assert!(err(m.deg_at(mm), &key).abs() <= deg_lim, "{name}: {key}");
        }
    }
}

fn run(dir: &str, name: &str) {
    let case = load(dir, name);
    let p = Params::default();
    assert_eq!(
        params_json(&p),
        case.doc["params"],
        "{name}: parameters differ from the Python's"
    );
    check_stages(name, &case, &p);
    let started = std::time::Instant::now();
    let t = trace(&case.mask, &case.affine, case.rw, case.seed, &p).unwrap();
    let s = summarize(&t, &p);
    let seconds = started.elapsed().as_secs_f64();
    let q = check_parity(name, &case, &s);
    if case.doc["kind"] == "phantom" {
        check_truth(name, &case, &t, &s);
    }
    eprintln!(
        "{name}: axis {:.1e} deg {:.1e} mm | A {:.1e} B {:.1e} | L360 {:.1e} L720 {:?} | deg {:?} | end {:+} | {} / {} | {seconds:.2} s",
        q.axis_deg,
        q.axis_mm,
        q.a,
        q.b,
        q.l360,
        q.l720.map(|v| format!("{v:.1e}")),
        q.deg_at.map(|v| v.map(|d| format!("{d:.1e}"))),
        q.end,
        s.track.stop_forward.as_str(),
        s.track.stop_backward.as_str(),
    );
}

#[test]
fn fixtures_come_from_the_frozen_module() {
    let info: Value =
        serde_json::from_slice(&std::fs::read(format!("{DIR}/fixtures.json")).unwrap()).unwrap();
    assert_eq!(
        info["module_sha256"],
        "e9920c901b02202d646a20d03ebc57d897112641c7adaf617e7fc5423c247820"
    );
    assert_eq!(info["params_version"], Params::default().version.as_str());
    assert_eq!(info["phantom_cases"].as_array().unwrap().len(), 6);
}

#[test]
fn refuses_a_round_window_beyond_twice_the_plausible_radius() {
    // The cap is twice r_rw_hi_mm. With a top of 2 mm, this phantom's round window, 5.2 mm from its axis, lies beyond
    // it; the fit itself only flags the radius as implausible, as the Python does, and would go on.
    let case = load(DIR, "phantom_fine_r_cochlea");
    let p = Params {
        r_rw_hi_mm: 2.0,
        ..Params::default()
    };
    let Err(error) = trace(&case.mask, &case.affine, case.rw, case.seed, &p) else {
        panic!("a round window 5.2 mm from the axis was measured under a 4 mm cap");
    };
    assert!(
        error
            .to_string()
            .contains("mm from the axis, more than 4 mm"),
        "{error}"
    );
}

#[test]
fn phantom_fine_r_cochlea() {
    run(DIR, "phantom_fine_r_cochlea");
}

#[test]
fn phantom_fine_l_vestibule_torus() {
    run(DIR, "phantom_fine_l_vestibule_torus");
}

#[test]
fn phantom_ct_r_vestibule_torus() {
    run(DIR, "phantom_ct_r_vestibule_torus");
}

#[test]
fn phantom_fine_r_solid_cap_400() {
    run(DIR, "phantom_fine_r_solid_cap_400");
}

#[test]
fn phantom_fine_l_solid_cap_notch() {
    run(DIR, "phantom_fine_l_solid_cap_notch");
}

#[test]
fn phantom_fine_r_neck_540_600() {
    run(DIR, "phantom_fine_r_neck_540_600");
}

/// The same checks on fixtures written outside this repository, such as the other phantom cases or the open label
/// crops `make_parity_fixtures.py` writes for local checks only:
/// `COCHLEA_FIXTURES=/path/to/dir cargo test --release cochlea::tests::fixtures_elsewhere -- --ignored --nocapture`.
#[test]
#[ignore = "needs COCHLEA_FIXTURES"]
fn fixtures_elsewhere() {
    let dir =
        std::env::var("COCHLEA_FIXTURES").expect("COCHLEA_FIXTURES names a directory of fixtures");
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| {
            e.ok()?
                .file_name()
                .into_string()
                .ok()?
                .strip_suffix(".mask.zlib")
                .map(str::to_owned)
        })
        .collect();
    names.sort();
    assert!(!names.is_empty(), "no fixtures in {dir}");
    for name in names {
        run(&dir, &name);
    }
}

fn rotation(axis: V3, angle: f64) -> [[f64; 3]; 3] {
    let u = scale(axis, 1.0 / norm(axis));
    let (s, c) = angle.sin_cos();
    let k = [[0.0, -u[2], u[1]], [u[2], 0.0, -u[0]], [-u[1], u[0], 0.0]];
    std::array::from_fn(|r| {
        std::array::from_fn(|col| {
            let kk: f64 = (0..3).map(|m| k[r][m] * k[m][col]).sum();
            f64::from(u8::from(r == col)) + s * k[r][col] + (1.0 - c) * kk
        })
    })
}

fn apply(m: &[[f64; 3]; 3], p: V3) -> V3 {
    std::array::from_fn(|r| dot(m[r], p))
}

/// Two runs of one geometry agree; `moved` maps the first run's world to the second's.
fn same_wall(
    what: &str,
    a: &Summary,
    b: &Summary,
    moved: impl Fn(V3) -> V3,
    turned: impl Fn(V3) -> V3,
) {
    let close = |x: f64, y: f64, tol: f64, part: &str| {
        assert!((x - y).abs() <= tol, "{what}: {part} {x} vs {y}");
    };
    assert_eq!(a.frame.ccw, b.frame.ccw, "{what}: coil direction");
    assert!(
        norm(sub(turned(a.frame.z), b.frame.z)) < 1e-6,
        "{what}: axis direction"
    );
    assert!(
        norm(sub(moved(a.frame.origin), b.frame.origin)) < 1e-6,
        "{what}: origin"
    );
    close(a.frame.r_rw, b.frame.r_rw, 1e-6, "r_rw");
    let (ma, mb) = (&a.measures, &b.measures);
    assert_eq!(ma.end_deg, mb.end_deg, "{what}: end of track");
    assert_eq!(
        a.track.carried_runs, b.track.carried_runs,
        "{what}: carried runs"
    );
    close(ma.a.unwrap(), mb.a.unwrap(), 1e-6, "A");
    close(ma.b.unwrap(), mb.b.unwrap(), 1e-6, "B");
    close(ma.l_end, mb.l_end, 1e-5, "length to the end");
    for mm in [20.0, 24.0, 28.0] {
        close(
            ma.deg_at(mm).unwrap(),
            mb.deg_at(mm).unwrap(),
            1e-4,
            "angle at a length",
        );
    }
}

/// Nothing depends on where the volume sits in the world or on the order its axes are stored in. Every fixture has
/// a diagonal affine; the app's volumes are stored z, y, x with oblique directions.
#[test]
fn moved_and_reordered_volumes_give_the_same_wall() {
    let case = load(DIR, "phantom_fine_r_cochlea");
    let p = Params::default();
    let base = construct(&case.mask, &case.affine, case.rw, case.seed, &p).unwrap();

    // The world turned about an oblique axis and shifted.
    let rot = rotation([0.3, -0.5, 0.8], 0.7);
    let shift = [12.0, -40.0, 7.5];
    let a = case.affine;
    let cols: [V3; 4] = std::array::from_fn(|c| apply(&rot, [a[0][c], a[1][c], a[2][c]]));
    let aff: Affine = std::array::from_fn(|r| {
        std::array::from_fn(|c| match (r, c) {
            (3, _) => a[3][c],
            (_, 3) => cols[3][r] + shift[r],
            _ => cols[c][r],
        })
    });
    let mv = |q: V3| linalg::add(apply(&rot, q), shift);
    let moved = construct(&case.mask, &aff, mv(case.rw), mv(case.seed), &p).unwrap();
    same_wall("moved", &base, &moved, mv, |v| apply(&rot, v));

    // The same voxels stored (k, j, i), the new first axis reversed.
    let [n0, n1, n2] = case.mask.shape;
    let mut data = vec![false; n0 * n1 * n2];
    for i in 0..n0 {
        for j in 0..n1 {
            for k in 0..n2 {
                data[((n2 - 1 - k) * n1 + j) * n0 + i] = case.mask.data[(i * n1 + j) * n2 + k];
            }
        }
    }
    let a = case.affine;
    let mut aff = [[0.0; 4]; 4];
    aff[3][3] = 1.0;
    for r in 0..3 {
        aff[r] = [
            -a[r][2],
            a[r][1],
            a[r][0],
            a[r][3] + a[r][2] * (n2 - 1) as f64,
        ];
    }
    let mask = Mask::new([n2, n1, n0], data).unwrap();
    let reordered = construct(&mask, &aff, case.rw, case.seed, &p).unwrap();
    same_wall("reordered", &base, &reordered, |v| v, |v| v);
}

/// Above `max_points` the Python draws a random subset and this port evenly spaced points; no fixture reaches it.
/// With the limit lowered the construction still meets the phantom criteria.
#[test]
fn subsampled_fit_still_meets_the_phantom_criteria() {
    let case = load(DIR, "phantom_fine_r_cochlea");
    let p = Params {
        max_points: 4000,
        ..Params::default()
    };
    let t = trace(&case.mask, &case.affine, case.rw, case.seed, &p).unwrap();
    let s = summarize(&t, &p);
    assert!(t.fit.gates.iter().all(|g| g.n == 4000));
    check_truth("phantom_fine_r_cochlea", &case, &t, &s);
    let full = summarize(
        &trace(
            &case.mask,
            &case.affine,
            case.rw,
            case.seed,
            &Params::default(),
        )
        .unwrap(),
        &p,
    );
    let (deg, mm) = axis_difference(&full.frame, &s.frame);
    let (ma, mb) = (&full.measures, &s.measures);
    eprintln!(
        "4000 points against all: axis {deg:.3} deg {mm:.4} mm, A {:+.4} B {:+.4} L360 {:+.4} L720 {:+.4} mm",
        mb.a.unwrap() - ma.a.unwrap(),
        mb.b.unwrap() - ma.b.unwrap(),
        mb.length_to(360).unwrap() - ma.length_to(360).unwrap(),
        mb.length_to(720).unwrap() - ma.length_to(720).unwrap(),
    );
}

/// Parameter values the Python refuses are refused here too, and a limit of no practical size costs nothing: the
/// lap-check table holds only the degrees reached, as the Python's dict does.
#[test]
fn unusual_parameters_fail_like_the_python() {
    let case = load(DIR, "phantom_fine_r_cochlea");
    let base = construct(
        &case.mask,
        &case.affine,
        case.rw,
        case.seed,
        &Params::default(),
    )
    .unwrap();
    let run = |p: Params| construct(&case.mask, &case.affine, case.rw, case.seed, &p);
    let unlimited = run(Params {
        max_deg: i32::MAX,
        ..Params::default()
    })
    .unwrap();
    assert_eq!(unlimited.measures, base.measures);
    // savgol_filter raises for a window of 1; r[join] raises past the last measured degree; arange for a step of 0.
    assert!(
        run(Params {
            smooth_window_deg: 0,
            ..Params::default()
        })
        .is_err()
    );
    assert!(
        run(Params {
            min_join_deg: 2000,
            ..Params::default()
        })
        .is_err()
    );
    assert!(
        run(Params {
            cyl_dr_mm: 0.0,
            ..Params::default()
        })
        .is_err()
    );
    // The forward track stops at once on its limit, and the backward one still runs.
    let short = run(Params {
        max_deg: 10,
        ..Params::default()
    })
    .unwrap();
    assert_eq!(short.track.stop_forward, Stop::Limit);
    assert_eq!(short.track.tracked_to_deg, 90);
}
