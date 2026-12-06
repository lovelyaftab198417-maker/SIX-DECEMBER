//! Experimental face-consistent cube isosurface. Not a production MC33 replacement.
//! Face saddle choices are shared by neighboring cubes; interior ambiguities still
//! require broader validation before this path can replace Marching Tetrahedra.
use crate::mesh::{MeshLimits, MeshObserver, ScalarField};
use crate::{GeometryEvidence, ObjectMesh};
use std::collections::HashMap;

const EDGES: [[usize; 2]; 12] = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 4],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
];
const FACES: [([usize; 4], [usize; 4]); 6] = [
    ([0, 1, 2, 3], [0, 1, 2, 3]),
    ([4, 5, 6, 7], [4, 5, 6, 7]),
    ([0, 1, 5, 4], [0, 9, 4, 8]),
    ([1, 2, 6, 5], [1, 10, 5, 9]),
    ([2, 3, 7, 6], [2, 11, 6, 10]),
    ([3, 0, 4, 7], [3, 8, 7, 11]),
];

fn connect(
    neighbors: &mut [[usize; 2]; 12],
    degree: &mut [usize; 12],
    a: usize,
    b: usize,
) -> Result<(), String> {
    if degree[a] >= 2 || degree[b] >= 2 {
        return Err("Cube edge contour has invalid degree".into());
    }
    neighbors[a][degree[a]] = b;
    neighbors[b][degree[b]] = a;
    degree[a] += 1;
    degree[b] += 1;
    Ok(())
}
fn crossing_vertex(
    field: &impl ScalarField,
    corners: &[usize; 8],
    positions: &[[f32; 3]; 8],
    edge: usize,
    mesh: &mut ObjectMesh,
    cache: &mut HashMap<(usize, usize), u32>,
    limit: usize,
) -> Result<u32, String> {
    let [a, b] = EDGES[edge];
    let va = field.value(corners[a]);
    let vb = field.value(corners[b]);
    // An exact-zero crossing is a grid corner, not a distinct vertex on each
    // incident edge. The (node,node) key is shared across neighboring cells.
    let key = if va == 0.0 {
        (corners[a], corners[a])
    } else if vb == 0.0 {
        (corners[b], corners[b])
    } else if corners[a] < corners[b] {
        (corners[a], corners[b])
    } else {
        (corners[b], corners[a])
    };
    if let Some(&index) = cache.get(&key) {
        return Ok(index);
    }
    if mesh.vertices.len() >= limit {
        return Err("Cube mesh exceeds vertex limit".into());
    }
    let t = if va == 0.0 {
        0.0
    } else if vb == 0.0 {
        1.0
    } else if (va - vb).abs() < 1e-7 {
        0.5
    } else {
        (va / (va - vb)).clamp(0.0, 1.0)
    };
    let position = if va == 0.0 {
        positions[a]
    } else if vb == 0.0 {
        positions[b]
    } else {
        std::array::from_fn(|axis| {
            positions[a][axis] + t * (positions[b][axis] - positions[a][axis])
        })
    };
    let index = u32::try_from(mesh.vertices.len()).map_err(|_| "Cube mesh index overflow")?;
    mesh.vertices.push(position);
    cache.insert(key, index);
    Ok(index)
}
pub fn extract_cube_surface(
    field: &impl ScalarField,
    limits: MeshLimits,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    extract_cube_surface_impl(field, limits, observer, false, false)
}
/// Experimental bilinear face-decider variant; never selected by production.
pub fn extract_cube_surface_bilinear(
    field: &impl ScalarField,
    limits: MeshLimits,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    extract_cube_surface_impl(field, limits, observer, true, false)
}
/// Experimental fan selection that avoids triangles lying wholly on cube faces.
pub fn extract_cube_surface_best_fan(
    field: &impl ScalarField,
    limits: MeshLimits,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    extract_cube_surface_impl(field, limits, observer, false, true)
}
pub fn extract_cube_surface_bilinear_best_fan(
    field: &impl ScalarField,
    limits: MeshLimits,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    extract_cube_surface_impl(field, limits, observer, true, true)
}
/// Guarded experimental entry point. Zero-level configurations that do not
/// produce a verified closed manifold are returned as explicit diagnostics.
pub fn extract_cube_surface_bilinear_best_fan_checked(
    field: impl ScalarField,
    limits: MeshLimits,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    let shape = field.shape();
    if shape.iter().any(|v| *v < 3) || !field.valid_storage() {
        return Err("Invalid cube scalar field".into());
    }
    let mut has_zero = false;
    for z in 0..shape[2] {
        for y in 0..shape[1] {
            for x in 0..shape[0] {
                has_zero |= field.value(field.index(x, y, z)) == 0.0;
            }
        }
    }
    let mut mesh =
        extract_cube_surface_bilinear_best_fan(&field, limits, observer).map_err(|error| {
            if has_zero && !error.starts_with("SingularZeroLevel:") {
                format!("ZeroLevelTopologyUnresolved: {error}")
            } else {
                error
            }
        })?;
    drop(field);
    orient_closed_cube_mesh(&mut mesh).map_err(|error| {
        if has_zero {
            format!("ZeroLevelTopologyUnresolved: {error}")
        } else {
            error
        }
    })?;
    let validation = crate::object_geometry::validate_geometry_scale_aware(&mesh);
    if !validation.valid {
        return Err(if has_zero {
            format!(
                "ZeroLevelTopologyUnresolved: non-manifold or degenerate zero-level mesh; {validation:?}"
            )
        } else {
            format!("Invalid cube mesh: {validation:?}")
        });
    }
    Ok(mesh)
}
fn extract_cube_surface_impl(
    field: &impl ScalarField,
    limits: MeshLimits,
    mut observer: Option<&mut dyn MeshObserver>,
    bilinear_decider: bool,
    best_fan: bool,
) -> Result<ObjectMesh, String> {
    let shape = field.shape();
    if shape.iter().any(|v| *v < 3) || !field.valid_storage() {
        return Err("Invalid cube scalar field".into());
    }
    let mut has_zero = false;
    let mut has_strict_positive = false;
    for z in 0..shape[2] {
        for y in 0..shape[1] {
            for x in 0..shape[0] {
                let value = field.value(field.index(x, y, z));
                if !value.is_finite() {
                    return Err("Invalid cube scalar field: non-finite value".into());
                }
                has_zero |= value == 0.0;
                has_strict_positive |= value > 0.0;
            }
        }
    }
    if has_zero && !has_strict_positive {
        return Err("SingularZeroLevel: no strictly positive scalar samples".into());
    }
    let mut mesh = ObjectMesh {
        vertices: vec![],
        faces: vec![],
        normals: vec![],
        evidence: vec![],
    };
    let mut cache = HashMap::<(usize, usize), u32>::new();
    if observer.as_deref_mut().is_some_and(|o| !o.progress(0)) {
        return Err("Cube extraction cancelled".into());
    }
    for z in 0..shape[2] - 1 {
        for y in 0..shape[1] - 1 {
            for x in 0..shape[0] - 1 {
                let nodes = [
                    (x, y, z),
                    (x + 1, y, z),
                    (x + 1, y + 1, z),
                    (x, y + 1, z),
                    (x, y, z + 1),
                    (x + 1, y, z + 1),
                    (x + 1, y + 1, z + 1),
                    (x, y + 1, z + 1),
                ];
                let corners = nodes.map(|(a, b, c)| field.index(a, b, c));
                let values = corners.map(|i| field.value(i));
                let sign = values.map(|v| v > 0.0);
                if sign.iter().all(|v| *v == sign[0]) {
                    continue;
                }
                let positions = nodes.map(|(a, b, c)| field.position(a, b, c));
                let crossing = EDGES.map(|[a, b]| sign[a] != sign[b]);
                let mut neighbor = [[usize::MAX; 2]; 12];
                let mut degree = [0usize; 12];
                for (face_nodes, face_edges) in FACES {
                    let active: Vec<usize> =
                        face_edges.into_iter().filter(|&e| crossing[e]).collect();
                    if active.len() == 2 {
                        connect(&mut neighbor, &mut degree, active[0], active[1])?;
                    } else if active.len() == 4 {
                        // The legacy branch uses a face mean. The experimental branch uses
                        // the bilinear saddle determinant with a shared-face canonical tie.
                        let center_inside = if bilinear_decider {
                            let [a, b, c, d] = face_nodes.map(|i| values[i]);
                            let determinant = a * c - b * d;
                            let denominator = a + c - b - d;
                            if determinant.abs() > 1e-7 && denominator.abs() > 1e-7 {
                                determinant * denominator > 0.0
                            } else {
                                let canonical =
                                    face_nodes.into_iter().min_by_key(|&i| nodes[i]).unwrap();
                                sign[canonical]
                            }
                        } else {
                            face_nodes.iter().map(|&i| values[i]).sum::<f32>() >= 0.0
                        };
                        for i in 0..4 {
                            if sign[face_nodes[i]] != center_inside {
                                connect(
                                    &mut neighbor,
                                    &mut degree,
                                    face_edges[(i + 3) % 4],
                                    face_edges[i],
                                )?;
                            }
                        }
                    } else if !active.is_empty() {
                        return Err("Invalid face crossing pattern".into());
                    }
                }
                let mut visited = [false; 12];
                let mut outward = [0.0f32; 3];
                let inside_n = sign.iter().filter(|v| **v).count() as f32;
                let outside_n = 8.0 - inside_n;
                for axis in 0..3 {
                    let inside_sum = sign
                        .iter()
                        .enumerate()
                        .filter(|(_, v)| **v)
                        .map(|(i, _)| positions[i][axis])
                        .sum::<f32>();
                    let outside_sum = sign
                        .iter()
                        .enumerate()
                        .filter(|(_, v)| !**v)
                        .map(|(i, _)| positions[i][axis])
                        .sum::<f32>();
                    outward[axis] = outside_sum / outside_n - inside_sum / inside_n;
                }
                for start in 0..12 {
                    if !crossing[start] || visited[start] {
                        continue;
                    }
                    if degree[start] != 2 {
                        return Err("Open cube contour".into());
                    }
                    let mut loop_edges = Vec::with_capacity(12);
                    let mut current = start;
                    let mut previous = usize::MAX;
                    loop {
                        if visited[current] {
                            if current != start {
                                return Err("Cube contour self-joins".into());
                            }
                            break;
                        }
                        visited[current] = true;
                        loop_edges.push(current);
                        let next = if neighbor[current][0] != previous {
                            neighbor[current][0]
                        } else {
                            neighbor[current][1]
                        };
                        previous = current;
                        current = next;
                        if loop_edges.len() > 12 {
                            return Err("Cube contour exceeds edge count".into());
                        }
                    }
                    if loop_edges.len() < 3 {
                        return Err("Degenerate cube contour".into());
                    }
                    let mut indices: Vec<u32> = loop_edges
                        .iter()
                        .map(|&edge| {
                            crossing_vertex(
                                field,
                                &corners,
                                &positions,
                                edge,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )
                        })
                        .collect::<Result<_, _>>()?;
                    if best_fan && indices.len() > 3 {
                        let mut chosen = (usize::MAX, 0usize);
                        for pivot in 0..indices.len() {
                            let mut face_plane_triangles = 0usize;
                            for j in 1..indices.len() - 1 {
                                let points = [
                                    indices[pivot],
                                    indices[(pivot + j) % indices.len()],
                                    indices[(pivot + j + 1) % indices.len()],
                                ]
                                .map(|i| mesh.vertices[i as usize]);
                                for axis in 0..3 {
                                    if [positions[0][axis], positions[6][axis]].iter().any(
                                        |boundary| {
                                            points
                                                .iter()
                                                .all(|point| (point[axis] - boundary).abs() < 1e-6)
                                        },
                                    ) {
                                        face_plane_triangles += 1;
                                        break;
                                    }
                                }
                            }
                            if face_plane_triangles < chosen.0 {
                                chosen = (face_plane_triangles, pivot);
                            }
                        }
                        indices.rotate_left(chosen.1);
                    }
                    for i in 1..indices.len() - 1 {
                        let mut face = [indices[0], indices[i], indices[i + 1]];
                        let a = mesh.vertices[face[0] as usize];
                        let b = mesh.vertices[face[1] as usize];
                        let c = mesh.vertices[face[2] as usize];
                        let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                        let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
                        let normal = [
                            u[1] * v[2] - u[2] * v[1],
                            u[2] * v[0] - u[0] * v[2],
                            u[0] * v[1] - u[1] * v[0],
                        ];
                        // Experimental cube path: retain nonzero tiny triangles so the
                        // closed contour is not opened by a fixed absolute-area cutoff.
                        let len2 = normal.iter().map(|v| v * v).sum::<f32>();
                        if len2 == 0.0 {
                            continue;
                        }
                        if normal.iter().zip(outward).map(|(a, b)| a * b).sum::<f32>() < 0.0 {
                            face.swap(1, 2);
                        }
                        mesh.faces.push(face);
                        if mesh.faces.len() > limits.max_faces {
                            return Err("Cube mesh exceeds triangle limit".into());
                        }
                    }
                }
            }
        }
        let plane = shape[0] * shape[1];
        cache.retain(|&(a, b), _| a / plane >= z + 1 || b / plane >= z + 1);
        if observer
            .as_deref_mut()
            .is_some_and(|o| !o.progress(((z + 1) * 90 / (shape[2] - 1)) as u8))
        {
            return Err("Cube extraction cancelled".into());
        }
    }
    mesh.recompute_normals();
    mesh.evidence = vec![GeometryEvidence::Inferred; mesh.faces.len()];
    mesh.validate()?;
    if observer.as_deref_mut().is_some_and(|o| !o.progress(100)) {
        return Err("Cube extraction cancelled".into());
    }
    Ok(mesh)
}

/// Experimental winding audit/correction on a closed edge-manifold mesh.
/// Rejects duplicate or non-manifold edges; it does not repair connectivity.
pub fn orient_closed_cube_mesh(mesh: &mut ObjectMesh) -> Result<(), String> {
    let mut edges = HashMap::<(u32, u32), Vec<(usize, i8)>>::new();
    for (face_id, [a, b, c]) in mesh.faces.iter().copied().enumerate() {
        for (u, v) in [(a, b), (b, c), (c, a)] {
            let (lo, hi, sign) = if u < v { (u, v, 1) } else { (v, u, -1) };
            edges.entry((lo, hi)).or_default().push((face_id, sign));
        }
    }
    if edges.values().any(|incident| incident.len() != 2) {
        return Err("Cube mesh has boundary or non-manifold edges".into());
    }
    let mut neighbors = vec![Vec::<(usize, bool)>::new(); mesh.faces.len()];
    for incident in edges.values() {
        let (a, sa) = incident[0];
        let (b, sb) = incident[1];
        if a == b {
            return Err("Cube mesh repeats a face edge".into());
        }
        let opposite_flip = sa == sb;
        neighbors[a].push((b, opposite_flip));
        neighbors[b].push((a, opposite_flip));
    }
    let mut flip = vec![None::<bool>; mesh.faces.len()];
    for root in 0..mesh.faces.len() {
        if flip[root].is_some() {
            continue;
        }
        flip[root] = Some(false);
        let mut stack = vec![root];
        let mut component = Vec::new();
        while let Some(face) = stack.pop() {
            component.push(face);
            let current = flip[face].unwrap();
            for &(next, opposite) in &neighbors[face] {
                let expected = current ^ opposite;
                match flip[next] {
                    None => {
                        flip[next] = Some(expected);
                        stack.push(next);
                    }
                    Some(actual) if actual != expected => {
                        return Err("Cube mesh has contradictory winding constraints".into());
                    }
                    _ => {}
                }
            }
        }
        let anchor = mesh.vertices[mesh.faces[component[0]][0] as usize].map(f64::from);
        let mut extent = 0.0f64;
        let mut signed = 0.0f64;
        for &face in &component {
            let [a, b, c] = mesh.faces[face];
            let [pa, pb, pc] = [a, b, c]
                .map(|i| mesh.vertices[i as usize].map(f64::from))
                .map(|p| std::array::from_fn::<_, 3, _>(|axis| p[axis] - anchor[axis]));
            for p in [pa, pb, pc] {
                for axis in 0..3 {
                    extent = extent.max(p[axis].abs());
                }
            }
            let cross = [
                pb[1] * pc[2] - pb[2] * pc[1],
                pb[2] * pc[0] - pb[0] * pc[2],
                pb[0] * pc[1] - pb[1] * pc[0],
            ];
            let contribution = (pa[0] * cross[0] + pa[1] * cross[1] + pa[2] * cross[2]) / 6.0;
            signed += if flip[face].unwrap() {
                -contribution
            } else {
                contribution
            };
        }
        if signed.abs() <= extent.powi(3) * 1e-12 {
            return Err("Cube component has zero signed volume".into());
        }
        if signed < 0.0 {
            for &face in &component {
                flip[face] = Some(!flip[face].unwrap());
            }
        }
    }
    for (face, change) in mesh.faces.iter_mut().zip(flip) {
        if change.unwrap_or(false) {
            face.swap(1, 2);
        }
    }
    mesh.recompute_normals();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_geometry::validate_geometry;
    use crate::{ObjectBounds, ObjectField};
    fn fixture(dim: usize, inside: impl Fn(usize, usize, usize) -> bool) -> ObjectField {
        let mut field = ObjectField {
            values: vec![-1.0; (dim + 2).pow(3)],
            shape: [dim + 2; 3],
            bounds: ObjectBounds {
                min: [-1.0; 3],
                max: [1.0; 3],
            },
            resolution: [dim; 3],
        };
        for z in 0..dim {
            for y in 0..dim {
                for x in 0..dim {
                    if inside(x, y, z) {
                        let index = field.index(x + 1, y + 1, z + 1);
                        field.values[index] = 1.0;
                    }
                }
            }
        }
        field
    }
    fn run(field: &ObjectField) -> crate::object_geometry::GeometryValidation {
        let mesh = extract_cube_surface(
            field,
            MeshLimits {
                max_vertices: 100_000,
                max_faces: 200_000,
            },
            None,
        )
        .unwrap();
        validate_geometry(&mesh)
    }
    #[test]
    fn cube_sphere_cylinder_cone_torus_and_thin_structure() {
        let shapes = [
            fixture(20, |x, y, z| {
                (4..16).contains(&x) && (4..16).contains(&y) && (4..16).contains(&z)
            }),
            fixture(20, |x, y, z| {
                let p = [x as i32 - 10, y as i32 - 10, z as i32 - 10];
                p.iter().map(|v| v * v).sum::<i32>() < 49
            }),
            fixture(20, |x, y, z| {
                let a = x as i32 - 10;
                let b = z as i32 - 10;
                a * a + b * b < 36 && (3..17).contains(&y)
            }),
            fixture(20, |x, y, z| {
                let a = x as i32 - 10;
                let b = z as i32 - 10;
                let r = (17 - y as i32).max(0) / 2;
                a * a + b * b < r * r && (3..17).contains(&y)
            }),
            fixture(20, |x, y, z| {
                let a = x as f32 - 10.0;
                let b = y as f32 - 10.0;
                let c = z as f32 - 10.0;
                let q = (a * a + b * b).sqrt() - 5.0;
                q * q + c * c < 4.0
            }),
            fixture(20, |x, y, z| x == 10 && (3..17).contains(&y) && z == 10),
        ];
        for (i, field) in shapes.iter().enumerate() {
            let quality = run(field);
            assert!(quality.valid, "shape {i}: {quality:?}");
        }
    }
    #[test]
    fn cavities_disconnected_and_asymmetric() {
        let shapes = [
            fixture(20, |x, y, z| {
                (3..17).contains(&x)
                    && (3..17).contains(&y)
                    && (3..17).contains(&z)
                    && !((7..13).contains(&x) && (7..13).contains(&y) && (7..13).contains(&z))
            }),
            fixture(20, |x, y, z| {
                ((2..6).contains(&x) && (2..6).contains(&y) && (2..6).contains(&z))
                    || ((13..18).contains(&x) && (13..18).contains(&y) && (13..18).contains(&z))
            }),
            fixture(20, |x, y, z| {
                (3..17).contains(&y)
                    && ((4..10).contains(&x) && (5..14).contains(&z)
                        || ((9..16).contains(&x) && (8..12).contains(&z) && (y > 9)))
            }),
        ];
        for (i, field) in shapes.iter().enumerate() {
            let quality = run(field);
            assert!(quality.valid, "shape {i}: {quality:?}");
        }
    }
    #[test]
    fn unresolved_binary_cube_corner_patterns_block_production_selection() {
        let mut invalid = Vec::new();
        for pattern in 1u16..255 {
            let field = fixture(2, |x, y, z| {
                let bit = (z * 4 + y * 2 + x) as u16;
                pattern & (1 << bit) != 0
            });
            let quality = extract_cube_surface(
                &field,
                MeshLimits {
                    max_vertices: 100_000,
                    max_faces: 200_000,
                },
                None,
            )
            .map(|mesh| validate_geometry(&mesh).valid)
            .unwrap_or(false);
            if !quality {
                invalid.push(pattern);
            }
        }
        eprintln!(
            "Experimental cube contour invalid patterns: count={}, patterns={invalid:?}",
            invalid.len()
        );
        assert!(
            !invalid.is_empty(),
            "Reassess whether this experiment is ready for full validation"
        );
    }
    #[test]
    fn near_zero_closed_component_keeps_its_small_triangle() {
        let mut field = fixture(2, |x, y, z| x == 0 && y == 0 && z == 0);
        for z in 1..=2 {
            for y in 1..=2 {
                for x in 1..=2 {
                    let i = field.index(x, y, z);
                    field.values[i] = if (x, y, z) == (1, 1, 1) { 1e-4 } else { -1e-4 };
                }
            }
        }
        let mut mesh = extract_cube_surface_bilinear_best_fan(
            &field,
            MeshLimits {
                max_vertices: 100_000,
                max_faces: 200_000,
            },
            None,
        )
        .unwrap();
        orient_closed_cube_mesh(&mut mesh).unwrap();
        let quality = crate::object_geometry::validate_geometry_scale_aware(&mesh);
        assert!(quality.valid, "{quality:?}");
        assert_eq!(quality.connected_components, 1);
        assert_eq!(mesh.faces.len(), 8);
    }
    #[test]
    fn exact_zero_corner_reuses_one_global_vertex_id() {
        let mut field = fixture(2, |_, _, _| false);
        let zero = field.index(1, 1, 1);
        field.values[zero] = 0.0;
        for (x, y, z) in [(2, 1, 1), (1, 2, 1), (1, 1, 2)] {
            let i = field.index(x, y, z);
            field.values[i] = 1.0;
        }
        let nodes = [
            (1, 1, 1),
            (2, 1, 1),
            (2, 2, 1),
            (1, 2, 1),
            (1, 1, 2),
            (2, 1, 2),
            (2, 2, 2),
            (1, 2, 2),
        ];
        let corners = nodes.map(|(x, y, z)| field.index(x, y, z));
        let positions = nodes.map(|(x, y, z)| field.position(x, y, z));
        let mut mesh = ObjectMesh {
            vertices: vec![],
            faces: vec![],
            normals: vec![],
            evidence: vec![],
        };
        let mut cache = HashMap::new();
        let a =
            crossing_vertex(&field, &corners, &positions, 0, &mut mesh, &mut cache, 100).unwrap();
        let b =
            crossing_vertex(&field, &corners, &positions, 3, &mut mesh, &mut cache, 100).unwrap();
        let c =
            crossing_vertex(&field, &corners, &positions, 8, &mut mesh, &mut cache, 100).unwrap();
        assert_eq!([a, b, c], [0, 0, 0]);
        assert_eq!(mesh.vertices.len(), 1);
        assert_eq!(mesh.vertices[0], positions[0]);
    }
}
