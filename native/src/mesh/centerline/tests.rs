use super::extract_canal_centerline;
use crate::mesh::bvh::MeshBvh;
use crate::mesh::extract::extract_dual_shell;
use crate::mesh::{TriMesh, VolumeGrid, VolumeSamples};

fn lumen_surface(
    [nx, ny, nz]: [usize; 3],
    slice_spacing: f64,
    lumen: impl Fn(usize, usize, usize) -> bool,
) -> TriMesh {
    let mut voxels = vec![0i16; nx * ny * nz];
    for z in 2..nz - 2 {
        for y in 2..ny - 2 {
            for x in 2..nx - 2 {
                if !lumen(x, y, z) {
                    voxels[(z * ny + y) * nx + x] = 1100;
                }
            }
        }
    }
    let affine = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, slice_spacing, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let grid = VolumeGrid::new([nx, ny, nz], affine, VolumeSamples::I16(&voxels)).unwrap();
    extract_dual_shell(&grid, 500.0, None, false)
        .unwrap()
        .endosteum
}

#[test]
fn solid_slice_between_a_station_and_its_midpoint_breaks_continuity() {
    let blocked_z = 78;
    let surface = lumen_surface([32, 32, 200], 0.4, |x, y, z| {
        (5..195).contains(&z) && z != blocked_z && (x as f64 - 16.0).hypot(y as f64 - 16.0) < 5.0
    });
    let bvh = MeshBvh::build(&surface);
    let axis = Some([0.0, 0.0, 1.0]);
    let profile = extract_canal_centerline(&surface, &bvh, axis, 2.0, 4.0).unwrap();
    assert_eq!(profile.missing_slice_count, 0);
    assert!(!profile.continuous);
    assert!(profile.min_radius_mm.is_none());
    assert_eq!(profile.segments.len(), 2);
    let wall = blocked_z as f64 * 0.4;
    assert!(profile.segments[0].end_s_mm < wall && profile.segments[1].start_s_mm > wall);
}

#[test]
fn closed_u_shaped_sections_have_an_interior_station_throughout() {
    let surface = lumen_surface([40, 40, 82], 1.0, |x, y, z| {
        (5..77).contains(&z)
            && (9..=30).contains(&x)
            && (9..=30).contains(&y)
            && (!(25..54).contains(&z) || x <= 12 || x >= 27 || y <= 12)
    });
    let bvh = MeshBvh::build(&surface);
    let axis = Some([0.0, 0.0, 1.0]);
    let profile = extract_canal_centerline(&surface, &bvh, axis, 2.0, 4.0).unwrap();
    assert_eq!(profile.missing_slice_count, 0);
    assert!(profile.continuous);
    assert_eq!(profile.segments.len(), 1);
    assert!(profile.min_radius_mm.unwrap() > 1.5);
    for station in &profile.stations {
        let hit = bvh.signed_distance(&surface, station.point).unwrap();
        assert!(hit.signed_distance < 0.0);
    }
}

#[test]
fn changing_lobe_sizes_keep_the_path_inside_the_canal() {
    for drift in [0, 1] {
        let surface = lumen_surface([44, 40, 78], 1.0, |x, y, z| {
            let offset = drift * (z as i32 - 32).clamp(0, 12) / 4;
            let x = x as i32 - offset;
            let y = y as i32;
            let (left_radius, right_radius) = if z < 39 { (5, 3) } else { (3, 5) };
            let left = (x - 12).pow(2) + (y - 13).pow(2) <= left_radius * left_radius;
            let right = (x - 31).pow(2) + (y - 13).pow(2) <= right_radius * right_radius;
            let arms = ((11..=13).contains(&x) || (30..=32).contains(&x)) && (13..=29).contains(&y);
            let base = (11..=32).contains(&x) && (27..=29).contains(&y);
            (5..=72).contains(&z) && (left || right || arms || base)
        });
        let bvh = MeshBvh::build(&surface);
        let axis = Some([0.0, 0.0, 1.0]);
        let profile = extract_canal_centerline(&surface, &bvh, axis, 2.0, 4.0).unwrap();
        assert!(
            profile.continuous,
            "lobe switch broke the path (drift {drift})"
        );
        assert_eq!(profile.missing_slice_count, 0);
        assert_eq!(profile.segments.len(), 1);
        let middle = &profile.stations[profile.stations.len() / 2];
        // Translation narrows the 3D clearance at the step. A 0.05 mm grid search
        // in the reachable lobe finds radii of 2.52 mm and 2.275 mm respectively.
        let min_clearance = if drift == 0 { 2.5 } else { 2.25 };
        assert!(
            middle.inscribed_radius_mm > min_clearance,
            "middle radius {} (drift {drift})",
            middle.inscribed_radius_mm
        );
        for pair in profile.stations.windows(2) {
            assert!(!bvh.intersects_segment(pair[0].point, pair[1].point));
        }
    }
}

#[test]
fn triangular_canal_radius_and_centre_match_the_incircle() {
    let surface = TriMesh {
        positions: vec![
            [0., 0., 0.],
            [18., 0., 0.],
            [0., 10., 0.],
            [0., 0., 100.],
            [18., 0., 100.],
            [0., 10., 100.],
        ],
        indices: vec![
            [0, 2, 1],
            [3, 4, 5],
            [0, 1, 4],
            [0, 4, 3],
            [1, 2, 5],
            [1, 5, 4],
            [2, 0, 3],
            [2, 3, 5],
        ],
    };
    let bvh = MeshBvh::build(&surface);
    let axis = Some([0.0, 0.0, 1.0]);
    let profile = extract_canal_centerline(&surface, &bvh, axis, 2.0, 10.0).unwrap();
    let radius = (18.0 + 10.0 - 18.0f64.hypot(10.0)) / 2.0;
    assert!(profile.continuous);
    for station in &profile.stations {
        let [x, y, _] = station.point;
        assert!(
            (x - radius).hypot(y - radius) <= 0.5,
            "centre {:?}",
            station.point
        );
        assert!(
            (station.inscribed_radius_mm - radius).abs() <= 0.1,
            "radius {}",
            station.inscribed_radius_mm
        );
    }
}
