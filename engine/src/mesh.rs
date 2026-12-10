use crate::{GeometryEvidence, ObjectField, ObjectObservation};
use std::collections::HashMap;

pub trait ScalarField {
    fn shape(&self) -> [usize; 3];
    fn index(&self, x: usize, y: usize, z: usize) -> usize;
    fn position(&self, x: usize, y: usize, z: usize) -> [f32; 3];
    fn value(&self, index: usize) -> f32;
    /// Adjust the interpolated zero crossing when the field has finer source observations.
    fn refine_edge(&self, _a: [f32; 3], _b: [f32; 3], _a_inside: bool, fraction: f32) -> f32 {
        fraction
    }
    fn valid_storage(&self) -> bool {
        true
    }
    fn min_normal_squared(&self) -> f32 {
        1e-14
    }
}
impl ScalarField for ObjectField {
    fn shape(&self) -> [usize; 3] {
        self.shape
    }
    fn index(&self, x: usize, y: usize, z: usize) -> usize {
        ObjectField::index(self, x, y, z)
    }
    fn position(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        ObjectField::position(self, x, y, z)
    }
    fn value(&self, index: usize) -> f32 {
        self.values[index]
    }
    fn valid_storage(&self) -> bool {
        self.values.len() == self.shape.iter().product::<usize>()
    }
}

#[derive(Clone, Debug)]
pub struct ObjectMesh {
    pub vertices: Vec<[f32; 3]>,
    pub faces: Vec<[u32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub evidence: Vec<GeometryEvidence>,
}

#[derive(Clone, Copy, Debug)]
pub struct MeshLimits {
    pub max_vertices: usize,
    pub max_faces: usize,
}
pub trait MeshObserver {
    fn progress(&mut self, percent: u8) -> bool;
}

impl ObjectMesh {
    pub fn recompute_normals(&mut self) {
        self.normals = vec![[0.0; 3]; self.vertices.len()];
        for face in &self.faces {
            let a = self.vertices[face[0] as usize];
            let b = self.vertices[face[1] as usize];
            let c = self.vertices[face[2] as usize];
            let normal = cross(sub(b, a), sub(c, a));
            for index in face {
                for axis in 0..3 {
                    self.normals[*index as usize][axis] += normal[axis];
                }
            }
        }
        for normal in &mut self.normals {
            let length = dot(*normal, *normal).sqrt();
            if length > 0.0 {
                for value in normal {
                    *value /= length;
                }
            }
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.faces.is_empty()
            || self.normals.len() != self.vertices.len()
            || self.evidence.len() != self.faces.len()
        {
            return Err("Object mesh has incomplete geometry or provenance".into());
        }
        if !self
            .vertices
            .iter()
            .chain(self.normals.iter())
            .all(|point| point.iter().all(|v| v.is_finite()))
        {
            return Err("Object mesh contains non-finite positions or normals".into());
        }
        if self.faces.iter().any(|face| {
            face.iter()
                .any(|index| *index as usize >= self.vertices.len())
        }) {
            return Err("Object mesh contains invalid triangle indices".into());
        }
        Ok(())
    }
}

fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn edge_vertex(
    field: &impl ScalarField,
    a: usize,
    b: usize,
    positions: &[[f32; 3]; 8],
    corners: &[usize; 8],
    mesh: &mut ObjectMesh,
    cache: &mut HashMap<(usize, usize), u32>,
    max_vertices: usize,
) -> Result<u32, String> {
    let key = if corners[a] < corners[b] {
        (corners[a], corners[b])
    } else {
        (corners[b], corners[a])
    };
    if let Some(index) = cache.get(&key) {
        return Ok(*index);
    }
    if mesh.vertices.len() >= max_vertices {
        return Err("Object mesh exceeds vertex limit".into());
    }
    let va = field.value(corners[a]);
    let vb = field.value(corners[b]);
    let denominator = va - vb;
    let fraction = if denominator.abs() < 1e-7 {
        0.5
    } else {
        (va / denominator).clamp(0.0, 1.0)
    };
    let fraction = field.refine_edge(positions[a], positions[b], va >= 0.0, fraction);
    let position = std::array::from_fn(|axis| {
        positions[a][axis] + fraction * (positions[b][axis] - positions[a][axis])
    });
    let index =
        u32::try_from(mesh.vertices.len()).map_err(|_| "Object mesh has too many vertices")?;
    mesh.vertices.push(position);
    cache.insert(key, index);
    Ok(index)
}

fn triangle(mesh: &mut ObjectMesh, mut face: [u32; 3], outward: [f32; 3], min_normal_squared: f32) {
    let a = mesh.vertices[face[0] as usize];
    let b = mesh.vertices[face[1] as usize];
    let c = mesh.vertices[face[2] as usize];
    let normal = cross(sub(b, a), sub(c, a));
    if dot(normal, normal) < min_normal_squared {
        return;
    }
    if dot(normal, outward) < 0.0 {
        face.swap(1, 2);
    }
    mesh.faces.push(face);
}

pub fn extract_object_surface(
    field: &ObjectField,
    observations: &[ObjectObservation],
) -> Result<ObjectMesh, String> {
    extract_object_surface_with_options(
        field,
        observations,
        MeshLimits {
            max_vertices: u32::MAX as usize,
            max_faces: 250_000,
        },
        None,
    )
}

pub fn extract_object_surface_with_options(
    field: &impl ScalarField,
    observations: &[ObjectObservation],
    limits: MeshLimits,
    mut observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectMesh, String> {
    let shape = field.shape();
    if shape.iter().any(|size| *size < 3) || !field.valid_storage() {
        return Err("Object field dimensions do not match its samples".into());
    }
    if limits.max_vertices < 3 || limits.max_faces < 1 {
        return Err("Invalid object mesh limits".into());
    }
    if observer.as_deref_mut().is_some_and(|o| !o.progress(0)) {
        return Err("Object mesh extraction cancelled".into());
    }
    let mut mesh = ObjectMesh {
        vertices: Vec::new(),
        faces: Vec::new(),
        normals: Vec::new(),
        evidence: Vec::new(),
    };
    let mut cache = HashMap::new();
    let min_normal_squared = field.min_normal_squared();
    const TETRA: [[usize; 4]; 6] = [
        [0, 5, 1, 6],
        [0, 1, 2, 6],
        [0, 2, 3, 6],
        [0, 3, 7, 6],
        [0, 7, 4, 6],
        [0, 4, 5, 6],
    ];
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
                let corners = nodes.map(|(cx, cy, cz)| field.index(cx, cy, cz));
                let first = field.value(corners[0]) >= 0.0;
                if corners[1..]
                    .iter()
                    .all(|&i| (field.value(i) >= 0.0) == first)
                {
                    continue;
                }
                let positions = nodes.map(|(cx, cy, cz)| field.position(cx, cy, cz));
                for tetra in TETRA {
                    let mut inside = [0usize; 4];
                    let mut outside = [0usize; 4];
                    let mut inside_count = 0;
                    let mut outside_count = 0;
                    for corner in tetra {
                        if field.value(corners[corner]) >= 0.0 {
                            inside[inside_count] = corner;
                            inside_count += 1;
                        } else {
                            outside[outside_count] = corner;
                            outside_count += 1;
                        }
                    }
                    if inside_count == 0 || outside_count == 0 {
                        continue;
                    }
                    let mut outward = [0.0; 3];
                    for axis in 0..3 {
                        outward[axis] = outside[..outside_count]
                            .iter()
                            .map(|i| positions[*i][axis])
                            .sum::<f32>()
                            / outside_count as f32
                            - inside[..inside_count]
                                .iter()
                                .map(|i| positions[*i][axis])
                                .sum::<f32>()
                                / inside_count as f32;
                    }
                    if inside_count == 1 {
                        let a = inside[0];
                        let face = [
                            edge_vertex(
                                field,
                                a,
                                outside[0],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                            edge_vertex(
                                field,
                                a,
                                outside[1],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                            edge_vertex(
                                field,
                                a,
                                outside[2],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                        ];
                        triangle(&mut mesh, face, outward, min_normal_squared);
                    } else if outside_count == 1 {
                        let a = outside[0];
                        let face = [
                            edge_vertex(
                                field,
                                a,
                                inside[0],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                            edge_vertex(
                                field,
                                a,
                                inside[1],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                            edge_vertex(
                                field,
                                a,
                                inside[2],
                                &positions,
                                &corners,
                                &mut mesh,
                                &mut cache,
                                limits.max_vertices,
                            )?,
                        ];
                        triangle(&mut mesh, face, outward, min_normal_squared);
                    } else {
                        let a = edge_vertex(
                            field,
                            inside[0],
                            outside[0],
                            &positions,
                            &corners,
                            &mut mesh,
                            &mut cache,
                            limits.max_vertices,
                        )?;
                        let b = edge_vertex(
                            field,
                            inside[0],
                            outside[1],
                            &positions,
                            &corners,
                            &mut mesh,
                            &mut cache,
                            limits.max_vertices,
                        )?;
                        let c = edge_vertex(
                            field,
                            inside[1],
                            outside[1],
                            &positions,
                            &corners,
                            &mut mesh,
                            &mut cache,
                            limits.max_vertices,
                        )?;
                        let d = edge_vertex(
                            field,
                            inside[1],
                            outside[0],
                            &positions,
                            &corners,
                            &mut mesh,
                            &mut cache,
                            limits.max_vertices,
                        )?;
                        triangle(&mut mesh, [a, b, c], outward, min_normal_squared);
                        triangle(&mut mesh, [a, c, d], outward, min_normal_squared);
                    }
                    if mesh.faces.len() > limits.max_faces {
                        return Err("Object surface exceeds triangle limit".into());
                    }
                }
            }
        }
        // Only intersections touching the next slab can be reused.
        let plane = shape[0] * shape[1];
        cache.retain(|&(a, b), _| a / plane >= z + 1 || b / plane >= z + 1);
        if observer
            .as_deref_mut()
            .is_some_and(|o| !o.progress(((z + 1) * 90 / (shape[2] - 1)) as u8))
        {
            return Err("Object mesh extraction cancelled".into());
        }
    }
    mesh.recompute_normals();
    mesh.evidence = mesh
        .faces
        .iter()
        .map(|face| {
            let centroid = std::array::from_fn(|axis| {
                face.iter()
                    .map(|index| mesh.vertices[*index as usize][axis])
                    .sum::<f32>()
                    / 3.0
            });
            if observations.iter().any(|sample| {
                let delta = sub(centroid, sample.position);
                dot(delta, delta) <= sample.tolerance * sample.tolerance
            }) {
                GeometryEvidence::Observed
            } else {
                GeometryEvidence::Inferred
            }
        })
        .collect();
    mesh.validate()?;
    if observer.as_deref_mut().is_some_and(|o| !o.progress(100)) {
        return Err("Object mesh extraction cancelled".into());
    }
    Ok(mesh)
}
