//! Closed triangle contact for the smoothing guard.

type Point = [f64; 3];
type Triangle = [Point; 3];

#[inline]
fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn normal(tri: Triangle) -> Point {
    cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]))
}

// Treat dot products within floating-point roundoff of the plane as contact.
#[inline]
fn plane_distance(d: Point, n: Point) -> f64 {
    let x = d[0] * n[0];
    let y = d[1] * n[1];
    let z = d[2] * n[2];
    let s = x + y + z;
    if s.abs() <= 8.0 * f64::EPSILON * (x.abs() + y.abs() + z.abs()) {
        0.0
    } else {
        s
    }
}

#[inline]
fn plane_distances(tri: Triangle, origin: Point, normal: Point) -> [f64; 3] {
    tri.map(|p| plane_distance(sub(p, origin), normal))
}

#[inline]
fn same_side(d: [f64; 3]) -> bool {
    (d[0] > 0.0 && d[1] > 0.0 && d[2] > 0.0) || (d[0] < 0.0 && d[1] < 0.0 && d[2] < 0.0)
}

fn dominant_axis(v: Point) -> usize {
    let [x, y, z] = v.map(f64::abs);
    if x >= y && x >= z {
        0
    } else if y >= z {
        1
    } else {
        2
    }
}

fn cut_interval(tri: Triangle, d: [f64; 3], axis: usize) -> [f64; 2] {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for (i, j) in [(0, 1), (1, 2), (2, 0)] {
        let t = if d[i] == 0.0 {
            tri[i][axis]
        } else if d[j] != 0.0 && d[i].is_sign_positive() != d[j].is_sign_positive() {
            tri[i][axis] + (d[i] / (d[i] - d[j])) * (tri[j][axis] - tri[i][axis])
        } else {
            continue;
        };
        lo = lo.min(t);
        hi = hi.max(t);
    }
    [lo, hi]
}

// A separating edge of either coplanar triangle leaves the other wholly on
// the opposite side. Project away the dominant normal component first.
fn has_separating_edge(a: Triangle, b: Triangle, x: usize, y: usize) -> bool {
    for (i, j, k) in [(0, 1, 2), (1, 2, 0), (2, 0, 1)] {
        let edge = sub(a[j], a[i]);
        let orient = |p: Point| {
            let u = edge[x] * (p[y] - a[i][y]);
            let v = edge[y] * (p[x] - a[i][x]);
            let s = u - v;
            if s.abs() <= 8.0 * f64::EPSILON * (u.abs() + v.abs()) {
                0.0
            } else {
                s
            }
        };
        let interior = orient(a[k]);
        if b.iter().all(|&p| orient(p) * interior < 0.0) {
            return true;
        }
    }
    false
}

/// Möller's plane/interval test (JGT 1997, doi:10.1080/10867651.1997.10487472).
/// Inputs are nondegenerate faces with disjoint vertex IDs and overlapping bounds.
pub(super) fn intersects(a: [[f32; 3]; 3], b: [[f32; 3]; 3]) -> bool {
    let a = a.map(|v| v.map(f64::from));
    let b = b.map(|v| v.map(f64::from));
    let na = normal(a);
    let db = plane_distances(b, a[0], na);
    if same_side(db) {
        return false;
    }
    let nb = normal(b);
    let da = plane_distances(a, b[0], nb);
    if same_side(da) {
        return false;
    }
    if db == [0.0; 3] || da == [0.0; 3] {
        let drop_axis = dominant_axis(na);
        let x = (drop_axis + 1) % 3;
        let y = (drop_axis + 2) % 3;
        return !has_separating_edge(a, b, x, y) && !has_separating_edge(b, a, x, y);
    }
    let axis = dominant_axis(cross(na, nb));
    let [a_lo, a_hi] = cut_interval(a, da, axis);
    let [b_lo, b_hi] = cut_interval(b, db, axis);
    let scale = a_lo.abs().max(a_hi.abs()).max(b_lo.abs()).max(b_hi.abs());
    let tolerance = 8.0 * f64::EPSILON * scale;
    a_lo <= b_hi + tolerance && b_lo <= a_hi + tolerance
}

// Rays from the shared vertex into a coplanar triangle span a wedge of less
// than 180 degrees. The wedges overlap if either contains a ray of the other.
fn wedges_overlap(a: [Point; 2], b: [Point; 2], na: Point, nb: Point) -> bool {
    let axis = dominant_axis(na);
    let x = (axis + 1) % 3;
    let y = (axis + 2) % 3;
    let orient = |u: Point, v: Point| {
        let lhs = u[x] * v[y];
        let rhs = u[y] * v[x];
        let d = lhs - rhs;
        if d.abs() <= 8.0 * f64::EPSILON * (lhs.abs() + rhs.abs()) {
            0.0
        } else {
            d
        }
    };
    let inside = |ray, edges: [Point; 2], normal: Point| {
        let sign = normal[axis].signum();
        orient(edges[0], ray) * sign >= 0.0 && orient(ray, edges[1]) * sign >= 0.0
    };
    b.iter().any(|&ray| inside(ray, a, na)) || a.iter().any(|&ray| inside(ray, b, nb))
}

/// Tests for contact outside the vertex or edge allowed by the mesh topology.
/// Bit i marks a shared vertex at slot i of the specified face.
pub(super) fn intersects_beyond_shared(
    a: [[f32; 3]; 3],
    b: [[f32; 3]; 3],
    shared_a: u8,
    shared_b: u8,
) -> bool {
    if shared_a == 0 {
        return intersects(a, b);
    }
    if shared_a == 7 {
        return true;
    }
    let a = a.map(|p| p.map(f64::from));
    let b = b.map(|p| p.map(f64::from));
    if shared_a.is_power_of_two() {
        let i = shared_a.trailing_zeros() as usize;
        let j = shared_b.trailing_zeros() as usize;
        let u = [sub(a[(i + 1) % 3], a[i]), sub(a[(i + 2) % 3], a[i])];
        let v = [sub(b[(j + 1) % 3], b[j]), sub(b[(j + 2) % 3], b[j])];
        let na = cross(u[0], u[1]);
        let db = v.map(|p| plane_distance(p, na));
        if db[0] * db[1] > 0.0 {
            return false;
        }
        let nb = cross(v[0], v[1]);
        let da = u.map(|p| plane_distance(p, nb));
        if da[0] * da[1] > 0.0 {
            return false;
        }
        if db == [0.0; 2] || da == [0.0; 2] {
            return wedges_overlap(u, v, na, nb);
        }
        // Each cut is a segment starting at the shared vertex. Relative to
        // na × nb, its direction in A has the sign of da[0] - da[1].
        // B's cut uses nb × na, so the signs must differ for an overlap.
        return (da[0] > da[1]) != (db[0] > db[1]);
    }
    let i = (7 ^ shared_a).trailing_zeros() as usize;
    let j = (7 ^ shared_b).trailing_zeros() as usize;
    let origin = a[(i + 1) % 3];
    let edge = sub(a[(i + 2) % 3], origin);
    let na = cross(edge, sub(a[i], origin));
    let free_b = sub(b[j], origin);
    if plane_distance(free_b, na) != 0.0 {
        return false;
    }
    // Both free vertices must lie on the same side of the common edge.
    let axis = dominant_axis(na);
    na[axis] * cross(edge, free_b)[axis] > 0.0
}

#[cfg(test)]
mod tests {
    use super::{intersects, intersects_beyond_shared};

    const BASE: [[f32; 3]; 3] = [[0., 0., 0.], [4., 0., 0.], [0., 4., 0.]];

    fn check(other: [[f32; 3]; 3], expected: bool) {
        assert_eq!(intersects(BASE, other), expected);
        assert_eq!(intersects(other, BASE), expected);
        assert_eq!(intersects(BASE, [other[2], other[1], other[0]]), expected);
    }

    #[test]
    fn handles_plane_crossings_and_boundary_contact() {
        check([[1., 1., -1.], [1., 1., 1.], [2., 1., 0.]], true);
        check([[3., 3., -1.], [3., 3., 1.], [4., 3., 0.]], false);
        check([[1., 1., 0.], [3., 1., 1.], [1., 3., 1.]], true);
        check([[1., 1., 1.], [3., 1., 1.], [1., 3., 1.]], false);
    }

    #[test]
    fn permits_a_shared_vertex_but_rejects_overlap_beyond_it() {
        let cases = [
            ([[1., 2., 1.], [2., 1., -1.]], true),
            ([[-1., -2., 1.], [-2., -1., -1.]], false),
            ([[1., 2., 1.], [2., 1., 1.]], false),
            ([[1., 2., 0.], [2., 1., 0.]], true),
            ([[-1., 2., 0.], [-2., 1., 0.]], false),
            ([[2., 0., 0.], [2., -1., 0.]], true),
        ];
        for ([u, v], expected) in cases {
            let other = [v, BASE[0], u];
            assert_eq!(intersects_beyond_shared(BASE, other, 1, 2), expected);
            assert_eq!(intersects_beyond_shared(other, BASE, 2, 1), expected);
        }
    }

    #[test]
    fn permits_folded_neighbors_but_rejects_coplanar_edge_overlap() {
        for (point, expected) in [
            ([1., -2., 0.], false),
            ([1., 2., 0.], true),
            ([1., 2., 0.001], false),
        ] {
            let other = [BASE[1], point, BASE[0]];
            assert_eq!(intersects_beyond_shared(BASE, other, 3, 5), expected);
            assert_eq!(intersects_beyond_shared(other, BASE, 5, 3), expected);
        }
    }

    #[test]
    fn detects_coplanar_overlap_and_separation() {
        check([[1., 1., 0.], [2., 1., 0.], [1., 2., 0.]], true);
        check([[1., -1., 0.], [3., -1., 0.], [2., 4., 0.]], true);
        check([[2., 0., 0.], [3., -1., 0.], [1., -1., 0.]], true);
        check([[3., 3., 0.], [4., 3., 0.], [3., 4., 0.]], false);
    }
}
