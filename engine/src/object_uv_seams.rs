//! Step 08-C seam planning. This module never mutates geometry or the V1 UV atlas.
use crate::{
    ObjectMesh,
    object_geometry::validate_geometry,
    object_uv::{ObjectUvResult, TextureEvidence, object_geometry_fingerprint},
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectSeamMode {
    Original,
    Balanced,
    HighQuality,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectEdgeKind {
    Boundary,
    Shared,
    Sharp,
    NonManifold,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectUvEdge {
    pub vertices: [u32; 2],
    pub faces: [u32; 2],
    pub face_count: u8,
    pub kind: ObjectEdgeKind,
    pub seam: bool,
    pub length: f32,
    pub dihedral_degrees: Option<f32>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectUvSeamPlan {
    pub mode: ObjectSeamMode,
    pub geometry_fingerprint: u64,
    pub edges: Vec<ObjectUvEdge>,
    pub face_chart_ids: Vec<u32>,
    pub chart_count: u32,
    pub connected_components: u32,
    pub boundary_edges: u64,
    pub shared_edges: u64,
    pub sharp_edges: u64,
    pub non_manifold_edges: u64,
    pub seam_edges: u64,
    pub seam_length: f64,
    pub limitations: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectUvIntegrity {
    pub face_count: usize,
    pub island_count: usize,
    pub duplicate_tiles: u64,
    pub degenerate_uv_faces: u64,
    pub out_of_bounds_uv_corners: u64,
    pub inconsistent_winding_faces: u64,
}
/// Integrity gate for the current one-face-per-tile atlas contract.
pub fn validate_object_uv_result(
    mesh: &ObjectMesh,
    result: &ObjectUvResult,
) -> Result<ObjectUvIntegrity, String> {
    if !result.matches_geometry(mesh) {
        return Err("UV result geometry fingerprint mismatch".into());
    }
    let count = mesh.faces.len();
    if result.face_corner_uvs.len() != count || result.islands.len() != count {
        return Err("UV face or island count mismatch".into());
    }
    let [width, height] = result.report.atlas_size;
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("UV atlas dimensions overflow")?;
    if result.atlas_rgba.len() != expected || result.report.atlas_bytes != expected as u64 {
        return Err("UV atlas buffer length mismatch".into());
    }
    let mut tiles = std::collections::BTreeSet::new();
    let mut first_sign = 0f32;
    let mut integrity = ObjectUvIntegrity {
        face_count: count,
        island_count: count,
        duplicate_tiles: 0,
        degenerate_uv_faces: 0,
        out_of_bounds_uv_corners: 0,
        inconsistent_winding_faces: 0,
    };
    for (index, (uv, island)) in result
        .face_corner_uvs
        .iter()
        .zip(&result.islands)
        .enumerate()
    {
        if island.face_id != index as u32 || island.geometry_evidence != mesh.evidence[index] {
            return Err("UV island face mapping or geometry provenance mismatch".into());
        }
        if (island.texture_evidence == TextureEvidence::Projected)
            != island.source_view_id.is_some()
        {
            return Err("UV texture evidence and source view disagree".into());
        }
        if !tiles.insert(island.tile_xy) {
            integrity.duplicate_tiles += 1;
        }
        for corner in uv {
            if !corner
                .iter()
                .all(|v| v.is_finite() && (0.0..=1.0).contains(v))
            {
                integrity.out_of_bounds_uv_corners += 1;
            }
        }
        let ab = [uv[1][0] - uv[0][0], uv[1][1] - uv[0][1]];
        let ac = [uv[2][0] - uv[0][0], uv[2][1] - uv[0][1]];
        let signed_area = ab[0] * ac[1] - ab[1] * ac[0];
        if !signed_area.is_finite() || signed_area.abs() < 1e-12 {
            integrity.degenerate_uv_faces += 1;
        } else if first_sign == 0.0 {
            first_sign = signed_area.signum();
        } else if signed_area.signum() != first_sign {
            integrity.inconsistent_winding_faces += 1;
        }
    }
    if integrity.duplicate_tiles > 0
        || integrity.degenerate_uv_faces > 0
        || integrity.out_of_bounds_uv_corners > 0
        || integrity.inconsistent_winding_faces > 0
    {
        return Err(format!("Invalid UV atlas integrity: {integrity:?}"));
    }
    Ok(integrity)
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn normal(mesh: &ObjectMesh, face: [u32; 3]) -> [f32; 3] {
    let a = mesh.vertices[face[0] as usize];
    let b = mesh.vertices[face[1] as usize];
    let c = mesh.vertices[face[2] as usize];
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ];
    let length = dot(n, n).sqrt();
    [n[0] / length, n[1] / length, n[2] / length]
}
fn find(parent: &mut [usize], index: usize) -> usize {
    let mut current = index;
    while parent[current] != current {
        current = parent[current];
    }
    let root = current;
    let mut current = index;
    while parent[current] != root {
        let next = parent[current];
        parent[current] = root;
        current = next;
    }
    root
}
fn join(parent: &mut [usize], a: usize, b: usize) {
    let a = find(parent, a);
    let b = find(parent, b);
    if a != b {
        parent[b] = a;
    }
}
/// Builds a deterministic seam *plan*. The baseline per-face UV atlas remains unchanged.
/// `face_visibility` can force seams between faces with different texture evidence.
pub fn plan_object_uv_seams(
    mesh: &ObjectMesh,
    mode: ObjectSeamMode,
    face_visibility: Option<&[bool]>,
) -> Result<ObjectUvSeamPlan, String> {
    mesh.validate()?;
    let quality = validate_geometry(mesh);
    if !quality.valid {
        return Err("Invalid geometry for seam planning".into());
    }
    if face_visibility.is_some_and(|flags| flags.len() != mesh.faces.len()) {
        return Err("Face visibility count does not match mesh faces".into());
    }
    let normals: Vec<_> = mesh.faces.iter().map(|face| normal(mesh, *face)).collect();
    let mut edge_uses = Vec::with_capacity(
        mesh.faces
            .len()
            .checked_mul(3)
            .ok_or("Mesh edge-use count overflow")?,
    );
    for (face_id, face) in mesh.faces.iter().enumerate() {
        for edge in 0..3 {
            let mut vertices = [face[edge], face[(edge + 1) % 3]];
            vertices.sort_unstable();
            edge_uses.push((vertices, face_id as u32));
        }
    }
    edge_uses.sort_unstable_by_key(|item| item.0);
    let mut geometry_components: Vec<_> = (0..mesh.faces.len()).collect();
    let mut charts: Vec<_> = (0..mesh.faces.len()).collect();
    let mut edges = Vec::with_capacity(edge_uses.len() / 2 + 1);
    let mut boundary = 0u64;
    let mut shared = 0u64;
    let mut sharp = 0u64;
    let mut non_manifold = 0u64;
    let mut seams = 0u64;
    let mut seam_length = 0f64;
    let max_angle: f32 = match mode {
        ObjectSeamMode::Original => 0.0,
        ObjectSeamMode::Balanced => 2.0,
        ObjectSeamMode::HighQuality => 8.0,
    };
    let mut start = 0usize;
    while start < edge_uses.len() {
        let vertices = edge_uses[start].0;
        let mut end = start + 1;
        while end < edge_uses.len() && edge_uses[end].0 == vertices {
            end += 1;
        }
        let count = end - start;
        let faces = [
            edge_uses[start].1,
            if count > 1 {
                edge_uses[start + 1].1
            } else {
                u32::MAX
            },
        ];
        let a = mesh.vertices[vertices[0] as usize];
        let b = mesh.vertices[vertices[1] as usize];
        let length = ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt();
        let (kind, angle) = match count {
            1 => {
                boundary += 1;
                (ObjectEdgeKind::Boundary, None)
            }
            2 => {
                shared += 1;
                join(
                    &mut geometry_components,
                    faces[0] as usize,
                    faces[1] as usize,
                );
                let angle = dot(normals[faces[0] as usize], normals[faces[1] as usize])
                    .clamp(-1.0, 1.0)
                    .acos()
                    .to_degrees();
                if angle > 30.0 {
                    sharp += 1;
                    (ObjectEdgeKind::Sharp, Some(angle))
                } else {
                    (ObjectEdgeKind::Shared, Some(angle))
                }
            }
            _ => {
                non_manifold += 1;
                (ObjectEdgeKind::NonManifold, None)
            }
        };
        let visibility_boundary = face_visibility.is_some_and(|flags| {
            count == 2 && flags[faces[0] as usize] != flags[faces[1] as usize]
        });
        let seam = count != 2
            || mode == ObjectSeamMode::Original
            || angle.is_some_and(|value| value > max_angle)
            || visibility_boundary;
        if seam {
            seams += 1;
            seam_length += length as f64;
        } else {
            join(&mut charts, faces[0] as usize, faces[1] as usize);
        }
        edges.push(ObjectUvEdge {
            vertices,
            faces,
            face_count: count.min(255) as u8,
            kind,
            seam,
            length,
            dihedral_degrees: angle,
        });
        start = end;
    }
    drop(edge_uses);
    let mut chart_roots = BTreeMap::new();
    let mut component_roots = BTreeMap::new();
    let face_chart_ids = (0..mesh.faces.len())
        .map(|face| {
            let root = find(&mut charts, face);
            let next = chart_roots.len() as u32;
            *chart_roots.entry(root).or_insert(next)
        })
        .collect();
    for face in 0..mesh.faces.len() {
        let root = find(&mut geometry_components, face);
        component_roots.entry(root).or_insert(());
    }
    Ok(ObjectUvSeamPlan{mode,
        geometry_fingerprint:object_geometry_fingerprint(mesh),edges,
        face_chart_ids,chart_count:chart_roots.len() as u32,
        connected_components:component_roots.len() as u32,
        boundary_edges:boundary,shared_edges:shared,sharp_edges:sharp,
        non_manifold_edges:non_manifold,seam_edges:seams,seam_length,
        limitations:vec!["Seam plan only; optimized chart UV coordinates and texture repacking are not generated.".into(),
            "Local dihedral thresholds do not establish global chart parameterization or distortion bounds.".into()]})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::GeometryEvidence;
    fn cube() -> ObjectMesh {
        let vertices = vec![
            [0., 0., 0.],
            [1., 0., 0.],
            [1., 1., 0.],
            [0., 1., 0.],
            [0., 0., 1.],
            [1., 0., 1.],
            [1., 1., 1.],
            [0., 1., 1.],
        ];
        let faces = vec![
            [0, 2, 1],
            [0, 3, 2],
            [4, 5, 6],
            [4, 6, 7],
            [0, 1, 5],
            [0, 5, 4],
            [1, 2, 6],
            [1, 6, 5],
            [2, 3, 7],
            [2, 7, 6],
            [3, 0, 4],
            [3, 4, 7],
        ];
        let evidence = vec![GeometryEvidence::Inferred; faces.len()];
        let mut mesh = ObjectMesh {
            vertices,
            faces,
            normals: vec![],
            evidence,
        };
        mesh.recompute_normals();
        mesh
    }
    #[test]
    fn cube_reduces_only_coplanar_triangle_seams() {
        let mesh = cube();
        let baseline = plan_object_uv_seams(&mesh, ObjectSeamMode::Original, None).unwrap();
        let balanced = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        assert_eq!(baseline.chart_count, 12);
        assert_eq!(balanced.chart_count, 6);
        assert_eq!(balanced.connected_components, 1);
        assert_eq!(balanced.non_manifold_edges, 0);
        assert_eq!(balanced.sharp_edges, 12);
        assert!(balanced.seam_edges < baseline.seam_edges);
    }
    #[test]
    fn visibility_and_invalid_geometry_gate_seam_plans() {
        let mesh = cube();
        let mut flags = vec![false; 12];
        flags[0] = true;
        let plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, Some(&flags)).unwrap();
        assert_eq!(plan.chart_count, 7);
        assert!(plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, Some(&flags[..3])).is_err());
        let mut invalid = mesh.clone();
        invalid.faces.push(invalid.faces[0]);
        invalid.evidence.push(GeometryEvidence::Inferred);
        assert!(plan_object_uv_seams(&invalid, ObjectSeamMode::Balanced, None).is_err());
    }
    #[test]
    fn uv_integrity_rejects_corrupted_mapping_and_overlap() {
        let mesh = cube();
        let mut uv = crate::object_uv::generate_object_uv(
            &mesh,
            &[],
            crate::object_uv::ObjectUvConfig::default(),
        )
        .unwrap();
        validate_object_uv_result(&mesh, &uv).unwrap();
        uv.face_corner_uvs[0][0][0] = f32::NAN;
        assert!(validate_object_uv_result(&mesh, &uv).is_err());
        uv = crate::object_uv::generate_object_uv(
            &mesh,
            &[],
            crate::object_uv::ObjectUvConfig::default(),
        )
        .unwrap();
        uv.islands[1].tile_xy = uv.islands[0].tile_xy;
        assert!(validate_object_uv_result(&mesh, &uv).is_err());
    }
}
