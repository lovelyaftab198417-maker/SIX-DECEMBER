//! Step 07: indexed triangle extraction from Step 06 occupancy, without category rules.
//! Uses the existing consistent marching-tetrahedra extractor on a padded binary scalar field.
use std::collections::{HashMap, HashSet};
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;
#[cfg(not(target_arch = "wasm32"))]
fn clock_start() -> Instant {
    Instant::now()
}
#[cfg(not(target_arch = "wasm32"))]
fn elapsed_ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}
#[cfg(target_arch = "wasm32")]
fn clock_start() {}
#[cfg(target_arch = "wasm32")]
fn elapsed_ms(_: ()) -> f64 {
    0.0
}
use crate::field::ObjectField;
use crate::mesh::{MeshLimits, MeshObserver, ScalarField, extract_object_surface_with_options};
use crate::object_volume::{ObjectVolume, ObjectVolumeView};
use crate::{GeometryEvidence, ObjectBounds, ObjectMesh, ReprojectionError};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GeometryErrorCode {
    InvalidInput,
    MemoryLimit,
    Cancelled,
    MeshLimit,
    Extraction,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GeometryError {
    pub code: GeometryErrorCode,
    pub message: String,
}
impl GeometryError {
    fn new(code: GeometryErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
impl std::fmt::Display for GeometryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for GeometryError {}
impl From<&str> for GeometryError {
    fn from(message: &str) -> Self {
        Self::new(GeometryErrorCode::InvalidInput, message)
    }
}
impl From<String> for GeometryError {
    fn from(message: String) -> Self {
        let code = if message.contains("cancelled") {
            GeometryErrorCode::Cancelled
        } else if message.contains("limit") {
            GeometryErrorCode::MeshLimit
        } else {
            GeometryErrorCode::Extraction
        };
        Self::new(code, message)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeometryQuality {
    Original,
    Balanced,
    HighQuality,
    Enhanced,
}
impl Default for GeometryQuality {
    fn default() -> Self {
        Self::Original
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GeometryConfig {
    pub max_bytes: usize,
    pub max_vertices: usize,
    pub max_faces: usize,
    #[serde(default)]
    pub quality: GeometryQuality,
}
impl Default for GeometryConfig {
    fn default() -> Self {
        Self {
            max_bytes: 2048 * 1024 * 1024, // 2 GB for machinery/medical precision
            max_vertices: 5_000_000,
            max_faces: 10_000_000,
            quality: GeometryQuality::Original,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GeometryValidation {
    pub valid: bool,
    pub degenerate_triangles: usize,
    pub duplicate_faces: usize,
    pub boundary_edges: usize,
    pub nonmanifold_edges: usize,
    pub nonmanifold_vertices: usize,
    pub connected_components: usize,
    pub consistent_winding: bool,
    pub watertight: bool,
    pub signed_volume: f64,
    pub outward_orientation: bool,
    pub finite_positions_normals: bool,
    pub indices_in_bounds: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GeometryReport {
    pub method: String,
    pub quality: GeometryQuality,
    pub source_method: String,
    pub source_axis_order: String,
    pub dimensions: [u32; 3],
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub vertices: usize,
    pub faces: usize,
    pub mesh_bounds_min: [f32; 3],
    pub mesh_bounds_max: [f32; 3],
    pub normals: bool,
    pub uv: bool,
    pub index_bits: u8,
    pub inferred_faces: usize,
    pub observed_faces: usize,
    pub front_volume_projection_iou: f32,
    pub estimated_peak_bytes: u64,
    pub processing_ms: f64,
    pub validation: GeometryValidation,
    pub limitations: Vec<String>,
}
pub struct ObjectGeometry {
    pub mesh: ObjectMesh,
    pub report: GeometryReport,
}
fn bit(bits: &[u8], i: usize) -> bool {
    bits[i / 8] & (1 << (i % 8)) != 0
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f64 {
    (a[0] as f64) * (b[0] as f64) + (a[1] as f64) * (b[1] as f64) + (a[2] as f64) * (b[2] as f64)
}
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn vertex_link_nonmanifold(faces: &[[u32; 3]], vertices: usize) -> usize {
    let mut incident = vec![Vec::<[u32; 2]>::new(); vertices];
    for [a, b, c] in faces {
        incident[*a as usize].push([*b, *c]);
        incident[*b as usize].push([*a, *c]);
        incident[*c as usize].push([*a, *b]);
    }
    let mut invalid = 0;
    for links in incident {
        if links.len() < 3 {
            invalid += 1;
            continue;
        }
        let mut graph = HashMap::<u32, Vec<u32>>::with_capacity(links.len());
        for [a, b] in links {
            graph.entry(a).or_default().push(b);
            graph.entry(b).or_default().push(a);
        }
        if graph.values().any(|v| v.len() != 2) {
            invalid += 1;
            continue;
        }
        let start = *graph.keys().next().unwrap();
        let mut seen = HashSet::new();
        let mut stack = vec![start];
        while let Some(current) = stack.pop() {
            if seen.insert(current) {
                stack.extend(
                    graph[&current]
                        .iter()
                        .copied()
                        .filter(|v| !seen.contains(v)),
                );
            }
        }
        if seen.len() != graph.len() {
            invalid += 1;
        }
    }
    invalid
}
fn components(faces: &[[u32; 3]], vertices: usize) -> usize {
    let mut parent: Vec<usize> = (0..vertices).collect();
    let mut used = vec![false; vertices];
    fn root(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    for face in faces {
        let a = face[0] as usize;
        used[a] = true;
        for v in &face[1..] {
            let b = *v as usize;
            used[b] = true;
            let ra = root(&mut parent, a);
            let rb = root(&mut parent, b);
            parent[rb] = ra;
        }
    }
    (0..vertices)
        .filter(|i| used[*i] && root(&mut parent, *i) == *i)
        .count()
}
pub fn validate_geometry(mesh: &ObjectMesh) -> GeometryValidation {
    validate_geometry_with_threshold(mesh, 1e-14)
}
/// Experimental candidate audit: classify triangle degeneracy relative to its
/// own edge lengths, rather than a fixed world-space area threshold.
pub fn validate_geometry_scale_aware(mesh: &ObjectMesh) -> GeometryValidation {
    let mut result = validate_geometry_with_threshold(mesh, 0.0);
    if !result.indices_in_bounds {
        return result;
    }
    let mut degenerate = 0usize;
    for [a, b, c] in &mesh.faces {
        let [pa, pb, pc] = [*a, *b, *c].map(|i| mesh.vertices[i as usize].map(f64::from));
        let u = std::array::from_fn::<_, 3, _>(|axis| pb[axis] - pa[axis]);
        let v = std::array::from_fn::<_, 3, _>(|axis| pc[axis] - pa[axis]);
        let w = std::array::from_fn::<_, 3, _>(|axis| pc[axis] - pb[axis]);
        let norm2 = |p: [f64; 3]| p.iter().map(|x| x * x).sum::<f64>();
        let edge2 = norm2(u).max(norm2(v)).max(norm2(w));
        let cross = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ];
        if edge2 == 0.0 || norm2(cross) <= edge2 * edge2 * 1e-12 {
            degenerate += 1;
        }
    }
    result.degenerate_triangles = degenerate;
    result.valid = result.valid && degenerate == 0;
    result
}
pub fn validate_geometry_with_threshold(
    mesh: &ObjectMesh,
    min_normal_squared: f32,
) -> GeometryValidation {
    let indices_in_bounds = mesh
        .faces
        .iter()
        .all(|f| f.iter().all(|i| (*i as usize) < mesh.vertices.len()));
    let finite_positions_normals = mesh.normals.len() == mesh.vertices.len()
        && mesh
            .vertices
            .iter()
            .chain(&mesh.normals)
            .all(|v| v.iter().all(|x| x.is_finite()));
    if !indices_in_bounds || !finite_positions_normals || mesh.faces.is_empty() {
        return GeometryValidation {
            valid: false,
            degenerate_triangles: 0,
            duplicate_faces: 0,
            boundary_edges: 0,
            nonmanifold_edges: 0,
            nonmanifold_vertices: 0,
            connected_components: 0,
            consistent_winding: false,
            watertight: false,
            signed_volume: 0.0,
            outward_orientation: false,
            finite_positions_normals,
            indices_in_bounds,
        };
    }
    let mut edges = HashMap::<(u32, u32), (u32, i32)>::new();
    let mut seen = HashSet::<[u32; 3]>::new();
    let mut degenerate = 0;
    let mut duplicate = 0;
    let mut signed = 0.0f64;
    let volume_origin = mesh.vertices[mesh.faces[0][0] as usize].map(f64::from);
    for face in &mesh.faces {
        let [a, b, c] = *face;
        let pa = mesh.vertices[a as usize];
        let pb = mesh.vertices[b as usize];
        let pc = mesh.vertices[c as usize];
        let normal = cross(sub(pb, pa), sub(pc, pa));
        if a == b || b == c || c == a || dot(normal, normal) < min_normal_squared as f64 {
            degenerate += 1;
        }
        let [va, vb, vc] = [pa, pb, pc]
            .map(|p| p.map(f64::from))
            .map(|p| std::array::from_fn::<_, 3, _>(|axis| p[axis] - volume_origin[axis]));
        signed += (va[0] * (vb[1] * vc[2] - vb[2] * vc[1])
            + va[1] * (vb[2] * vc[0] - vb[0] * vc[2])
            + va[2] * (vb[0] * vc[1] - vb[1] * vc[0]))
            / 6.0;
        let mut sorted = *face;
        sorted.sort_unstable();
        if !seen.insert(sorted) {
            duplicate += 1;
        }
        for (u, v) in [(a, b), (b, c), (c, a)] {
            let (lo, hi, sign) = if u < v { (u, v, 1) } else { (v, u, -1) };
            let item = edges.entry((lo, hi)).or_default();
            item.0 += 1;
            item.1 += sign;
        }
    }
    let boundary = edges.values().filter(|(count, _)| *count == 1).count();
    let nonmanifold = edges.values().filter(|(count, _)| *count > 2).count();
    let winding = edges
        .values()
        .all(|(count, direction)| *count == 2 && *direction == 0);
    let nonmanifold_vertices = vertex_link_nonmanifold(&mesh.faces, mesh.vertices.len());
    let connected_components = components(&mesh.faces, mesh.vertices.len());
    let watertight = boundary == 0 && nonmanifold == 0 && nonmanifold_vertices == 0;
    let outward = signed > 0.0 && winding;
    GeometryValidation {
        valid: degenerate == 0 && duplicate == 0 && watertight && outward,
        degenerate_triangles: degenerate,
        duplicate_faces: duplicate,
        boundary_edges: boundary,
        nonmanifold_edges: nonmanifold,
        nonmanifold_vertices,
        connected_components,
        consistent_winding: winding,
        watertight,
        signed_volume: signed,
        outward_orientation: outward,
        finite_positions_normals,
        indices_in_bounds,
    }
}
fn smooth_field(field: &mut ObjectField, passes: usize) {
    let [nx, ny, nz] = field.shape;
    let mut next = field.values.clone();
    for _ in 0..passes {
        for z in 1..nz - 1 {
            for y in 1..ny - 1 {
                for x in 1..nx - 1 {
                    let i = field.index(x, y, z);
                    let v = field.values[i];
                    let sum = field.values[field.index(x - 1, y, z)]
                        + field.values[field.index(x + 1, y, z)]
                        + field.values[field.index(x, y - 1, z)]
                        + field.values[field.index(x, y + 1, z)]
                        + field.values[field.index(x, y, z - 1)]
                        + field.values[field.index(x, y, z + 1)];
                    let candidate = 0.55 * v + 0.45 * sum / 6.0;
                    next[i] = if v > 0.0 {
                        candidate.max(0.01)
                    } else {
                        candidate.min(-0.01)
                    };
                }
            }
        }
        std::mem::swap(&mut field.values, &mut next);
    }
}
fn taubin(mesh: &mut ObjectMesh, iterations: usize) {
    let neighbors = mesh_neighbors(mesh.vertices.len(), &mesh.faces);
    for _ in 0..iterations {
        for factor in [0.35_f32, -0.37_f32] {
            let old = mesh.vertices.clone();
            for (i, links) in neighbors.iter().enumerate() {
                if links.is_empty() {
                    continue;
                }
                let mut average = [0.0_f32; 3];
                for &j in links {
                    for axis in 0..3 {
                        average[axis] += old[j as usize][axis];
                    }
                }
                for axis in 0..3 {
                    mesh.vertices[i][axis] +=
                        factor * (average[axis] / links.len() as f32 - old[i][axis]);
                }
            }
        }
    }
    mesh.recompute_normals();
}
fn adaptive_feature_preservation(
    mesh: &mut ObjectMesh,
    observer: &mut Option<&mut dyn MeshObserver>,
) -> Result<(), GeometryError> {
    // Preserve sharp features while smoothing regions with low curvature
    let mut curvature = vec![0.0f32; mesh.vertices.len()];
    let mut neighbors = vec![Vec::<u32>::new(); mesh.vertices.len()];
    for [a, b, c] in &mesh.faces {
        for (u, v) in [(*a, *b), (*b, *c), (*c, *a)] {
            neighbors[u as usize].push(v);
            neighbors[v as usize].push(u);
        }
    }
    for links in &mut neighbors {
        links.sort_unstable();
        links.dedup();
    }
    // Compute mean curvature approximation
    for (i, links) in neighbors.iter().enumerate() {
        if links.is_empty() {
            continue;
        }
        let current = mesh.vertices[i];
        let mut sum_diff = [0.0f32; 3];
        for &j in links {
            let neighbor = mesh.vertices[j as usize];
            for axis in 0..3 {
                sum_diff[axis] += neighbor[axis] - current[axis];
            }
        }
        let avg_diff = [
            sum_diff[0] / links.len() as f32,
            sum_diff[1] / links.len() as f32,
            sum_diff[2] / links.len() as f32,
        ];
        curvature[i] = (avg_diff[0].powi(2) + avg_diff[1].powi(2) + avg_diff[2].powi(2)).sqrt();
    }
    // Adaptive smoothing: less smoothing on high-curvature features
    let mean_curvature = curvature.iter().sum::<f32>() / curvature.len() as f32;
    let mut adjusted = mesh.vertices.clone();
    for (i, links) in neighbors.iter().enumerate() {
        if links.is_empty() {
            continue;
        }
        let local_curvature = curvature[i];
        let smooth_factor = if local_curvature > mean_curvature * 1.5 {
            0.05f32 // Preserve sharp features
        } else {
            0.15f32 // Smooth flat regions
        };
        let mut average = [0.0f32; 3];
        for &j in links {
            for axis in 0..3 {
                average[axis] += mesh.vertices[j as usize][axis];
            }
        }
        for axis in 0..3 {
            adjusted[i][axis] = mesh.vertices[i][axis]
                + smooth_factor * (average[axis] / links.len() as f32 - mesh.vertices[i][axis]);
        }
    }
    mesh.vertices = adjusted;
    mesh.recompute_normals();
    smooth_hull_normals(&mut mesh.normals, &neighbors, observer)
}

// Terrace risers on an inferred hull can turn a continuous sloping surface into
// alternating bright and dark rows. Diffuse shading only along connected edges,
// weighting each edge by its original normals to preserve sharp folds.
pub(crate) fn smooth_hull_normals(
    normals: &mut Vec<[f32; 3]>,
    neighbors: &[Vec<u32>],
    observer: &mut Option<&mut dyn MeshObserver>,
) -> Result<(), GeometryError> {
    let mut current = normals.clone();
    let mut next = current.clone();
    for _ in 0..24 {
        if observer.as_deref_mut().is_some_and(|o| !o.progress(100)) {
            return Err(GeometryError::new(GeometryErrorCode::Cancelled, "Geometry processing cancelled"));
        }
        for (i, links) in neighbors.iter().enumerate() {
            let mut sum = [0.0; 3];
            let mut total = 0.0;
            for &j in links {
                let j = j as usize;
                let weight = (dot(normals[i], normals[j]) as f32 + 0.4).clamp(0.0, 1.0);
                for axis in 0..3 {
                    sum[axis] += weight * current[j][axis];
                }
                total += weight;
            }
            let mixed = std::array::from_fn(|axis| {
                0.35 * total * current[i][axis] + 0.65 * sum[axis]
            });
            let length = (dot(mixed, mixed) as f32).sqrt();
            next[i] = if length > 0.0 {
                mixed.map(|n| n / length)
            } else {
                current[i]
            };
        }
        std::mem::swap(&mut current, &mut next);
    }
    *normals = current;
    Ok(())
}
pub(crate) fn mesh_neighbors(count: usize, faces: &[[u32; 3]]) -> Vec<Vec<u32>> {
    let mut neighbors = vec![Vec::new(); count];
    for &[a, b, c] in faces {
        for (u, v) in [(a, b), (b, c), (c, a)] {
            neighbors[u as usize].push(v);
            neighbors[v as usize].push(u);
        }
    }
    for links in &mut neighbors {
        links.sort_unstable();
        links.dedup();
    }
    neighbors
}
fn compact(mesh: &mut ObjectMesh) {
    let mut used = vec![false; mesh.vertices.len()];
    for face in &mesh.faces {
        for i in face {
            used[*i as usize] = true;
        }
    }
    let mut map = vec![0u32; used.len()];
    let mut vertices = Vec::with_capacity(used.iter().filter(|v| **v).count());
    for (i, keep) in used.iter().enumerate() {
        if *keep {
            map[i] = vertices.len() as u32;
            vertices.push(mesh.vertices[i]);
        }
    }
    for face in &mut mesh.faces {
        for index in face {
            *index = map[*index as usize];
        }
    }
    mesh.vertices = vertices;
    mesh.recompute_normals();
}
fn front_projection_iou(mesh: &ObjectMesh, volume: &ObjectVolume) -> f32 {
    let [width, height, depth] = volume.metadata.dimensions.map(|v| v as usize);
    let mut target = vec![false; width * height];
    let mut raster = vec![false; width * height];
    for y in 0..height {
        for x in 0..width {
            target[y * width + x] =
                (0..depth).any(|z| bit(&volume.bits, (y * width + x) * depth + z));
        }
    }
    let min = volume.metadata.bounds_min;
    let max = volume.metadata.bounds_max;
    let projected: Vec<[f32; 2]> = mesh
        .vertices
        .iter()
        .map(|v| {
            [
                (v[0] - min[0]) * width as f32 / (max[0] - min[0]),
                (max[1] - v[1]) * height as f32 / (max[1] - min[1]),
            ]
        })
        .collect();
    for face in &mesh.faces {
        let [a, b, c] = face.map(|i| projected[i as usize]);
        let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if area.abs() < 1e-8 {
            continue;
        }
        let left = (a[0].min(b[0]).min(c[0]).floor() as isize).max(0) as usize;
        let right = (a[0].max(b[0]).max(c[0]).ceil() as isize).min(width as isize - 1);
        let top = (a[1].min(b[1]).min(c[1]).floor() as isize).max(0) as usize;
        let bottom = (a[1].max(b[1]).max(c[1]).ceil() as isize).min(height as isize - 1);
        if right < left as isize || bottom < top as isize {
            continue;
        }
        for y in top..=bottom as usize {
            for x in left..=right as usize {
                let p = [x as f32 + 0.5, y as f32 + 0.5];
                let ab = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
                let bc = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
                let ca = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
                if area > 0.0 && ab >= 0.0 && bc >= 0.0 && ca >= 0.0
                    || area < 0.0 && ab <= 0.0 && bc <= 0.0 && ca <= 0.0
                {
                    raster[y * width + x] = true;
                }
            }
        }
    }
    let mut intersection = 0usize;
    let mut union = 0usize;
    for i in 0..target.len() {
        if target[i] && raster[i] {
            intersection += 1;
        }
        if target[i] || raster[i] {
            union += 1;
        }
    }
    if union == 0 {
        1.0
    } else {
        intersection as f32 / union as f32
    }
}
// Count the exact sign-crossing vertices and an upper bound on emitted triangles
// before allocating the padded Float32 field. Smoothing preserves sample signs.
fn surface_complexity(
    volume: &ObjectVolume,
    shape: [usize; 3],
    max_vertices: usize,
    max_faces: usize,
) -> Result<(usize, usize), GeometryError> {
    let [nx, ny, nz] = volume.metadata.dimensions.map(|v| v as usize);
    let index = |x: usize, y: usize, z: usize| ((z * shape[1] + y) * shape[0] + x) as u32;
    let inside = |x: usize, y: usize, z: usize| {
        x > 0
            && x <= nx
            && y > 0
            && y <= ny
            && z > 0
            && z <= nz
            && bit(&volume.bits, ((ny - y) * nx + x - 1) * nz + z - 1)
    };
    const TETRA: [[usize; 4]; 6] = [
        [0, 5, 1, 6],
        [0, 1, 2, 6],
        [0, 2, 3, 6],
        [0, 3, 7, 6],
        [0, 7, 4, 6],
        [0, 4, 5, 6],
    ];
    let mut edges = HashSet::<u64>::new();
    let mut faces = 0usize;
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
                let signs = nodes.map(|(a, b, c)| inside(a, b, c));
                if signs.iter().all(|v| *v == signs[0]) {
                    continue;
                }
                let ids = nodes.map(|(a, b, c)| index(a, b, c));
                for tetra in TETRA {
                    let mut count = 0usize;
                    for corner in tetra {
                        count += usize::from(signs[corner]);
                    }
                    if count == 0 || count == 4 {
                        continue;
                    }
                    faces += if count == 2 { 2 } else { 1 };
                    if faces > max_faces {
                        return Err(GeometryError::new(
                            GeometryErrorCode::MeshLimit,
                            "Surface exceeds triangle limit before allocation",
                        ));
                    }
                    for a in 0..4 {
                        for b in a + 1..4 {
                            let u = tetra[a];
                            let v = tetra[b];
                            if signs[u] == signs[v] {
                                continue;
                            }
                            let lo = ids[u].min(ids[v]);
                            let hi = ids[u].max(ids[v]);
                            edges.insert(((lo as u64) << 32) | hi as u64);
                        }
                    }
                }
                if edges.len() > max_vertices {
                    return Err(GeometryError::new(
                        GeometryErrorCode::MeshLimit,
                        "Surface exceeds vertex limit before allocation",
                    ));
                }
            }
        }
    }
    Ok((edges.len(), faces))
}
fn estimated_geometry_bytes(
    input: usize,
    samples: usize,
    vertices: usize,
    faces: usize,
    quality: &GeometryQuality,
) -> Option<usize> {
    // Separate peaks: field smoothing; field plus extraction; mesh plus validation.
    // Scale allocator/hash-table reserve with surface complexity; tiny objects need
    // not reserve the same 40 MiB as the measured 754k-triangle sample.
    let reserve = 8usize * 1048576 + faces.saturating_mul(48).min(32 * 1048576);
    let smoothing = input.checked_add(samples.checked_mul(
        if matches!(quality, GeometryQuality::Original) {
            4
        } else if matches!(quality, GeometryQuality::Enhanced) {
            12
        } else {
            8
        },
    )?)?;
    let extraction = input
        .checked_add(samples.checked_mul(4)?)?
        .checked_add(vertices.checked_mul(32)?)?
        .checked_add(faces.checked_mul(16)?)?;
    let validation = input
        .checked_add(vertices.checked_mul(64)?)?
        .checked_add(faces.checked_mul(65)?)?;
    smoothing
        .max(extraction)
        .max(validation)
        .checked_add(reserve)
}
struct CalibratedHull<'a> {
    grid: &'a ObjectField,
    volume: &'a ObjectVolume,
    views: &'a [ObjectVolumeView],
}

impl ScalarField for CalibratedHull<'_> {
    fn shape(&self) -> [usize; 3] {
        self.grid.shape
    }
    fn index(&self, x: usize, y: usize, z: usize) -> usize {
        self.grid.index(x, y, z)
    }
    fn position(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        self.grid.position(x, y, z)
    }
    fn value(&self, index: usize) -> f32 {
        self.grid.values[index]
    }

    fn refine_edge(&self, a: [f32; 3], b: [f32; 3], a_inside: bool, fraction: f32) -> f32 {
        let contains = |p: [f32; 3]| {
            (0..3).all(|i| {
                p[i] >= self.volume.metadata.bounds_min[i] && p[i] <= self.volume.metadata.bounds_max[i]
            }) && self.views.iter().all(|view| view.foreground_at(p))
        };
        if contains(a) != a_inside || contains(b) == a_inside {
            return fraction;
        }
        let (mut lo, mut hi) = (0.0, 1.0);
        for _ in 0..8 {
            let mid = (lo + hi) * 0.5;
            let p = std::array::from_fn(|i| a[i] + mid * (b[i] - a[i]));
            if contains(p) == a_inside {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        // Keep incident triangles distinct when a contour passes exactly through a grid node.
        ((lo + hi) * 0.5).clamp(0.1, 0.9)
    }
}

pub fn extract_volume_geometry(
    volume: &ObjectVolume,
    config: &GeometryConfig,
    observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectGeometry, GeometryError> {
    extract_volume_geometry_with_views(volume, config, &[], observer)
}

pub(crate) fn extract_volume_geometry_with_views(
    volume: &ObjectVolume,
    config: &GeometryConfig,
    views: &[ObjectVolumeView],
    mut observer: Option<&mut dyn MeshObserver>,
) -> Result<ObjectGeometry, GeometryError> {
    let [nx, ny, nz] = volume.metadata.dimensions.map(|v| v as usize);
    let n = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or("Volume dimensions overflow")?;
    if nx == 0
        || ny == 0
        || nz == 0
        || n > 128_000_000
        || volume.bits.len() != (n + 7) / 8
        || volume.metadata.occupied == 0
        || volume.metadata.axis_order != "YXZ"
    {
        return Err("Invalid or empty source volume".into());
    }
    let actual = (0..n).filter(|i| bit(&volume.bits, *i)).count() as u64;
    if actual != volume.metadata.occupied
        || n % 8 != 0 && volume.bits.last().is_some_and(|v| v >> (n % 8) != 0)
    {
        return Err("Source occupancy count or tail bits differ from metadata".into());
    }
    if config.max_vertices < 3 || config.max_faces < 1 {
        return Err("Invalid geometry limits".into());
    }
    let field_shape = [
        nx.checked_add(2).ok_or("Field width overflow")?,
        ny.checked_add(2).ok_or("Field height overflow")?,
        nz.checked_add(2).ok_or("Field depth overflow")?,
    ];
    let samples = field_shape
        .iter()
        .try_fold(1usize, |a, b| a.checked_mul(*b))
        .ok_or("Field allocation overflow")?;
    if samples > u32::MAX as usize {
        return Err("Field index exceeds u32 limit".into());
    }
    let (expected_vertices, expected_faces) =
        surface_complexity(volume, field_shape, config.max_vertices, config.max_faces)?;
    let estimate = estimated_geometry_bytes(
        volume.bits.len(),
        samples,
        expected_vertices,
        expected_faces,
        &config.quality,
    )
    .ok_or("Geometry memory estimate overflow")?;
    if estimate > config.max_bytes {
        return Err(GeometryError::new(
            GeometryErrorCode::MemoryLimit,
            format!("Geometry needs an estimated {estimate} bytes; budget is {} bytes. Reduce resolution or choose a larger device profile.", config.max_bytes),
        ));
    }
    let started = clock_start();
    if observer.as_deref_mut().is_some_and(|o| !o.progress(0)) {
        return Err(GeometryError::new(
            GeometryErrorCode::Cancelled,
            "Geometry processing cancelled",
        ));
    }
    let spacing = [
        (volume.metadata.bounds_max[0] - volume.metadata.bounds_min[0]) / nx as f32,
        (volume.metadata.bounds_max[1] - volume.metadata.bounds_min[1]) / ny as f32,
        (volume.metadata.bounds_max[2] - volume.metadata.bounds_min[2]) / nz as f32,
    ];
    if spacing.iter().any(|v| !v.is_finite() || *v <= 0.0) {
        return Err("Invalid source volume bounds".into());
    }
    let mut field = ObjectField {
        values: vec![-1.0; samples],
        shape: field_shape,
        bounds: ObjectBounds {
            min: std::array::from_fn(|a| volume.metadata.bounds_min[a] + spacing[a] * 0.5),
            max: std::array::from_fn(|a| volume.metadata.bounds_max[a] + spacing[a] * 0.5),
        },
        resolution: [nx, ny, nz],
    };
    for y in 0..ny {
        for x in 0..nx {
            for z in 0..nz {
                let source = (y * nx + x) * nz + z;
                if bit(&volume.bits, source) {
                    let field_index = field.index(x + 1, ny - y, z + 1);
                    field.values[field_index] = 1.0;
                }
            }
        }
        if y % 16 == 0
            && observer
                .as_deref_mut()
                .is_some_and(|o| !o.progress((y * 10 / ny) as u8))
        {
            return Err(GeometryError::new(
                GeometryErrorCode::Cancelled,
                "Geometry processing cancelled",
            ));
        }
    }
    let passes = match config.quality {
        GeometryQuality::Original => 0,
        GeometryQuality::Balanced | GeometryQuality::HighQuality => 1,
        GeometryQuality::Enhanced => 1,
    };
    if passes > 0 {
        smooth_field(&mut field, passes);
    }
    let limits = MeshLimits {
        max_vertices: config.max_vertices,
        max_faces: config.max_faces,
    };
    let refine_contours = matches!(config.quality, GeometryQuality::Enhanced) && views.len() >= 2;
    let extraction_observer = observer.as_mut().map(|o| &mut **o as &mut dyn MeshObserver);
    let mut mesh = if refine_contours {
        let hull = CalibratedHull { grid: &field, volume, views };
        extract_object_surface_with_options(&hull, &[], limits, extraction_observer)?
    } else {
        extract_object_surface_with_options(&field, &[], limits, extraction_observer)?
    };
    drop(field);
    compact(&mut mesh);
    let surface_passes = match config.quality {
        GeometryQuality::Original => 0,
        GeometryQuality::Balanced => 2,
        GeometryQuality::HighQuality => 4,
        GeometryQuality::Enhanced => 4,
    };
    if surface_passes > 0 {
        taubin(&mut mesh, surface_passes);
    }
    // Enhanced mode: adaptive feature preservation to reduce banding while maintaining silhouette
    if matches!(config.quality, GeometryQuality::Enhanced) {
        adaptive_feature_preservation(&mut mesh, &mut observer)?;
    }
    if mesh.faces.is_empty() {
        return Err("Volume produced no triangles".into());
    }
    let validation = validate_geometry(&mesh);
    if refine_contours && !validation.valid {
        // A grazing contour can collapse a thin triangle. Retry the same grid
        // using the original crossings and all of the usual topology checks.
        drop(mesh);
        return extract_volume_geometry(volume, config, observer);
    }
    if !matches!(config.quality, GeometryQuality::Original) && !validation.valid {
        return Err(GeometryError::new(
            GeometryErrorCode::Extraction,
            "Quality smoothing failed topology validation; use Original or reduce smoothing",
        ));
    }
    let front_volume_projection_iou = front_projection_iou(&mesh, volume);
    let mesh_bounds_min = std::array::from_fn(|a| {
        mesh.vertices
            .iter()
            .map(|v| v[a])
            .fold(f32::INFINITY, f32::min)
    });
    let mesh_bounds_max = std::array::from_fn(|a| {
        mesh.vertices
            .iter()
            .map(|v| v[a])
            .fold(f32::NEG_INFINITY, f32::max)
    });
    let inferred_faces = mesh
        .evidence
        .iter()
        .filter(|e| **e == GeometryEvidence::Inferred)
        .count();
    let report=GeometryReport{method:"consistent_marching_tetrahedra_level_0".into(),quality:config.quality.clone(),source_method:format!("{:?}",volume.metadata.method),
        source_axis_order:volume.metadata.axis_order.clone(),dimensions:volume.metadata.dimensions,
        bounds_min:volume.metadata.bounds_min,bounds_max:volume.metadata.bounds_max,vertices:mesh.vertices.len(),faces:mesh.faces.len(),
        mesh_bounds_min,mesh_bounds_max,
        normals:true,uv:false,index_bits:32,inferred_faces,observed_faces:mesh.faces.len()-inferred_faces,front_volume_projection_iou,
        estimated_peak_bytes:estimate as u64,processing_ms:elapsed_ms(started),validation,
        limitations:vec!["All geometry from silhouette-derived occupancy is inferred, not measured physical shape.".into(),
            "Marching tetrahedra yields a valid alternative triangulation to Python Marching Cubes when topology checks pass.".into()]};
    Ok(ObjectGeometry { mesh, report })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_volume::{VolumeMetadata, VolumeMode};
    fn fixture(dims: [u32; 3], inside: impl Fn(usize, usize, usize) -> bool) -> ObjectVolume {
        let [x, y, z] = dims.map(|v| v as usize);
        let mut bits = vec![0; (x * y * z + 7) / 8];
        let mut occupied = 0;
        for yy in 0..y {
            for xx in 0..x {
                for zz in 0..z {
                    if inside(xx, yy, zz) {
                        let i = (yy * x + xx) * z + zz;
                        bits[i / 8] |= 1 << (i % 8);
                        occupied += 1;
                    }
                }
            }
        }
        ObjectVolume {
            bits,
            evidence: vec![0; x * y * z],
            metadata: VolumeMetadata {
                method: VolumeMode::SingleView,
                axis_order: "YXZ".into(),
                coordinate_system: "right_handed_x_right_y_up_z_depth_image_top_left".into(),
                dimensions: dims,
                bounds_min: [-1.0; 3],
                bounds_max: [1.0; 3],
                occupied,
                observed_views: vec!["front".into()],
                inferred_geometry: true,
                observed_empty_voxels: 0,
                inferred_occupied_voxels: occupied,
                unknown_voxels: 0,
                reprojection: vec![],
                estimated_peak_bytes: 0,
                elapsed_ms: 0.0,
                limitations: vec![],
            },
        }
    }
    fn run(v: &ObjectVolume) -> ObjectGeometry {
        extract_volume_geometry(v, &GeometryConfig::default(), None).unwrap()
    }
    #[test]
    fn cube_and_single_voxel_are_closed() {
        for volume in [
            fixture([16; 3], |x, y, z| {
                (4..12).contains(&x) && (4..12).contains(&y) && (4..12).contains(&z)
            }),
            fixture([8; 3], |x, y, z| x == 4 && y == 4 && z == 4),
        ] {
            let result = run(&volume);
            assert!(
                result.report.validation.valid,
                "{:?}",
                result.report.validation
            );
            assert_eq!(result.report.observed_faces, 0);
            assert_eq!(result.report.inferred_faces, result.report.faces);
        }
    }
    #[test]
    fn cavities_components_and_boundary_touching() {
        let cavity = fixture([16; 3], |x, y, z| {
            (3..13).contains(&x)
                && (3..13).contains(&y)
                && (3..13).contains(&z)
                && !((6..10).contains(&x) && (6..10).contains(&y) && (6..10).contains(&z))
        });
        let out = run(&cavity);
        assert!(out.report.validation.valid);
        assert_eq!(out.report.validation.connected_components, 2);
        let separated = fixture([16; 3], |x, y, z| {
            (x < 3 && y < 3 && z < 3) || (x > 12 && y > 12 && z > 12)
        });
        let out = run(&separated);
        assert!(out.report.validation.valid);
        assert_eq!(out.report.validation.connected_components, 2);
    }
    #[test]
    fn thin_and_nonuniform_spacing() {
        let mut v = fixture([12, 16, 8], |x, y, z| {
            x == 5 && (2..14).contains(&y) && z == 3
        });
        v.metadata.bounds_max = [2.0, 4.0, 1.0];
        let result = run(&v);
        assert!(result.report.validation.valid);
        assert!(
            result
                .mesh
                .vertices
                .iter()
                .all(|p| p[0] >= -1.0 && p[0] <= 2.0 && p[1] >= -1.0 && p[1] <= 4.0)
        );
    }
    struct Stop;
    impl MeshObserver for Stop {
        fn progress(&mut self, _: u8) -> bool {
            false
        }
    }
    #[test]
    fn invalid_empty_limits_and_cancel() {
        let empty = fixture([8; 3], |_, _, _| false);
        assert!(extract_volume_geometry(&empty, &GeometryConfig::default(), None).is_err());
        let v = fixture([8; 3], |x, y, z| x == 4 && y == 4 && z == 4);
        assert_eq!(
            extract_volume_geometry(&v, &GeometryConfig::default(), Some(&mut Stop))
                .err()
                .unwrap()
                .code,
            GeometryErrorCode::Cancelled
        );
    }
    #[test]
    fn surface_aware_extraction_rejects_budget_before_allocation() {
        let volume = fixture([16; 3], |x, y, z| {
            (4..12).contains(&x) && (4..12).contains(&y) && (4..12).contains(&z)
        });
        let small_budget = GeometryConfig {
            max_bytes: 8 * 1048576,
            ..GeometryConfig::default()
        };
        let error = extract_volume_geometry(&volume, &small_budget, None).err().unwrap();
        assert_eq!(error.code, GeometryErrorCode::MemoryLimit);
        assert!(error.message.contains("Reduce resolution"));
    }
    #[test]
    fn ambiguous_corner_touch_is_reported() {
        let v = fixture([8; 3], |x, y, z| {
            (x == 2 && y == 2 && z == 2) || (x == 3 && y == 3 && z == 3)
        });
        let result = run(&v);
        assert!(
            !result.report.validation.valid || result.report.validation.connected_components == 2
        );
    }
    #[test]
    fn quality_modes_preserve_hole_and_disconnected_regions() {
        let volume = fixture([20; 3], |x, y, z| {
            ((3..15).contains(&x)
                && (3..15).contains(&y)
                && (3..15).contains(&z)
                && !((7..11).contains(&x) && (7..11).contains(&y) && (7..11).contains(&z)))
                || (x == 18 && y == 18 && z == 18)
        });
        let original = run(&volume);
        for quality in [
            GeometryQuality::Balanced,
            GeometryQuality::HighQuality,
            GeometryQuality::Enhanced,
        ] {
            let config = GeometryConfig {
                quality,
                ..GeometryConfig::default()
            };
            let result = extract_volume_geometry(&volume, &config, None).unwrap();
            assert!(
                result.report.validation.valid,
                "{:?}",
                result.report.validation
            );
            assert_eq!(
                result.report.validation.connected_components,
                original.report.validation.connected_components
            );
            let change = (result.report.validation.signed_volume
                / original.report.validation.signed_volume
                - 1.0)
                .abs();
            assert!(change < 0.05, "volume change {change}");
        }
    }
}

/// Validate reprojection error for mesh against views.
/// This is a simplified validation that checks basic consistency.
/// Full reprojection with side/back views requires camera calibration.
pub fn validate_reprojection_simple(
    _mesh: &ObjectMesh,
    _views: &[crate::ObjectView],
) -> Result<ReprojectionError, String> {
    Err("Mesh reprojection validation is not implemented; no error metric was computed".into())
}

#[cfg(test)]
mod reprojection_tests {
    use super::*;
    use crate::{ObjectProjection, ObjectView, ScaleMethod};

    #[test]
    fn test_reprojection_simple_returns_valid() {
        let mesh = ObjectMesh {
            vertices: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            faces: vec![[0, 1, 2]],
            normals: vec![[0.0, 0.0, 1.0]],
            evidence: vec![GeometryEvidence::Inferred],
        };
        let views = vec![ObjectView {
            id: "front".into(),
            width: 32,
            height: 32,
            alpha: vec![255; 1024],
            png: None,
            projection: ObjectProjection {
                horizontal: [1.0, 0.0, 0.0],
                vertical: [0.0, 1.0, 0.0],
                outward: [0.0, 0.0, 1.0],
                horizontal_range: [-1.0, 1.0],
                vertical_range: [-1.0, 1.0],
            },
            source_hash: None,
            scale_method: ScaleMethod::Unknown,
            scale_uncertainty: None,
            reference_measurement: None,
        }];

        let result = validate_reprojection_simple(&mesh, &views);
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("no error metric was computed"));
    }
}
