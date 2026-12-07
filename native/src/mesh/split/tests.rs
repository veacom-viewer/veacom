use super::split_mesh_by_plane;
use crate::mesh::{TriMesh, VolumeGrid, VolumeSamples, extract::extract_dual_shell};
use std::collections::{BTreeSet, HashMap};

/// Extrude the occupied 1 mm squares to z=10, welding the vertices of adjacent faces.
fn prism(rows: &[&str]) -> TriMesh {
    let cells: BTreeSet<_> = rows
        .iter()
        .enumerate()
        .flat_map(|(y, row)| {
            row.bytes()
                .enumerate()
                .filter(|&(_, cell)| cell == b'#')
                .map(move |(x, _)| (x as i32, y as i32))
        })
        .collect();
    let mut mesh = TriMesh::default();
    let mut vertex_ids = HashMap::new();
    let mut quad = |corners: [[i32; 3]; 4]| {
        let [a, b, c, d] = corners.map(|p| {
            *vertex_ids.entry(p).or_insert_with(|| {
                mesh.positions.push(p.map(|v| v as f32));
                (mesh.positions.len() - 1) as u32
            })
        });
        mesh.indices.extend([[a, b, c], [a, c, d]]);
    };
    for &(x, y) in &cells {
        let bottom = [[x, y, 0], [x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]];
        let top = bottom.map(|[x, y, _]| [x, y, 10]);
        quad([bottom[0], bottom[3], bottom[2], bottom[1]]);
        quad(top);
        let neighbors = [(x, y - 1), (x + 1, y), (x, y + 1), (x - 1, y)];
        for (i, neighbor) in neighbors.iter().enumerate() {
            if !cells.contains(neighbor) {
                let j = (i + 1) % 4;
                quad([bottom[i], bottom[j], top[j], top[i]]);
            }
        }
    }
    mesh
}

fn turn_xy(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

fn check_prism_cut(rows: &[&str], origin: [f64; 3], normal: [f64; 3], expected_loops: usize) {
    let mesh = prism(rows);
    assert!(mesh.audit_topology().watertight);
    let split = split_mesh_by_plane(&mesh, origin, normal).unwrap();
    assert_eq!(split.cut_loop_count, expected_loops);
    let footprint_area = rows
        .iter()
        .map(|row| row.matches('#').count())
        .sum::<usize>() as f64;

    for (fragment, is_positive) in [(&split.positive, true), (&split.negative, false)] {
        assert!(fragment.audit_topology().watertight);
        let mut caps = Vec::new();
        let mut projected_area = 0.0;
        for tri in &fragment.indices {
            let [a, b, c] = tri.map(|i| fragment.positions[i as usize].map(f64::from));
            let on_plane = |p: [f64; 3]| {
                (0..3)
                    .map(|i| (p[i] - origin[i]) * normal[i])
                    .sum::<f64>()
                    .abs()
                    < 1e-5
            };
            if [a, b, c].into_iter().all(on_plane) {
                let [a, b, c] = if is_positive { [a, c, b] } else { [a, b, c] };
                let twice_area = turn_xy(a, b, c);
                assert!(
                    twice_area > 0.0,
                    "cap face has reversed or zero area: {tri:?}"
                );
                projected_area += twice_area * 0.5;
                caps.push([a, b, c]);
            }
        }
        assert!((projected_area - footprint_area).abs() < 1e-5);
        // One off-centre probe per square avoids points on grid vertices or diagonals.
        for (y, row) in rows.iter().enumerate() {
            for (x, cell) in row.bytes().enumerate() {
                let p = [x as f64 + 0.3123, y as f64 + 0.7365, 0.0];
                let count = caps
                    .iter()
                    .filter(|&&[a, b, c]| {
                        turn_xy(a, b, p) >= 0.0
                            && turn_xy(b, c, p) >= 0.0
                            && turn_xy(c, a, p) >= 0.0
                    })
                    .count();
                assert_eq!(count, usize::from(cell == b'#'), "cap coverage at {p:?}");
            }
        }
    }
}

#[test]
fn oblique_cap_covers_the_prism_once_and_leaves_all_three_holes_open() {
    let rows = [
        "..###.", "..####", "###.#.", "#.####", "######", "###..#", "######",
    ];
    check_prism_cut(&rows, [2.37, 1.9, 5.0], [0.53, 0.19, 0.8], 4);
}

#[test]
fn axial_cap_preserves_a_canal_aligned_with_collinear_boundary_vertices() {
    check_prism_cut(
        &["..#", "###", "#.#", "###"],
        [0.0, 0.0, 4.1],
        [0.0, 0.0, 1.0],
        2,
    );
}

#[test]
fn axial_cut_through_extracted_cortex_closes_all_three_contours() {
    let rows = [
        "####.#.", "##.####", ".######", ".######", "..###.#", "###..##", "####...",
    ];
    let mut voxels = vec![0i16; 20 * 20 * 20];
    for z in 2..17 {
        for y in 2..16 {
            for x in 2..16 {
                if rows[(y - 2) / 2].as_bytes()[(x - 2) / 2] == b'#' {
                    voxels[(z * 20 + y) * 20 + x] = 1000;
                }
            }
        }
    }
    let identity = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let grid = VolumeGrid::new([20; 3], identity, VolumeSamples::I16(&voxels)).unwrap();
    let mesh = extract_dual_shell(&grid, 500.0, None, true).unwrap().cortex;
    assert!(mesh.audit_topology().watertight);
    for z in [7.33, 8.5] {
        let split = split_mesh_by_plane(&mesh, [5.0, 5.0, z], [0.0, 0.0, 1.0]).unwrap();
        assert_eq!(split.cut_loop_count, 3);
        assert!(split.positive.audit_topology().watertight);
        assert!(split.negative.audit_topology().watertight);
    }
}

#[test]
fn tangent_component_does_not_add_vertices_to_the_other_fragment() {
    let mut mesh = prism(&["#"]);
    let offset = mesh.positions.len() as u32;
    let short = mesh.clone();
    mesh.positions.extend(
        short
            .positions
            .into_iter()
            .map(|[x, y, z]| [x + 100.0, y, z * 0.5]),
    );
    mesh.indices
        .extend(short.indices.into_iter().map(|tri| tri.map(|i| i + offset)));
    let split = split_mesh_by_plane(&mesh, [0.0, 0.0, 5.0], [0.0, 0.0, 1.0]).unwrap();
    assert_eq!(split.positive.bounds(), ([0.0, 0.0, 5.0], [1.0, 1.0, 10.0]));
    let used: BTreeSet<_> = split.positive.indices.iter().flatten().copied().collect();
    assert_eq!(used.len(), split.positive.positions.len());
}
