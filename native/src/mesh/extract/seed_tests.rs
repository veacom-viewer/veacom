use super::{CropBox, extract_dual_shell, extract_dual_shell_with_seed};
use crate::mesh::{VolumeGrid, VolumeSamples};

const AFFINE: [[f64; 4]; 4] = [
    [0., -1.25, 0., 160.],
    [1.5, 0., 0., 100.],
    [0., 0., 1.75, -180.],
    [0., 0., 0., 1.],
];

#[test]
fn each_seed_extracts_only_its_shaft_with_the_original_hu_surfaces() {
    let dims = [44, 23, 33];
    let volume = |include: [bool; 2]| {
        let mut voxels = Vec::with_capacity(dims.iter().product());
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let mut hu = 40 + ((x + y + z) % 35) as i16;
                    let first_x = 9 + z / 2;
                    if (3..=29).contains(&z) {
                        for (i, center) in [first_x, first_x + 12].into_iter().enumerate() {
                            let radius_sq = x.abs_diff(center).pow(2) + y.abs_diff(10).pow(2);
                            if include[i] && (4..=16).contains(&radius_sq) {
                                hu = 760 + ((x * 3 + z * 7) % 160) as i16;
                            }
                        }
                        if x == first_x && y == 15 {
                            hu = 3500; // Padding next to the first shaft's outer surface.
                        }
                    }
                    voxels.push(hu);
                }
            }
        }
        voxels
    };
    fn grid(dims: [usize; 3], voxels: &[i16]) -> VolumeGrid<'_> {
        VolumeGrid::new(dims, AFFINE, VolumeSamples::I16(voxels))
            .unwrap()
            .with_uniform_padding(Some([3500., 3500.]))
    }

    let together = volume([true, true]);
    let mut bounds = Vec::new();
    for (i, seed_x) in [20, 32].into_iter().enumerate() {
        let alone = volume([i == 0, i == 1]);
        let expected = extract_dual_shell(&grid(dims, &alone), 325., None, true).unwrap();
        let selected = extract_dual_shell_with_seed(
            &grid(dims, &together),
            325.,
            None,
            true,
            Some([seed_x, 10, 16]),
        )
        .unwrap();
        bounds.push(selected.periosteum.bounds());
        for (actual, reference) in [
            (selected.periosteum, expected.periosteum),
            (selected.endosteum, expected.endosteum),
            (selected.cortex, expected.cortex),
        ] {
            assert!(!reference.indices.is_empty());
            assert_eq!(actual.positions, reference.positions);
            assert_eq!(actual.indices, reference.indices);
        }
    }
    for a in 0..3 {
        assert!(bounds[0].0[a] < bounds[1].1[a] && bounds[1].0[a] < bounds[0].1[a]);
    }
}

#[test]
fn component_connectivity_stops_at_crop_faces_and_diagonal_contacts() {
    let dims = [12, 10, 12];
    let mut voxels = vec![0i16; dims.iter().product()];
    for z in 2..=9 {
        for y in 2..=6 {
            for x in 2..=8 {
                let first = x <= 4 && y <= 4;
                let second = x >= 5 && y >= 5;
                if first || second || z == 9 {
                    voxels[(z * dims[1] + y) * dims[0] + x] = 700;
                }
            }
        }
    }
    let affine = [
        [1., 0., 0., 0.],
        [0., 1., 0., 0.],
        [0., 0., 1., 0.],
        [0., 0., 0., 1.],
    ];
    let grid = VolumeGrid::new(dims, affine, VolumeSamples::I16(&voxels)).unwrap();
    let seed = Some([3, 3, 4]);
    let crop = Some(CropBox {
        min: [1, 1, 1],
        max: [10, 8, 7],
    });
    let clipped = extract_dual_shell_with_seed(&grid, 325., crop, false, seed).unwrap();
    assert!(clipped.periosteum.bounds().1[0] < 5.);
    let connected = extract_dual_shell_with_seed(&grid, 325., None, false, seed).unwrap();
    assert!(connected.periosteum.bounds().1[0] > 8.);
}

#[test]
fn seed_must_be_valid_foreground_inside_the_crop() {
    let dims = [6; 3];
    let mut values = vec![900.; dims.iter().product()];
    values[(2 * 6 + 2) * 6 + 1] = 99.;
    values[(2 * 6 + 2) * 6 + 2] = 3000.;
    values[(2 * 6 + 2) * 6 + 3] = f32::NAN;
    values[(2 * 6 + 2) * 6 + 4] = 325.;
    let grid = VolumeGrid::new(dims, AFFINE, VolumeSamples::F32(&values))
        .unwrap()
        .with_uniform_padding(Some([3000., 3100.]));
    let crop = Some(CropBox {
        min: [1; 3],
        max: [4; 3],
    });
    for invalid in [
        [0, 2, 2],
        [usize::MAX, 2, 2],
        [1, 2, 2],
        [2, 2, 2],
        [3, 2, 2],
    ] {
        assert!(extract_dual_shell_with_seed(&grid, 325., crop, false, Some(invalid)).is_err());
    }
    assert!(extract_dual_shell_with_seed(&grid, 325., crop, false, Some([4, 2, 2])).is_ok());
}
