//! Sanitized binary STL encoder: writes a fixed, de-identified 80-byte header with zero patient identifiers,
//! study dates, UIDs, or file paths, followed by little-endian IEEE 754 triangle records.

use crate::mesh::{MeshError, TriMesh};

/// Fixed 80-byte STL header: strictly de-identified (0 patient identifiers, Bench 6 privacy invariant).
pub const SANITIZED_STL_HEADER: &[u8; 80] =
    b"VEAcom watertight surgical surface (de-identified)                              ";

/// Encodes `mesh` into a little-endian binary STL byte buffer with a strictly de-identified 80-byte header.
pub fn encode_sanitized_stl(mesh: &TriMesh) -> Result<Vec<u8>, MeshError> {
    let tri_count = mesh.indices.len();
    let total_bytes = 84usize
        .checked_add(
            tri_count
                .checked_mul(50)
                .ok_or_else(|| MeshError::Invalid("STL triangle count overflow".into()))?,
        )
        .ok_or_else(|| MeshError::Invalid("STL byte size overflow".into()))?;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(SANITIZED_STL_HEADER);
    out.extend_from_slice(&(tri_count as u32).to_le_bytes());

    let verts = &mesh.positions;
    for &[ia, ib, ic] in &mesh.indices {
        let a = verts[ia as usize];
        let b = verts[ib as usize];
        let c = verts[ic as usize];
        let ux = (b[0] - a[0]) as f64;
        let uy = (b[1] - a[1]) as f64;
        let uz = (b[2] - a[2]) as f64;
        let vx = (c[0] - a[0]) as f64;
        let vy = (c[1] - a[1]) as f64;
        let vz = (c[2] - a[2]) as f64;
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        let (fnx, fny, fnz) = if len > 1e-18 {
            ((nx / len) as f32, (ny / len) as f32, (nz / len) as f32)
        } else {
            (0.0f32, 0.0f32, 0.0f32)
        };
        out.extend_from_slice(&fnx.to_le_bytes());
        out.extend_from_slice(&fny.to_le_bytes());
        out.extend_from_slice(&fnz.to_le_bytes());
        for p in [a, b, c] {
            out.extend_from_slice(&p[0].to_le_bytes());
            out.extend_from_slice(&p[1].to_le_bytes());
            out.extend_from_slice(&p[2].to_le_bytes());
        }
        out.extend_from_slice(&0u16.to_le_bytes());
    }
    Ok(out)
}
