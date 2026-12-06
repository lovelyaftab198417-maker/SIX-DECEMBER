//! Experimental multi-face UV charts. Production per-face UVs remain in object_uv.
use crate::{
    ObjectMesh, object_geometry::validate_geometry, object_uv::object_geometry_fingerprint,
    object_uv_seams::ObjectUvSeamPlan,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectChartSplitPlan {
    pub geometry_fingerprint: u64,
    pub face_chart_ids: Vec<u32>,
    pub proposed_charts: u32,
    pub applied_charts: u32,
    pub chart_splits: u32,
    pub applied_seam_edges: u64,
    pub largest_chart_faces: u32,
}

/// Split only along existing mesh edges. Every output chart is connected by
/// non-seam source edges and is bounded by projected texel area and extent.
/// No geometry or source seam plan is modified.
pub fn split_object_uv_charts(
    mesh: &ObjectMesh,
    plan: &ObjectUvSeamPlan,
    texels_per_world_unit: f32,
    max_chart_span_px: u32,
    max_chart_area_px: u64,
) -> Result<ObjectChartSplitPlan, String> {
    mesh.validate()?;
    if !validate_geometry(mesh).valid {
        return Err("Invalid geometry for chart splitting".into());
    }
    let fingerprint = object_geometry_fingerprint(mesh);
    if plan.geometry_fingerprint != fingerprint
        || plan.face_chart_ids.len() != mesh.faces.len()
        || plan.chart_count == 0
    {
        return Err("Seam plan does not match geometry".into());
    }
    if !texels_per_world_unit.is_finite()
        || texels_per_world_unit <= 0.0
        || max_chart_span_px < 4
        || max_chart_area_px == 0
    {
        return Err("Invalid chart texel density or split limits".into());
    }
    let count = mesh.faces.len();
    let mut neighbors = vec![Vec::<u32>::new(); count];
    for edge in &plan.edges {
        if !edge.seam && edge.face_count == 2 {
            let [a, b] = edge.faces;
            if a as usize >= count
                || b as usize >= count
                || plan.face_chart_ids[a as usize] != plan.face_chart_ids[b as usize]
            {
                return Err("Invalid source chart adjacency".into());
            }
            neighbors[a as usize].push(b);
            neighbors[b as usize].push(a);
        }
    }
    for adjacent in &mut neighbors {
        adjacent.sort_unstable();
        adjacent.dedup();
    }
    let mut axes = vec![usize::MAX; plan.chart_count as usize];
    for (face_id, &chart) in plan.face_chart_ids.iter().enumerate() {
        let axis = axes
            .get_mut(chart as usize)
            .ok_or("Invalid source chart ID")?;
        if *axis == usize::MAX {
            let face = mesh.faces[face_id].map(|index| mesh.vertices[index as usize]);
            let u = [
                face[1][0] - face[0][0],
                face[1][1] - face[0][1],
                face[1][2] - face[0][2],
            ];
            let v = [
                face[2][0] - face[0][0],
                face[2][1] - face[0][1],
                face[2][2] - face[0][2],
            ];
            let n = [
                u[1] * v[2] - u[2] * v[1],
                u[2] * v[0] - u[0] * v[2],
                u[0] * v[1] - u[1] * v[0],
            ];
            *axis = (0..3)
                .max_by(|a, b| n[*a].abs().total_cmp(&n[*b].abs()))
                .unwrap();
        }
    }
    if axes.contains(&usize::MAX) {
        return Err("Empty source chart".into());
    }
    let mut assigned = vec![u32::MAX; count];
    let mut sizes = Vec::<u32>::new();
    let density = texels_per_world_unit as f64;
    for seed in 0..count {
        if assigned[seed] != u32::MAX {
            continue;
        }
        let id = u32::try_from(sizes.len()).map_err(|_| "Chart ID overflow")?;
        let source = plan.face_chart_ids[seed];
        let axis = axes[source as usize];
        let mut queue = VecDeque::from([seed as u32]);
        let mut size = 0u32;
        let mut lo = [f64::INFINITY; 2];
        let mut hi = [f64::NEG_INFINITY; 2];
        let mut summed_area = 0.0f64;
        while let Some(face_id) = queue.pop_front() {
            let index = face_id as usize;
            if assigned[index] != u32::MAX || plan.face_chart_ids[index] != source {
                continue;
            }
            let points =
                mesh.faces[index].map(|vertex| projected(mesh.vertices[vertex as usize], axis));
            let mut next_lo = lo;
            let mut next_hi = hi;
            for p in points {
                for dim in 0..2 {
                    next_lo[dim] = next_lo[dim].min(p[dim] as f64);
                    next_hi[dim] = next_hi[dim].max(p[dim] as f64);
                }
            }
            let projected_area = (area(points) as f64).abs() * density * density / 2.0;
            let span = (0..2)
                .map(|dim| (next_hi[dim] - next_lo[dim]) * density)
                .fold(0.0f64, f64::max);
            if span > max_chart_span_px as f64
                || summed_area + projected_area > max_chart_area_px as f64
            {
                if size == 0 {
                    return Err(format!(
                        "Face {face_id} exceeds requested chart texel limits"
                    ));
                }
                continue;
            }
            assigned[index] = id;
            size += 1;
            lo = next_lo;
            hi = next_hi;
            summed_area += projected_area;
            for &next in &neighbors[index] {
                if assigned[next as usize] == u32::MAX {
                    queue.push_back(next);
                }
            }
        }
        if size == 0 {
            return Err("Chart splitting made no progress".into());
        }
        sizes.push(size);
    }
    let mut seam_edges = 0u64;
    for edge in &plan.edges {
        if edge.face_count != 2
            || assigned[edge.faces[0] as usize] != assigned[edge.faces[1] as usize]
        {
            seam_edges += 1;
        }
    }
    let applied_charts = sizes.len() as u32;
    Ok(ObjectChartSplitPlan {
        geometry_fingerprint: fingerprint,
        face_chart_ids: assigned,
        proposed_charts: plan.chart_count,
        applied_charts,
        chart_splits: applied_charts.saturating_sub(plan.chart_count),
        applied_seam_edges: seam_edges,
        largest_chart_faces: sizes.into_iter().max().unwrap_or(0),
    })
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ObjectChartConfig {
    pub tile_size: u32,
    pub padding: u32,
    pub max_atlas_bytes: u64,
    pub max_overlap_pairs: u64,
    pub max_shape_stretch: f32,
}
impl Default for ObjectChartConfig {
    fn default() -> Self {
        Self {
            tile_size: 64,
            padding: 2,
            max_atlas_bytes: 128 * 1024 * 1024,
            max_overlap_pairs: 2_000_000,
            max_shape_stretch: 12.0,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectChartReport {
    pub geometry_fingerprint: u64,
    pub proposed_charts: u32,
    pub applied_charts: u32,
    pub applied_seam_edges: u64,
    pub atlas_size: [u32; 2],
    pub atlas_bytes: u64,
    pub overlap_pairs_checked: u64,
    pub overlap_pairs_found: u64,
    pub max_shape_stretch: f32,
    pub observed_texels: u64,
    pub limitations: Vec<String>,
}
pub struct ObjectChartUv {
    pub face_corner_uvs: Vec<[[f32; 2]; 3]>,
    pub face_chart_ids: Vec<u32>,
    pub atlas_rgba: Vec<u8>,
    pub report: ObjectChartReport,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectAdaptiveAtlasReport {
    pub geometry_fingerprint: u64,
    pub uv_fingerprint: u64,
    pub proposed_charts: u32,
    pub applied_charts: u32,
    pub chart_splits: u32,
    pub applied_seam_edges: u64,
    pub largest_chart_faces: u32,
    pub texels_per_world_unit: f32,
    pub atlas_size: [u32; 2],
    pub atlas_bytes: u64,
    pub packed_rect_pixels: u64,
    pub atlas_utilization: f64,
    pub overlap_pairs_checked: u64,
    pub maximum_shape_stretch: f32,
    pub preflight_bytes: u64,
    pub memory_budget_bytes: u64,
}
pub struct ObjectAdaptiveAtlas {
    pub face_corner_uvs: Vec<[[f32; 2]; 3]>,
    pub face_chart_ids: Vec<u32>,
    /// Pixel rectangles [x, y, width, height], in chart ID order.
    pub chart_rects: Vec<[u32; 4]>,
    /// 0 unobserved, 1 directly projected, 2 same-island padding.
    pub texture_provenance: Vec<u8>,
    pub atlas_rgba: Vec<u8>,
    pub report: ObjectAdaptiveAtlasReport,
}
fn adaptive_uv_fingerprint(uvs: &[[[f32; 2]; 3]], ids: &[u32]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for (face, chart) in uvs.iter().zip(ids) {
        for corner in face {
            for value in corner {
                for byte in value.to_bits().to_le_bytes() {
                    hash = (hash ^ byte as u64).wrapping_mul(0x100000001b3);
                }
            }
        }
        for byte in chart.to_le_bytes() {
            hash = (hash ^ byte as u64).wrapping_mul(0x100000001b3);
        }
    }
    hash
}
impl ObjectAdaptiveAtlas {
    pub fn matches_mesh_and_uv(&self, mesh: &ObjectMesh) -> bool {
        self.report.geometry_fingerprint == object_geometry_fingerprint(mesh)
            && self.face_corner_uvs.len() == mesh.faces.len()
            && self.face_chart_ids.len() == mesh.faces.len()
            && self.report.uv_fingerprint
                == adaptive_uv_fingerprint(&self.face_corner_uvs, &self.face_chart_ids)
    }
}

/// Pack split charts at an explicit world-space texel density. The density is
/// never lowered to fit the budget. The output is unbaked and experimental.
pub fn generate_adaptive_object_chart_uv(
    mesh: &ObjectMesh,
    split: &ObjectChartSplitPlan,
    texels_per_world_unit: f32,
    padding: u32,
    max_dimension: u32,
    memory_budget_bytes: u64,
    max_overlap_pairs: u64,
    max_shape_stretch: f32,
) -> Result<ObjectAdaptiveAtlas, String> {
    mesh.validate()?;
    if split.geometry_fingerprint != object_geometry_fingerprint(mesh)
        || split.face_chart_ids.len() != mesh.faces.len()
        || split.applied_charts == 0
        || !texels_per_world_unit.is_finite()
        || texels_per_world_unit <= 0.0
        || padding == 0
        || max_dimension < 16
        || memory_budget_bytes == 0
        || max_overlap_pairs == 0
        || !max_shape_stretch.is_finite()
        || max_shape_stretch < 1.0
    {
        return Err("Invalid adaptive chart input or configuration".into());
    }
    let count = split.applied_charts as usize;
    let mut groups = vec![Vec::<usize>::new(); count];
    for (face, &chart) in split.face_chart_ids.iter().enumerate() {
        groups
            .get_mut(chart as usize)
            .ok_or("Invalid split chart ID")?
            .push(face);
    }
    if groups.iter().any(Vec::is_empty) {
        return Err("Empty split chart".into());
    }
    #[derive(Clone, Copy)]
    struct Rect {
        axis: usize,
        lo: [f32; 2],
        size: [u32; 2],
        xy: [u32; 2],
    }
    let density = texels_per_world_unit as f64;
    let mut rects = Vec::with_capacity(count);
    let mut packed_pixels = 0u64;
    for faces in &groups {
        let face = mesh.faces[faces[0]].map(|i| mesh.vertices[i as usize]);
        let u = [
            face[1][0] - face[0][0],
            face[1][1] - face[0][1],
            face[1][2] - face[0][2],
        ];
        let v = [
            face[2][0] - face[0][0],
            face[2][1] - face[0][1],
            face[2][2] - face[0][2],
        ];
        let n = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ];
        let axis = (0..3)
            .max_by(|a, b| n[*a].abs().total_cmp(&n[*b].abs()))
            .unwrap();
        let mut lo = [f32::INFINITY; 2];
        let mut hi = [f32::NEG_INFINITY; 2];
        for &id in faces {
            for vertex in mesh.faces[id] {
                let p = projected(mesh.vertices[vertex as usize], axis);
                for d in 0..2 {
                    lo[d] = lo[d].min(p[d]);
                    hi[d] = hi[d].max(p[d]);
                }
            }
        }
        let mut size = [0u32; 2];
        for d in 0..2 {
            let span = ((hi[d] as f64 - lo[d] as f64) * density).ceil();
            if !span.is_finite() || span > u32::MAX as f64 {
                return Err("Chart extent overflow".into());
            }
            size[d] = (span as u32)
                .max(2)
                .checked_add(padding.checked_mul(2).ok_or("Chart padding overflow")?)
                .and_then(|v| v.checked_add(2))
                .ok_or("Chart dimension overflow")?;
            if size[d] > max_dimension {
                return Err("Chart exceeds atlas dimension at requested density".into());
            }
        }
        packed_pixels = packed_pixels
            .checked_add(size[0] as u64 * size[1] as u64)
            .ok_or("Packed area overflow")?;
        rects.push(Rect {
            axis,
            lo,
            size,
            xy: [0, 0],
        });
    }
    let mut order: Vec<usize> = (0..count).collect();
    order.sort_unstable_by(|&a, &b| {
        rects[b].size[1]
            .cmp(&rects[a].size[1])
            .then(rects[b].size[0].cmp(&rects[a].size[0]))
            .then(a.cmp(&b))
    });
    let mut x = 0u32;
    let mut y = 0u32;
    let mut row_height = 0u32;
    let mut used_width = 0u32;
    for id in order {
        let rect = &mut rects[id];
        if x.checked_add(rect.size[0])
            .is_none_or(|next| next > max_dimension)
        {
            y = y.checked_add(row_height).ok_or("Atlas height overflow")?;
            x = 0;
            row_height = 0;
        }
        if y.checked_add(rect.size[1])
            .is_none_or(|next| next > max_dimension)
        {
            return Err("Requested texel density exceeds atlas dimensions".into());
        }
        rect.xy = [x, y];
        x += rect.size[0];
        used_width = used_width.max(x);
        row_height = row_height.max(rect.size[1]);
    }
    let used_height = y.checked_add(row_height).ok_or("Atlas height overflow")?;
    let atlas_bytes = (used_width as u64)
        .checked_mul(used_height as u64)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("Atlas bytes overflow")?;
    let metadata_bytes = (mesh.faces.len() as u64)
        .checked_mul(28)
        .and_then(|v| v.checked_add(count as u64 * 64))
        .ok_or("UV metadata overflow")?;
    let mesh_bytes = (mesh.vertices.capacity() as u64 * 12)
        .checked_add(mesh.faces.capacity() as u64 * 12)
        .and_then(|v| v.checked_add(mesh.normals.capacity() as u64 * 12))
        .and_then(|v| v.checked_add(mesh.evidence.capacity() as u64))
        .ok_or("Mesh capacity estimate overflow")?;
    let preflight = atlas_bytes
        .checked_mul(2)
        .and_then(|v| v.checked_add(metadata_bytes))
        .and_then(|v| v.checked_add(atlas_bytes / 2))
        .and_then(|v| v.checked_add(mesh_bytes))
        .and_then(|v| v.checked_add(mesh.faces.len() as u64 * 12))
        // The caller can still hold a large seam plan and allocator metadata.
        // A measured V1 bake exceeded the prior 16 MiB margin, so keep 48 MiB.
        .and_then(|v| v.checked_add(48 * 1024 * 1024))
        .ok_or("Adaptive UV memory estimate overflow")?;
    if preflight > memory_budget_bytes || atlas_bytes > usize::MAX as u64 {
        return Err(format!(
            "Adaptive UV preflight requires {preflight} bytes; budget {memory_budget_bytes} bytes"
        ));
    }
    let mut uvs = vec![[[0.0f32; 2]; 3]; mesh.faces.len()];
    let mut comparisons = 0u64;
    let mut maximum_stretch = 0.0f32;
    for (id, faces) in groups.iter().enumerate() {
        let rect = rects[id];
        let mut winding = 0.0f32;
        for &face_id in faces {
            let world = mesh.faces[face_id].map(|i| mesh.vertices[i as usize]);
            let triangle = world.map(|point| {
                let p = projected(point, rect.axis);
                let px = rect.xy[0] as f64
                    + padding as f64
                    + 1.0
                    + (p[0] as f64 - rect.lo[0] as f64) * density;
                let py = rect.xy[1] as f64
                    + padding as f64
                    + 1.0
                    + (p[1] as f64 - rect.lo[1] as f64) * density;
                [
                    (px / used_width as f64) as f32,
                    1.0 - (py / used_height as f64) as f32,
                ]
            });
            let signed = area(triangle);
            if !signed.is_finite() || signed == 0.0 {
                return Err("Degenerate adaptive UV face".into());
            }
            if winding == 0.0 {
                winding = signed.signum();
            } else if winding != signed.signum() {
                return Err("Adaptive chart UV winding flip".into());
            }
            let ratio = stretch(world, triangle);
            if !ratio.is_finite() || ratio > max_shape_stretch {
                return Err(format!(
                    "Adaptive chart shape stretch {ratio} exceeds limit"
                ));
            }
            maximum_stretch = maximum_stretch.max(ratio);
            uvs[face_id] = triangle;
        }
        let mut boxes: Vec<_> = faces
            .iter()
            .map(|&face| {
                let t = uvs[face];
                (
                    face,
                    t.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min),
                    t.iter().map(|p| p[0]).fold(f32::NEG_INFINITY, f32::max),
                    t.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min),
                    t.iter().map(|p| p[1]).fold(f32::NEG_INFINITY, f32::max),
                )
            })
            .collect();
        boxes.sort_unstable_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        for left in 0..boxes.len() {
            let mut right = left + 1;
            while right < boxes.len() && boxes[right].1 < boxes[left].2 {
                if boxes[right].3 < boxes[left].4 && boxes[right].4 > boxes[left].3 {
                    comparisons += 1;
                    if comparisons > max_overlap_pairs {
                        return Err("Adaptive overlap audit budget exceeded".into());
                    }
                    if overlap(uvs[boxes[left].0], uvs[boxes[right].0]) {
                        return Err("Adaptive UV chart overlap".into());
                    }
                }
                right += 1;
            }
        }
    }
    let atlas_rgba = vec![0u8; atlas_bytes as usize];
    let texture_provenance = vec![0u8; (atlas_bytes / 4) as usize];
    let uv_fingerprint = adaptive_uv_fingerprint(&uvs, &split.face_chart_ids);
    let chart_rects = rects
        .into_iter()
        .map(|r| [r.xy[0], r.xy[1], r.size[0], r.size[1]])
        .collect();
    Ok(ObjectAdaptiveAtlas {
        face_corner_uvs: uvs,
        face_chart_ids: split.face_chart_ids.clone(),
        chart_rects,
        texture_provenance,
        atlas_rgba,
        report: ObjectAdaptiveAtlasReport {
            geometry_fingerprint: split.geometry_fingerprint,
            uv_fingerprint,
            proposed_charts: split.proposed_charts,
            applied_charts: split.applied_charts,
            chart_splits: split.chart_splits,
            applied_seam_edges: split.applied_seam_edges,
            largest_chart_faces: split.largest_chart_faces,
            texels_per_world_unit,
            atlas_size: [used_width, used_height],
            atlas_bytes,
            packed_rect_pixels: packed_pixels,
            atlas_utilization: packed_pixels as f64 / (used_width as f64 * used_height as f64),
            overlap_pairs_checked: comparisons,
            maximum_shape_stretch: maximum_stretch,
            preflight_bytes: preflight,
            memory_budget_bytes,
        },
    })
}
fn projected(point: [f32; 3], drop_axis: usize) -> [f32; 2] {
    match drop_axis {
        0 => [point[1], point[2]],
        1 => [point[2], point[0]],
        _ => [point[0], point[1]],
    }
}
fn cross(a: [f32; 2], b: [f32; 2]) -> f32 {
    a[0] * b[1] - a[1] * b[0]
}
fn sub(a: [f32; 2], b: [f32; 2]) -> [f32; 2] {
    [a[0] - b[0], a[1] - b[1]]
}
fn area(triangle: [[f32; 2]; 3]) -> f32 {
    cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]))
}
// The clipped intersection has positive area only for a real overlap. Shared
// edges and vertices have zero area; identical triangles are detected too.
fn overlap(a: [[f32; 2]; 3], b: [[f32; 2]; 3]) -> bool {
    let mut polygon: Vec<[f64; 2]> = a.map(|p| [p[0] as f64, p[1] as f64]).to_vec();
    let b = b.map(|p| [p[0] as f64, p[1] as f64]);
    let orient = ((b[1][0] - b[0][0]) * (b[2][1] - b[0][1])
        - (b[1][1] - b[0][1]) * (b[2][0] - b[0][0]))
        .signum();
    if orient == 0.0 {
        return true;
    }
    for edge in 0..3 {
        let start = b[edge];
        let end = b[(edge + 1) % 3];
        let signed = |p: [f64; 2]| {
            orient
                * ((end[0] - start[0]) * (p[1] - start[1])
                    - (end[1] - start[1]) * (p[0] - start[0]))
        };
        let input = std::mem::take(&mut polygon);
        if input.is_empty() {
            return false;
        }
        let mut previous = *input.last().unwrap();
        let mut previous_side = signed(previous);
        for current in input {
            let current_side = signed(current);
            if (previous_side < 0.0) != (current_side < 0.0) {
                let denominator = previous_side - current_side;
                if denominator != 0.0 {
                    let t = previous_side / denominator;
                    polygon.push([
                        previous[0] + t * (current[0] - previous[0]),
                        previous[1] + t * (current[1] - previous[1]),
                    ]);
                }
            }
            if current_side >= 0.0 {
                polygon.push(current);
            }
            previous = current;
            previous_side = current_side;
        }
    }
    if polygon.len() < 3 {
        return false;
    }
    let mut twice_area = 0.0;
    let origin = polygon[0];
    for i in 0..polygon.len() {
        let p = polygon[i];
        let q = polygon[(i + 1) % polygon.len()];
        twice_area +=
            (p[0] - origin[0]) * (q[1] - origin[1]) - (p[1] - origin[1]) * (q[0] - origin[0]);
    }
    twice_area.abs() > 0.0
}
fn stretch(world: [[f32; 3]; 3], uv: [[f32; 2]; 3]) -> f32 {
    let world_u = [
        world[1][0] - world[0][0],
        world[1][1] - world[0][1],
        world[1][2] - world[0][2],
    ];
    let world_v = [
        world[2][0] - world[0][0],
        world[2][1] - world[0][1],
        world[2][2] - world[0][2],
    ];
    let uv_u = sub(uv[1], uv[0]);
    let uv_v = sub(uv[2], uv[0]);
    let det = cross(uv_u, uv_v) as f64;
    if det.abs() < 1e-12 {
        return f32::INFINITY;
    }
    let inverse = [
        [uv_v[1] as f64 / det, -uv_v[0] as f64 / det],
        [-uv_u[1] as f64 / det, uv_u[0] as f64 / det],
    ];
    let map_u: Vec<_> = (0..3)
        .map(|i| world_u[i] as f64 * inverse[0][0] + world_v[i] as f64 * inverse[1][0])
        .collect();
    let map_v: Vec<_> = (0..3)
        .map(|i| world_u[i] as f64 * inverse[0][1] + world_v[i] as f64 * inverse[1][1])
        .collect();
    let a = map_u.iter().map(|v| v * v).sum::<f64>();
    let b = map_u.iter().zip(&map_v).map(|(u, v)| u * v).sum::<f64>();
    let c = map_v.iter().map(|v| v * v).sum::<f64>();
    let root = ((a - c).powi(2) + 4.0 * b * b).sqrt();
    let high = (a + c + root) / 2.0;
    let low = (a + c - root) / 2.0;
    if low <= 0.0 {
        f32::INFINITY
    } else {
        (high / low).sqrt() as f32
    }
}
/// Applies a seam plan only when every chart passes bounded planar projection,
/// geometric overlap and shape-stretch checks. No source image is baked here.
pub fn generate_object_chart_uv(
    mesh: &ObjectMesh,
    plan: &ObjectUvSeamPlan,
    config: ObjectChartConfig,
) -> Result<ObjectChartUv, String> {
    mesh.validate()?;
    if !validate_geometry(mesh).valid {
        return Err("Invalid geometry for UV chart processing".into());
    }
    if plan.geometry_fingerprint != object_geometry_fingerprint(mesh)
        || plan.face_chart_ids.len() != mesh.faces.len()
    {
        return Err("Seam plan does not match geometry".into());
    }
    if !(8..=256).contains(&config.tile_size)
        || config.padding < 1
        || config.padding * 2 + 2 >= config.tile_size
        || !config.max_shape_stretch.is_finite()
        || config.max_shape_stretch < 1.0
    {
        return Err("Invalid chart tile, padding or distortion limit".into());
    }
    let count = plan.chart_count as usize;
    if count == 0 {
        return Err("No UV charts".into());
    }
    let columns = (count as f64).sqrt().ceil() as u64;
    let rows = (count as u64).div_ceil(columns);
    let width = columns
        .checked_mul(config.tile_size as u64)
        .ok_or("Chart atlas width overflow")?;
    let height = rows
        .checked_mul(config.tile_size as u64)
        .ok_or("Chart atlas height overflow")?;
    let bytes = width
        .checked_mul(height)
        .and_then(|v| v.checked_mul(4))
        .ok_or("Chart atlas bytes overflow")?;
    if width > u32::MAX as u64
        || height > u32::MAX as u64
        || bytes > config.max_atlas_bytes
        || bytes > usize::MAX as u64
    {
        return Err("Chart atlas exceeds memory budget".into());
    }
    let mut groups = vec![Vec::<usize>::new(); count];
    for (face, chart) in plan.face_chart_ids.iter().enumerate() {
        let Some(group) = groups.get_mut(*chart as usize) else {
            return Err("Invalid chart ID".into());
        };
        group.push(face);
    }
    if groups.iter().any(Vec::is_empty) {
        return Err("Empty chart ID".into());
    }
    let mut face_uvs = vec![[[0f32; 2]; 3]; mesh.faces.len()];
    let mut comparisons = 0u64;
    let mut max_stretch = 0f32;
    for (chart_id, faces) in groups.iter().enumerate() {
        let first = mesh.faces[faces[0]];
        let a = mesh.vertices[first[0] as usize];
        let b = mesh.vertices[first[1] as usize];
        let c = mesh.vertices[first[2] as usize];
        let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let normal = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ];
        let drop_axis = (0..3)
            .max_by(|x, y| normal[*x].abs().total_cmp(&normal[*y].abs()))
            .unwrap();
        let mut lower = [f32::INFINITY; 2];
        let mut upper = [f32::NEG_INFINITY; 2];
        for face_id in faces {
            for vertex in mesh.faces[*face_id] {
                let point = projected(mesh.vertices[vertex as usize], drop_axis);
                for axis in 0..2 {
                    lower[axis] = lower[axis].min(point[axis]);
                    upper[axis] = upper[axis].max(point[axis]);
                }
            }
        }
        let extent = [upper[0] - lower[0], upper[1] - lower[1]];
        let max_extent = extent[0].max(extent[1]);
        if !max_extent.is_finite() || max_extent <= 1e-8 {
            return Err("Degenerate chart extent".into());
        }
        let tile_x = chart_id as u64 % columns;
        let tile_y = chart_id as u64 / columns;
        let span = (config.tile_size - 2 * config.padding) as f32;
        let scale = span / max_extent;
        let offset = [
            (span - extent[0] * scale) / 2.0,
            (span - extent[1] * scale) / 2.0,
        ];
        let mut orientation = 0f32;
        for face_id in faces {
            let face = mesh.faces[*face_id];
            let world = face.map(|index| mesh.vertices[index as usize]);
            let triangle = world.map(|point| {
                let planar = projected(point, drop_axis);
                let px = tile_x as f32 * config.tile_size as f32
                    + config.padding as f32
                    + offset[0]
                    + (planar[0] - lower[0]) * scale;
                let py = tile_y as f32 * config.tile_size as f32
                    + config.padding as f32
                    + offset[1]
                    + (planar[1] - lower[1]) * scale;
                [px / width as f32, 1.0 - py / height as f32]
            });
            let signed = area(triangle);
            if signed.abs() < 1e-12 || !signed.is_finite() {
                return Err("Degenerate UV chart face".into());
            }
            if orientation == 0.0 {
                orientation = signed.signum();
            } else if orientation != signed.signum() {
                return Err("Chart UV winding flips".into());
            }
            let ratio = stretch(world, triangle);
            if !ratio.is_finite() || ratio > config.max_shape_stretch {
                return Err(format!("Chart shape stretch {ratio} exceeds limit"));
            }
            max_stretch = max_stretch.max(ratio);
            face_uvs[*face_id] = triangle;
        }
        let mut boxes: Vec<_> = faces
            .iter()
            .map(|face_id| {
                let triangle = face_uvs[*face_id];
                (
                    *face_id,
                    triangle
                        .iter()
                        .map(|point| point[0])
                        .fold(f32::INFINITY, f32::min),
                    triangle
                        .iter()
                        .map(|point| point[0])
                        .fold(f32::NEG_INFINITY, f32::max),
                    triangle
                        .iter()
                        .map(|point| point[1])
                        .fold(f32::INFINITY, f32::min),
                    triangle
                        .iter()
                        .map(|point| point[1])
                        .fold(f32::NEG_INFINITY, f32::max),
                )
            })
            .collect();
        boxes.sort_unstable_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        for left in 0..boxes.len() {
            let mut right = left + 1;
            while right < boxes.len() && boxes[right].1 < boxes[left].2 {
                if boxes[right].3 < boxes[left].4 && boxes[right].4 > boxes[left].3 {
                    comparisons += 1;
                    if comparisons > config.max_overlap_pairs {
                        return Err("Chart overlap audit candidate budget exceeded".into());
                    }
                    if overlap(face_uvs[boxes[left].0], face_uvs[boxes[right].0]) {
                        return Err("Geometric UV triangle overlap inside chart".into());
                    }
                }
                right += 1;
            }
        }
    }
    let atlas_rgba = vec![0u8; bytes as usize];
    Ok(ObjectChartUv{face_corner_uvs:face_uvs,face_chart_ids:plan.face_chart_ids.clone(),
        atlas_rgba,report:ObjectChartReport{
            geometry_fingerprint:object_geometry_fingerprint(mesh),
            proposed_charts:plan.chart_count,applied_charts:plan.chart_count,
            applied_seam_edges:plan.seam_edges,atlas_size:[width as u32,height as u32],
            atlas_bytes:bytes,overlap_pairs_checked:comparisons,overlap_pairs_found:0,
            max_shape_stretch:max_stretch,observed_texels:0,
            limitations:vec!["Experimental planar chart UVs; no texture baking or edge dilation.".into(),
                "Positive-area triangle clipping covers coincident and contained faces; independent atlas-wide numerical and raster audits remain pending.".into()]}})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        GeometryEvidence,
        object_uv_seams::{ObjectSeamMode, plan_object_uv_seams},
    };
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
    fn cube_applies_six_face_charts_with_shared_vertex_uvs() {
        let mesh = cube();
        let plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        let result = generate_object_chart_uv(&mesh, &plan, ObjectChartConfig::default()).unwrap();
        assert_eq!(result.report.applied_charts, 6);
        assert_eq!(result.report.overlap_pairs_checked, 6);
        assert_eq!(result.report.overlap_pairs_found, 0);
        assert!(result.report.max_shape_stretch < 2.0);
        let index_a = mesh.faces[0].iter().position(|v| *v == 0).unwrap();
        let index_b = mesh.faces[1].iter().position(|v| *v == 0).unwrap();
        assert_eq!(
            result.face_corner_uvs[0][index_a],
            result.face_corner_uvs[1][index_b]
        );
        assert!(result.atlas_rgba.iter().all(|byte| *byte == 0));
    }
    #[test]
    fn chart_budget_and_invalid_mapping_are_rejected() {
        let mesh = cube();
        let mut plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        let mut config = ObjectChartConfig::default();
        config.max_atlas_bytes = 1;
        assert!(generate_object_chart_uv(&mesh, &plan, config).is_err());
        config = ObjectChartConfig::default();
        config.max_overlap_pairs = 0;
        assert!(generate_object_chart_uv(&mesh, &plan, config).is_err());
        plan.geometry_fingerprint = 0;
        assert!(generate_object_chart_uv(&mesh, &plan, ObjectChartConfig::default()).is_err());
    }
    #[test]
    fn overlap_detects_identical_contained_and_tiny_triangles() {
        let a = [[0., 0.], [2., 0.], [0., 2.]];
        assert!(overlap(a, a));
        assert!(overlap(a, [[0.2, 0.2], [0.4, 0.2], [0.2, 0.4]]));
        assert!(!overlap(a, [[2., 0.], [3., 0.], [2., 1.]]));
        assert!(!overlap(a, [[0., 0.], [2., 0.], [2., -1.]]));
        let tiny = [[0., 0.], [1e-7, 0.], [0., 1e-7]];
        assert!(overlap(tiny, tiny));
        assert!(overlap(tiny, [tiny[2], tiny[1], tiny[0]]));
        let shifted = [[0.999999, 0.999999], [1., 0.999999], [0.999999, 1.]];
        assert!(overlap(shifted, shifted));
    }
    #[test]
    fn split_plan_preserves_faces_and_recalculates_seams() {
        let mesh = cube();
        let plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        let unchanged = split_object_uv_charts(&mesh, &plan, 2.0, 8, 64).unwrap();
        assert_eq!(unchanged.applied_charts, 6);
        assert_eq!(unchanged.applied_seam_edges, plan.seam_edges);
        let split = split_object_uv_charts(&mesh, &plan, 2.0, 8, 1).unwrap_err();
        assert!(split.contains("exceeds requested chart texel limits"));
        let split = split_object_uv_charts(&mesh, &plan, 2.0, 8, 2).unwrap();
        assert_eq!(split.face_chart_ids.len(), mesh.faces.len());
        assert!(split.applied_charts >= plan.chart_count);
        assert!(split.applied_seam_edges >= plan.seam_edges);
        assert_eq!(
            split.geometry_fingerprint,
            object_geometry_fingerprint(&mesh)
        );
    }
    #[test]
    fn adaptive_atlas_preserves_face_mapping_and_budget_gate() {
        let mesh = cube();
        let plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        let split = split_object_uv_charts(&mesh, &plan, 16.0, 32, 1024).unwrap();
        let atlas = generate_adaptive_object_chart_uv(
            &mesh,
            &split,
            16.0,
            2,
            256,
            256 * 1024 * 1024,
            10_000,
            12.0,
        )
        .unwrap();
        assert_eq!(atlas.face_corner_uvs.len(), mesh.faces.len());
        assert_eq!(atlas.face_chart_ids, split.face_chart_ids);
        assert_eq!(atlas.report.applied_seam_edges, split.applied_seam_edges);
        assert_eq!(atlas.report.overlap_pairs_checked, 6);
        assert!(atlas.atlas_rgba.iter().all(|byte| *byte == 0));
        assert!(
            generate_adaptive_object_chart_uv(&mesh, &split, 16.0, 2, 256, 1, 10_000, 12.0)
                .err()
                .unwrap()
                .contains("preflight")
        );
    }
    #[test]
    fn synthetic_adaptive_bake_keeps_unseen_texels_transparent() {
        use crate::object_uv::{
            ObjectPerspectiveCamera, ObjectPerspectiveTextureView, bake_adaptive_chart_perspective,
            sample_adaptive_chart_bilinear, sample_adaptive_chart_trilinear,
        };
        let mesh = cube();
        let original_faces = mesh.faces.clone();
        let plan = plan_object_uv_seams(&mesh, ObjectSeamMode::Balanced, None).unwrap();
        let split = split_object_uv_charts(&mesh, &plan, 16.0, 32, 1024).unwrap();
        let mut atlas = generate_adaptive_object_chart_uv(
            &mesh,
            &split,
            16.0,
            2,
            256,
            256 * 1024 * 1024,
            10_000,
            12.0,
        )
        .unwrap();
        let rgba = vec![200u8; 64 * 64 * 4];
        let view = ObjectPerspectiveTextureView {
            id: "synthetic",
            width: 64,
            height: 64,
            rgba: &rgba,
            camera: ObjectPerspectiveCamera {
                origin: [0.5, 0.5, -3.],
                right: [1., 0., 0.],
                down: [0., -1., 0.],
                forward: [0., 0., 1.],
                focal: [32., 32.],
                principal: [32., 32.],
                near: 0.1,
            },
        };
        let result = bake_adaptive_chart_perspective(&mesh, &mut atlas, &view, 2, None).unwrap();
        assert!(result.visible_texels > 0);
        assert!(result.transparent_texels > 0);
        assert!(result.padding_texels > 0);
        assert_eq!(mesh.faces, original_faces);
        let [x, y, w, h] = atlas.chart_rects[atlas.face_chart_ids[2] as usize];
        let width = atlas.report.atlas_size[0] as usize;
        for row in y..y + h {
            for col in x..x + w {
                let offset = (row as usize * width + col as usize) * 4;
                assert_eq!(atlas.atlas_rgba[offset + 3], 0);
            }
        }
        assert_eq!(
            sample_adaptive_chart_bilinear(
                &atlas,
                atlas.face_chart_ids[2],
                [x as f32 + 0.5, y as f32 + 0.5]
            )
            .unwrap(),
            [0, 0, 0, 0]
        );
        assert_eq!(
            sample_adaptive_chart_trilinear(
                &atlas,
                atlas.face_chart_ids[2],
                [x as f32 + 0.5, y as f32 + 0.5],
                1.5
            )
            .unwrap(),
            [0, 0, 0, 0]
        );
        assert!(sample_adaptive_chart_bilinear(&atlas, u32::MAX, [0., 0.]).is_err());
        let before = atlas.atlas_rgba.clone();
        let cancel = std::sync::atomic::AtomicBool::new(true);
        assert!(
            bake_adaptive_chart_perspective(&mesh, &mut atlas, &view, 2, Some(&cancel)).is_err()
        );
        assert_eq!(atlas.atlas_rgba, before);
        let mut changed = mesh.clone();
        changed.vertices[0][0] += 0.01;
        assert!(
            bake_adaptive_chart_perspective(&changed, &mut atlas, &view, 2, None)
                .err()
                .unwrap()
                .contains("fingerprint")
        );
        atlas.face_corner_uvs[0][0][0] += 0.001;
        assert!(
            bake_adaptive_chart_perspective(&mesh, &mut atlas, &view, 2, None)
                .err()
                .unwrap()
                .contains("fingerprint")
        );
    }
}
