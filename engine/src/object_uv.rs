//! Algorithm-independent Step 08 UV atlas baseline.
//! One triangle per cell gives deterministic, non-overlapping islands. This is
//! intentionally a quality baseline, not a seam-optimized production unwrap.
use crate::object_geometry::{validate_geometry, validate_geometry_scale_aware};
use crate::object_uv_charts::ObjectAdaptiveAtlas;
use crate::object_uv_seams::ObjectUvEdge;
use crate::{GeometryEvidence, ObjectMesh, ObjectProjection};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug)]
pub struct ObjectTextureView<'a> {
    pub id: &'a str,
    pub width: u32,
    pub height: u32,
    pub rgba: &'a [u8],
    pub projection: &'a ObjectProjection,
}
/// Right-handed world coordinates; camera forward is the positive local depth axis.
/// Pixel coordinates use integer pixel centers, with image Y increasing downward.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ObjectPerspectiveCamera {
    pub origin: [f32; 3],
    pub right: [f32; 3],
    pub down: [f32; 3],
    pub forward: [f32; 3],
    pub focal: [f32; 2],
    pub principal: [f32; 2],
    pub near: f32,
}
pub struct ObjectPerspectiveTextureView<'a> {
    pub id: &'a str,
    pub width: u32,
    pub height: u32,
    pub rgba: &'a [u8],
    pub camera: ObjectPerspectiveCamera,
}
impl ObjectPerspectiveCamera {
    pub fn validate(&self) -> Result<(), String> {
        if !self
            .origin
            .iter()
            .chain(self.right.iter())
            .chain(self.down.iter())
            .chain(self.forward.iter())
            .chain(self.focal.iter())
            .chain(self.principal.iter())
            .chain(std::iter::once(&self.near))
            .all(|v| v.is_finite())
            || self.near <= 0.0
            || self.focal.iter().any(|v| *v <= 0.0)
        {
            return Err(
                "Perspective camera requires finite calibration and positive focal/near values"
                    .into(),
            );
        }
        for axis in [self.right, self.down, self.forward] {
            if (dot(axis, axis) - 1.0).abs() > 0.01 {
                return Err("Perspective camera axes must be unit length".into());
            }
        }
        if dot(self.right, self.down).abs() > 0.01
            || dot(self.right, self.forward).abs() > 0.01
            || dot(self.down, self.forward).abs() > 0.01
        {
            return Err("Perspective camera axes must be orthogonal".into());
        }
        Ok(())
    }
    pub fn camera_point(&self, point: [f32; 3]) -> [f32; 3] {
        let delta = sub(point, self.origin);
        [
            dot(delta, self.right),
            dot(delta, self.down),
            dot(delta, self.forward),
        ]
    }
    pub fn project(&self, point: [f32; 3]) -> Option<[f32; 3]> {
        let camera = self.camera_point(point);
        (camera[2] >= self.near).then(|| {
            [
                self.focal[0] * camera[0] / camera[2] + self.principal[0],
                self.focal[1] * camera[1] / camera[2] + self.principal[1],
                camera[2],
            ]
        })
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ObjectUvConfig {
    pub tile_size: u32,
    pub max_atlas_bytes: u64,
}
impl Default for ObjectUvConfig {
    fn default() -> Self {
        Self {
            tile_size: 8,
            max_atlas_bytes: 128 * 1024 * 1024,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextureEvidence {
    Projected,
    Unobserved,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectUvIsland {
    pub face_id: u32,
    pub tile_xy: [u32; 2],
    pub source_view_id: Option<String>,
    pub texture_evidence: TextureEvidence,
    pub geometry_evidence: GeometryEvidence,
    pub uv_area: f32,
    pub area_distortion: f32,
    pub shape_stretch_ratio: f32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectUvReport {
    pub geometry_fingerprint: u64,
    pub face_count: usize,
    pub atlas_size: [u32; 2],
    pub atlas_bytes: u64,
    pub projected_faces: usize,
    pub unobserved_faces: usize,
    pub seam_edges: usize,
    pub overlap_cells: usize,
    pub degenerate_uv_faces: usize,
    pub maximum_area_distortion: f32,
    pub maximum_shape_stretch_ratio: f32,
    pub visibility_buffer_bytes: u64,
    pub visible_texels: usize,
    pub occluded_texels: usize,
    #[serde(default)]
    pub visibility_missing_depth_texels: usize,
    #[serde(default)]
    pub visibility_behind_surface_texels: usize,
    #[serde(default)]
    pub visibility_outside_image_texels: usize,
    pub limitations: Vec<String>,
}
pub struct ObjectUvResult {
    /// Three UVs per source face, in the source face's vertex order.
    pub face_corner_uvs: Vec<[[f32; 2]; 3]>,
    pub islands: Vec<ObjectUvIsland>,
    pub atlas_rgba: Vec<u8>,
    pub report: ObjectUvReport,
}

pub fn object_geometry_fingerprint(mesh: &ObjectMesh) -> u64 {
    let mut state = 0xcbf29ce484222325u64;
    let mut push = |bytes: &[u8]| {
        for byte in bytes {
            state ^= *byte as u64;
            state = state.wrapping_mul(0x100000001b3);
        }
    };
    push(&(mesh.vertices.len() as u64).to_le_bytes());
    push(&(mesh.faces.len() as u64).to_le_bytes());
    for vertex in &mesh.vertices {
        for value in vertex {
            push(&value.to_bits().to_le_bytes());
        }
    }
    for face in &mesh.faces {
        for index in face {
            push(&index.to_le_bytes());
        }
    }
    state
}
impl ObjectUvResult {
    pub fn matches_geometry(&self, mesh: &ObjectMesh) -> bool {
        self.report.geometry_fingerprint == object_geometry_fingerprint(mesh)
            && self.report.face_count == mesh.faces.len()
    }
    pub fn png(&self) -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        let [width, height] = self.report.atlas_size;
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer
            .write_image_data(&self.atlas_rgba)
            .map_err(|e| e.to_string())?;
        writer.finish().map_err(|e| e.to_string())?;
        Ok(bytes)
    }
}

/// Sample one adaptive chart without reading colors from a neighbouring island.
/// Coordinates are in atlas pixel space, with integer pixel centres. Transparent
/// samples remain transparent; RGB is weighted by alpha before interpolation.
pub fn sample_adaptive_chart_bilinear(
    atlas: &ObjectAdaptiveAtlas,
    chart_id: u32,
    pixel: [f32; 2],
) -> Result<[u8; 4], String> {
    let rect = *atlas
        .chart_rects
        .get(chart_id as usize)
        .ok_or("Unknown chart ID")?;
    let [width, height] = atlas.report.atlas_size;
    if !pixel.iter().all(|v| v.is_finite()) || width == 0 || height == 0 {
        return Err("Invalid atlas sampling coordinates".into());
    }
    let required = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("Atlas size overflow")?;
    if atlas.atlas_rgba.len() != required {
        return Err("Atlas RGBA size mismatch".into());
    }
    let [rx, ry, rw, rh] = rect;
    if rw == 0
        || rh == 0
        || rx.checked_add(rw).is_none_or(|x| x > width)
        || ry.checked_add(rh).is_none_or(|y| y > height)
    {
        return Err("Invalid chart rectangle".into());
    }
    let x = pixel[0].clamp(rx as f32, (rx + rw - 1) as f32);
    let y = pixel[1].clamp(ry as f32, (ry + rh - 1) as f32);
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min((rx + rw - 1) as usize);
    let y1 = (y0 + 1).min((ry + rh - 1) as usize);
    let fx = x - x0 as f32;
    let fy = y - y0 as f32;
    let mut premul = [0.0f32; 3];
    let mut alpha = 0.0f32;
    for (sx, sy, weight) in [
        (x0, y0, (1.0 - fx) * (1.0 - fy)),
        (x1, y0, fx * (1.0 - fy)),
        (x0, y1, (1.0 - fx) * fy),
        (x1, y1, fx * fy),
    ] {
        let offset = (sy * width as usize + sx) * 4;
        let a = atlas.atlas_rgba[offset + 3] as f32 / 255.0;
        alpha += weight * a;
        for channel in 0..3 {
            premul[channel] += weight * a * atlas.atlas_rgba[offset + channel] as f32;
        }
    }
    if alpha <= 0.0 {
        return Ok([0, 0, 0, 0]);
    }
    Ok([
        (premul[0] / alpha).round().clamp(0.0, 255.0) as u8,
        (premul[1] / alpha).round().clamp(0.0, 255.0) as u8,
        (premul[2] / alpha).round().clamp(0.0, 255.0) as u8,
        (alpha * 255.0).round().clamp(0.0, 255.0) as u8,
    ])
}

/// Virtual chart-local mip texel. No whole-atlas mip buffer is allocated, so a
/// texel shared by two charts is computed independently for each requested ID.
fn chart_mip_texel(
    atlas: &ObjectAdaptiveAtlas,
    chart_id: u32,
    level: u32,
    mx: i64,
    my: i64,
) -> Result<[f32; 4], String> {
    let [rx, ry, rw, rh] = *atlas
        .chart_rects
        .get(chart_id as usize)
        .ok_or("Unknown chart ID")?;
    let [width, height] = atlas.report.atlas_size;
    if rw == 0
        || rh == 0
        || rx.checked_add(rw).is_none_or(|v| v > width)
        || ry.checked_add(rh).is_none_or(|v| v > height)
    {
        return Err("Invalid chart rectangle".into());
    }
    if level > 8 {
        return Err("Requested mip level exceeds bounded chart sampler".into());
    }
    let stride = 1i64 << level;
    let x0 = (mx * stride).max(rx as i64);
    let y0 = (my * stride).max(ry as i64);
    let x1 = ((mx + 1) * stride).min((rx + rw) as i64);
    let y1 = ((my + 1) * stride).min((ry + rh) as i64);
    if x0 >= x1 || y0 >= y1 {
        return Ok([0.; 4]);
    }
    let mut rgba = [0.0f32; 4];
    for y in y0..y1 {
        for x in x0..x1 {
            let offset = ((y as usize) * width as usize + x as usize) * 4;
            let alpha = atlas.atlas_rgba[offset + 3] as f32 / 255.0;
            rgba[3] += alpha;
            for c in 0..3 {
                rgba[c] += alpha * atlas.atlas_rgba[offset + c] as f32;
            }
        }
    }
    let area = (stride * stride) as f32;
    for value in &mut rgba {
        *value /= area;
    }
    // Chart clipping also applies to a partially occupied block; unobserved
    // pixels outside the chart contribute transparent coverage.
    debug_assert!(width > 0 && height > 0);
    Ok(rgba)
}

#[cfg(test)]
mod adaptive_chart_sampling_tests {
    use super::*;
    use crate::object_uv_charts::ObjectAdaptiveAtlasReport;
    #[test]
    fn trilinear_keeps_adjacent_chart_colors_separate() {
        let mut rgba = vec![0u8; 4 * 2 * 4];
        for y in 0..2 {
            for x in 0..4 {
                let at = (y * 4 + x) * 4;
                rgba[at..at + 4].copy_from_slice(if x < 2 {
                    &[255, 0, 0, 255]
                } else {
                    &[0, 255, 0, 255]
                });
            }
        }
        let atlas = ObjectAdaptiveAtlas {
            face_corner_uvs: vec![],
            face_chart_ids: vec![],
            chart_rects: vec![[0, 0, 2, 2], [2, 0, 2, 2]],
            texture_provenance: vec![1; 8],
            atlas_rgba: rgba,
            report: ObjectAdaptiveAtlasReport {
                geometry_fingerprint: 0,
                uv_fingerprint: 0,
                proposed_charts: 2,
                applied_charts: 2,
                chart_splits: 0,
                applied_seam_edges: 0,
                largest_chart_faces: 0,
                texels_per_world_unit: 1.,
                atlas_size: [4, 2],
                atlas_bytes: 32,
                packed_rect_pixels: 8,
                atlas_utilization: 1.,
                overlap_pairs_checked: 0,
                maximum_shape_stretch: 1.,
                preflight_bytes: 32,
                memory_budget_bytes: 1024,
            },
        };
        for lod in [0., 0.5, 1., 1.5] {
            let red = sample_adaptive_chart_trilinear(&atlas, 0, [1.5, 0.5], lod).unwrap();
            let green = sample_adaptive_chart_trilinear(&atlas, 1, [2.5, 0.5], lod).unwrap();
            assert_eq!(red[1], 0);
            assert_eq!(green[0], 0);
            assert!(red[3] > 0 && green[3] > 0);
            assert_eq!(
                red,
                sample_adaptive_chart_trilinear(&atlas, 0, [9.5, 0.5], lod).unwrap()
            );
        }
        let mut transparent = atlas;
        for y in 0..2 {
            for x in 0..2 {
                let offset = (y * 4 + x) * 4;
                transparent.atlas_rgba[offset..offset + 4].copy_from_slice(&[0, 0, 255, 0]);
            }
        }
        for lod in [0., 0.5, 1., 1.5] {
            let result = sample_adaptive_chart_trilinear(&transparent, 0, [0.5, 0.5], lod).unwrap();
            assert_eq!(result, [0, 0, 0, 0]);
            assert_eq!(
                sample_adaptive_chart_trilinear(&transparent, 1, [2.5, 0.5], lod).unwrap()[0],
                0
            );
        }
    }
}

fn chart_mip_bilinear(
    atlas: &ObjectAdaptiveAtlas,
    chart_id: u32,
    pixel: [f32; 2],
    level: u32,
) -> Result<[f32; 4], String> {
    let [rx, ry, rw, rh] = *atlas
        .chart_rects
        .get(chart_id as usize)
        .ok_or("Unknown chart ID")?;
    let scale = (1u32 << level) as f32;
    let x = (pixel[0].clamp(rx as f32, (rx + rw - 1) as f32) + 0.5) / scale - 0.5;
    let y = (pixel[1].clamp(ry as f32, (ry + rh - 1) as f32) + 0.5) / scale - 0.5;
    let x0 = x.floor() as i64;
    let y0 = y.floor() as i64;
    let fx = x - x0 as f32;
    let fy = y - y0 as f32;
    let mut out = [0.0f32; 4];
    for (sx, sy, weight) in [
        (x0, y0, (1.0 - fx) * (1.0 - fy)),
        (x0 + 1, y0, fx * (1.0 - fy)),
        (x0, y0 + 1, (1.0 - fx) * fy),
        (x0 + 1, y0 + 1, fx * fy),
    ] {
        let sample = chart_mip_texel(atlas, chart_id, level, sx, sy)?;
        for c in 0..4 {
            out[c] += sample[c] * weight;
        }
    }
    Ok(out)
}

/// CPU reference for chart-aware bilinear/trilinear sampling. The GLB sampler
/// cannot encode this chart ID; this function does not imply GLB compatibility.
pub fn sample_adaptive_chart_trilinear(
    atlas: &ObjectAdaptiveAtlas,
    chart_id: u32,
    pixel: [f32; 2],
    lod: f32,
) -> Result<[u8; 4], String> {
    if !pixel.iter().all(|v| v.is_finite()) || !lod.is_finite() || lod < 0.0 || lod > 8.0 {
        return Err("Invalid chart mip sampling coordinates or level".into());
    }
    let [width, height] = atlas.report.atlas_size;
    let required = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("Atlas size overflow")?;
    if atlas.atlas_rgba.len() != required {
        return Err("Atlas RGBA size mismatch".into());
    }
    let lower = lod.floor() as u32;
    let upper = (lower + 1).min(8);
    let a = chart_mip_bilinear(atlas, chart_id, pixel, lower)?;
    let b = if upper == lower {
        a
    } else {
        chart_mip_bilinear(atlas, chart_id, pixel, upper)?
    };
    let t = lod - lower as f32;
    let mixed = std::array::from_fn::<_, 4, _>(|c| a[c] * (1.0 - t) + b[c] * t);
    let alpha = mixed[3];
    if alpha <= 0.0 {
        return Ok([0, 0, 0, 0]);
    }
    Ok([
        (mixed[0] / alpha).round().clamp(0.0, 255.0) as u8,
        (mixed[1] / alpha).round().clamp(0.0, 255.0) as u8,
        (mixed[2] / alpha).round().clamp(0.0, 255.0) as u8,
        (alpha * 255.0).round().clamp(0.0, 255.0) as u8,
    ])
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    std::array::from_fn(|i| a[i] - b[i])
}
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn projection_uv(point: [f32; 3], projection: &ObjectProjection) -> [f32; 2] {
    let h = dot(point, projection.horizontal);
    let v = dot(point, projection.vertical);
    [
        (h - projection.horizontal_range[0])
            / (projection.horizontal_range[1] - projection.horizontal_range[0]),
        1.0 - (v - projection.vertical_range[0])
            / (projection.vertical_range[1] - projection.vertical_range[0]),
    ]
}
fn sample(view: &ObjectTextureView<'_>, uv: [f32; 2]) -> Option<[u8; 4]> {
    if !uv.iter().all(|x| x.is_finite() && (0.0..=1.0).contains(x)) {
        return None;
    }
    let x = ((view.width - 1) as f32 * uv[0]).round() as usize;
    let y = ((view.height - 1) as f32 * uv[1]).round() as usize;
    let start = (y * view.width as usize + x) * 4;
    let rgba: [u8; 4] = view.rgba[start..start + 4].try_into().ok()?;
    (rgba[3] > 0).then_some(rgba)
}
fn image_xy(point: [f32; 3], view: &ObjectTextureView<'_>) -> [f32; 2] {
    let uv = projection_uv(point, view.projection);
    [
        uv[0] * (view.width - 1) as f32,
        uv[1] * (view.height - 1) as f32,
    ]
}
fn barycentric(p: [f32; 2], a: [f32; 2], b: [f32; 2], c: [f32; 2]) -> Option<[f32; 3]> {
    let ab = [b[0] - a[0], b[1] - a[1]];
    let ac = [c[0] - a[0], c[1] - a[1]];
    let det = ab[0] * ac[1] - ab[1] * ac[0];
    if det.abs() < 1e-10 {
        return None;
    }
    let ap = [p[0] - a[0], p[1] - a[1]];
    let u = (ap[0] * ac[1] - ap[1] * ac[0]) / det;
    let v = (ab[0] * ap[1] - ab[1] * ap[0]) / det;
    let weights = [1.0 - u - v, u, v];
    weights.iter().all(|w| *w >= -1e-5).then_some(weights)
}
fn clip_near(points: [[f32; 3]; 3], near: f32) -> Vec<[f32; 3]> {
    let mut clipped = Vec::with_capacity(4);
    for edge in 0..3 {
        let a = points[edge];
        let b = points[(edge + 1) % 3];
        let inside_a = a[2] >= near;
        let inside_b = b[2] >= near;
        if inside_a {
            clipped.push(a);
        }
        if inside_a != inside_b {
            let t = (near - a[2]) / (b[2] - a[2]);
            clipped.push(std::array::from_fn(|axis| {
                a[axis] + t * (b[axis] - a[axis])
            }));
        }
    }
    clipped
}
fn perspective_xy(point: [f32; 3], camera: &ObjectPerspectiveCamera) -> [f32; 2] {
    [
        camera.focal[0] * point[0] / point[2] + camera.principal[0],
        camera.focal[1] * point[1] / point[2] + camera.principal[1],
    ]
}
fn perspective_depth(
    mesh: &ObjectMesh,
    view: &ObjectPerspectiveTextureView<'_>,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<f32>, String> {
    let stride = view.width as usize * 2;
    let mut depth = vec![f32::NEG_INFINITY; stride * view.height as usize * 2];
    for (face_index, face) in mesh.faces.iter().enumerate() {
        if face_index % 256 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let world = face.map(|index| mesh.vertices[index as usize]);
        let normal = cross(sub(world[1], world[0]), sub(world[2], world[0]));
        let center =
            std::array::from_fn(|axis| (world[0][axis] + world[1][axis] + world[2][axis]) / 3.0);
        if dot(normal, sub(view.camera.origin, center)) <= 0.0 {
            continue;
        }
        let camera = world.map(|point| view.camera.camera_point(point));
        let clipped = clip_near(camera, view.camera.near);
        for triangle in 1..clipped.len().saturating_sub(1) {
            let p = [clipped[0], clipped[triangle], clipped[triangle + 1]];
            let xy = p.map(|point| perspective_xy(point, &view.camera));
            let min_x = xy
                .iter()
                .map(|v| v[0])
                .fold(f32::INFINITY, f32::min)
                .mul_add(2.0, 0.5)
                .floor()
                .max(0.0) as u32;
            let min_y = xy
                .iter()
                .map(|v| v[1])
                .fold(f32::INFINITY, f32::min)
                .mul_add(2.0, 0.5)
                .floor()
                .max(0.0) as u32;
            let max_x = xy
                .iter()
                .map(|v| v[0])
                .fold(f32::NEG_INFINITY, f32::max)
                .mul_add(2.0, 0.5)
                .ceil()
                .min((stride - 1) as f32)
                .max(-1.0) as i32;
            let max_y = xy
                .iter()
                .map(|v| v[1])
                .fold(f32::NEG_INFINITY, f32::max)
                .mul_add(2.0, 0.5)
                .ceil()
                .min((view.height as usize * 2 - 1) as f32)
                .max(-1.0) as i32;
            if max_x < min_x as i32 || max_y < min_y as i32 {
                continue;
            }
            for y in min_y..=max_y as u32 {
                if y % 32 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                    return Err("Object UV processing cancelled".into());
                }
                for x in min_x..=max_x as u32 {
                    let point = [(x as f32 - 0.5) / 2.0, (y as f32 - 0.5) / 2.0];
                    if let Some(w) = barycentric(point, xy[0], xy[1], xy[2]) {
                        let inverse_depth = w[0] / p[0][2] + w[1] / p[1][2] + w[2] / p[2][2];
                        let index = y as usize * stride + x as usize;
                        depth[index] = depth[index].max(inverse_depth);
                    }
                }
            }
        }
    }
    Ok(depth)
}
fn visibility_depth(
    mesh: &ObjectMesh,
    view: &ObjectTextureView<'_>,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<f32>, String> {
    const SUBPIXEL: usize = 2;
    let stride = view.width as usize * SUBPIXEL;
    let mut depth = vec![f32::NEG_INFINITY; stride * view.height as usize * SUBPIXEL];
    for (face_index, face) in mesh.faces.iter().enumerate() {
        if face_index % 256 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let points = face.map(|i| mesh.vertices[i as usize]);
        let normal = cross(sub(points[1], points[0]), sub(points[2], points[0]));
        if dot(normal, view.projection.outward) <= 0.0 {
            continue;
        }
        let image = points.map(|p| image_xy(p, view));
        let near = [
            image
                .iter()
                .map(|p| p[0])
                .fold(f32::INFINITY, f32::min)
                .mul_add(2.0, 0.5)
                .floor()
                .max(0.0) as u32,
            image
                .iter()
                .map(|p| p[1])
                .fold(f32::INFINITY, f32::min)
                .mul_add(2.0, 0.5)
                .floor()
                .max(0.0) as u32,
        ];
        let far = [
            image
                .iter()
                .map(|p| p[0])
                .fold(f32::NEG_INFINITY, f32::max)
                .mul_add(2.0, 0.5)
                .ceil()
                .min((stride - 1) as f32)
                .max(-1.0) as i32,
            image
                .iter()
                .map(|p| p[1])
                .fold(f32::NEG_INFINITY, f32::max)
                .mul_add(2.0, 0.5)
                .ceil()
                .min((view.height as usize * 2 - 1) as f32)
                .max(-1.0) as i32,
        ];
        if far[0] < near[0] as i32 || far[1] < near[1] as i32 {
            continue;
        }
        let z = points.map(|p| dot(p, view.projection.outward));
        for y in near[1]..=far[1] as u32 {
            if y % 32 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                return Err("Object UV processing cancelled".into());
            }
            for x in near[0]..=far[0] as u32 {
                let point = [(x as f32 - 0.5) / 2.0, (y as f32 - 0.5) / 2.0];
                if let Some(w) = barycentric(point, image[0], image[1], image[2]) {
                    let value = w[0] * z[0] + w[1] * z[1] + w[2] * z[2];
                    let index = y as usize * stride + x as usize;
                    depth[index] = depth[index].max(value);
                }
            }
        }
    }
    Ok(depth)
}
fn is_visible(point: [f32; 3], view: &ObjectTextureView<'_>, depth: &[f32]) -> bool {
    let xy = image_xy(point, view);
    if !xy.iter().all(|v| v.is_finite())
        || xy[0] < 0.0
        || xy[1] < 0.0
        || xy[0] > (view.width - 1) as f32
        || xy[1] > (view.height - 1) as f32
    {
        return false;
    }
    let x = (xy[0] * 2.0 + 0.5)
        .round()
        .clamp(0.0, (view.width as usize * 2 - 1) as f32) as usize;
    let y = (xy[1] * 2.0 + 0.5)
        .round()
        .clamp(0.0, (view.height as usize * 2 - 1) as f32) as usize;
    let front = depth[y * view.width as usize * 2 + x];
    front.is_finite() && (front - dot(point, view.projection.outward)) <= 1e-3
}
fn is_visible_quality(point: [f32; 3], view: &ObjectTextureView<'_>, depth: &[f32]) -> bool {
    let xy = image_xy(point, view);
    if !xy.iter().all(|v| v.is_finite())
        || xy[0] < 0.0
        || xy[1] < 0.0
        || xy[0] > (view.width - 1) as f32
        || xy[1] > (view.height - 1) as f32
    {
        return false;
    }
    let stride = view.width as usize * 2;
    let px = xy[0] * 2.0 + 0.5;
    let py = xy[1] * 2.0 + 0.5;
    let x0 = px.floor().clamp(0.0, (stride - 1) as f32) as usize;
    let y0 = py.floor().clamp(0.0, (view.height as usize * 2 - 1) as f32) as usize;
    let x1 = (x0 + 1).min(stride - 1);
    let y1 = (y0 + 1).min(view.height as usize * 2 - 1);
    let [a, b, c, d] = [
        depth[y0 * stride + x0],
        depth[y0 * stride + x1],
        depth[y1 * stride + x0],
        depth[y1 * stride + x1],
    ];
    // Only interpolate a locally planar depth patch. A discontinuity keeps
    // the conservative nearest-center test; no occlusion tolerance changes.
    if [a, b, c, d].iter().all(|v| v.is_finite()) && (a - b - c + d).abs() <= 1e-3 {
        let fx = px - x0 as f32;
        let fy = py - y0 as f32;
        let front = (a * (1.0 - fx) + b * fx) * (1.0 - fy) + (c * (1.0 - fx) + d * fx) * fy;
        return front - dot(point, view.projection.outward) <= 1e-3;
    }
    is_visible(point, view, depth)
}
pub fn generate_object_uv(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    config: ObjectUvConfig,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_with_cancel(mesh, views, config, None)
}
pub fn generate_object_uv_cancellable(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    config: ObjectUvConfig,
    cancel: &AtomicBool,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_with_cancel(mesh, views, config, Some(cancel))
}
/// Opt-in Quality path: sample the complete UV triangle at its own texel centers.
/// The established production UV entry points above retain their saved behavior.
pub fn generate_object_uv_quality_cancellable(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    config: ObjectUvConfig,
    cancel: &AtomicBool,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_impl(mesh, views, config, Some(cancel), true)
}
// A partially sampled per-face chart must not become a translucent, speckled
// surface. Complete each projected tile from samples on that same face;
// wholly unobserved faces continue to use the solid inferred material.
fn finish_quality_chart(
    atlas: &mut [u8], width: u32, origin: [u32; 2], tile: u32,
    ownership: &[Option<usize>], selected_view: usize,
) -> bool {
    let mut samples: Vec<(u32, u32, [u8; 4])> = Vec::new();
    for y in 1..tile {
        for x in 1..tile {
            if x + y > tile {
                continue;
            }
            let offset = (((origin[1] + y) * width + origin[0] + x) * 4) as usize;
            if ownership[(y * tile + x) as usize] == Some(selected_view) && atlas[offset + 3] > 0 {
                samples.push((x, y, atlas[offset..offset + 4].try_into().unwrap()));
            }
        }
    }
    if samples.is_empty() {
        return false;
    }
    // Extend edge colors into the one-pixel gutter so linear filtering cannot
    // mix in the transparent atlas background at a triangle boundary.
    for y in 0..tile {
        for x in 0..tile {
            let offset = (((origin[1] + y) * width + origin[0] + x) * 4) as usize;
            if ownership[(y * tile + x) as usize] != Some(selected_view) {
                let (_, _, color) = samples
                    .iter()
                    .min_by_key(|(sx, sy, _)| {
                        (*sx as i32 - x as i32).pow(2) + (*sy as i32 - y as i32).pow(2)
                    })
                    .unwrap();
                atlas[offset..offset + 4].copy_from_slice(color);
            }
            atlas[offset + 3] = 255;
        }
    }
    true
}
fn generate_object_uv_with_cancel(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    config: ObjectUvConfig,
    cancel: Option<&AtomicBool>,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_impl(mesh, views, config, cancel, false)
}
fn generate_object_uv_impl(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    config: ObjectUvConfig,
    cancel: Option<&AtomicBool>,
    aligned_texels: bool,
) -> Result<ObjectUvResult, String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
        return Err("Object UV processing cancelled".into());
    }
    mesh.validate()?;
    // A fixed world-area threshold rejects valid sub-voxel triangles from the
    // opt-in fractional field. Retain every topology check, then assess tiny
    // faces relative to their own edge lengths when only that threshold fails.
    let mut quality = validate_geometry(mesh);
    if !quality.valid && quality.degenerate_triangles > 0 {
        quality = validate_geometry_scale_aware(mesh);
    }
    if !quality.valid {
        return Err(format!("Invalid geometry for UV processing: {quality:?}"));
    }
    if !(4..=128).contains(&config.tile_size) {
        return Err("UV tile_size must be 4..128".into());
    }
    for view in views {
        let pixels = (view.width as usize)
            .checked_mul(view.height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or("Texture view dimensions overflow")?;
        if view.width == 0
            || view.height == 0
            || pixels != view.rgba.len()
            || !view.projection.outward.iter().all(|v| v.is_finite())
            || !view.projection.horizontal.iter().all(|v| v.is_finite())
            || !view.projection.vertical.iter().all(|v| v.is_finite())
            || !view
                .projection
                .horizontal_range
                .iter()
                .all(|v| v.is_finite())
            || !view.projection.vertical_range.iter().all(|v| v.is_finite())
            || dot(view.projection.outward, view.projection.outward) < 0.5
            || dot(view.projection.horizontal, view.projection.horizontal) < 0.5
            || dot(view.projection.vertical, view.projection.vertical) < 0.5
            || view.projection.horizontal_range[1] <= view.projection.horizontal_range[0]
            || view.projection.vertical_range[1] <= view.projection.vertical_range[0]
        {
            return Err("Invalid texture view dimensions, projection or RGBA buffer".into());
        }
    }
    let count = mesh.faces.len();
    if count > u32::MAX as usize {
        return Err("UV face ID exceeds u32 range".into());
    }
    let columns = (count as f64).sqrt().ceil() as u64;
    let rows = (count as u64).div_ceil(columns);
    let width = columns
        .checked_mul(config.tile_size as u64)
        .ok_or("UV atlas width overflow")?;
    let height = rows
        .checked_mul(config.tile_size as u64)
        .ok_or("UV atlas height overflow")?;
    let bytes = width
        .checked_mul(height)
        .and_then(|v| v.checked_mul(4))
        .ok_or("UV atlas allocation overflow")?;
    if width > u32::MAX as u64 || height > u32::MAX as u64 || bytes > usize::MAX as u64 {
        return Err(format!(
            "UV atlas needs {bytes} bytes; allocation size overflow"
        ));
    }
    let (width, height) = (width as u32, height as u32);
    let visibility_bytes = views
        .iter()
        .try_fold(0u64, |sum, view| {
            sum.checked_add(view.width as u64 * view.height as u64 * 16)
        })
        .ok_or("Visibility buffer size overflow")?;
    if bytes.checked_add(visibility_bytes).ok_or("UV memory estimate overflow")?
        > config.max_atlas_bytes {
        return Err(format!("Atlas and visibility buffers need {} bytes; UV memory budget is {} bytes",
            bytes + visibility_bytes, config.max_atlas_bytes));
    }
    let depth_buffers: Vec<_> = views
        .iter()
        .map(|view| visibility_depth(mesh, view, cancel))
        .collect::<Result<_, _>>()?;
    let mut atlas = vec![0u8; bytes as usize];
    let mut uvs = Vec::with_capacity(count);
    let mut islands = Vec::with_capacity(count);
    let mut projected = 0usize;
    let mut max_distortion = 0.0f32;
    let mut max_stretch = 0.0f32;
    let mut visible_texels = 0usize;
    let mut occluded_texels = 0usize;
    let mut visibility_missing_depth_texels = 0usize;
    let mut visibility_behind_surface_texels = 0usize;
    let mut visibility_outside_image_texels = 0usize;
    for (face_id, face) in mesh.faces.iter().enumerate() {
        if face_id % 256 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let points = face.map(|i| mesh.vertices[i as usize]);
        let normal = cross(sub(points[1], points[0]), sub(points[2], points[0]));
        let norm = dot(normal, normal).sqrt();
        let mut candidates = views
            .iter()
            .enumerate()
            .filter_map(|(i, view)| {
                let score = dot(normal, view.projection.outward) / norm;
                (score > 0.05).then_some((i, score))
            })
            .collect::<Vec<_>>();
        candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
        let tile_x = (face_id as u64 % columns) as u32;
        let tile_y = (face_id as u64 / columns) as u32;
        let origin = [tile_x * config.tile_size, tile_y * config.tile_size];
        let span = config.tile_size - 2;
        let corners = [
            [origin[0] + 1, origin[1] + 1],
            [origin[0] + 1 + span, origin[1] + 1],
            [origin[0] + 1, origin[1] + 1 + span],
        ];
        uvs.push(corners.map(|p| {
            [
                (p[0] as f32 + 0.5) / width as f32,
                1.0 - (p[1] as f32 + 0.5) / height as f32,
            ]
        }));
        let uv_area = (span as f32 * span as f32) / (2.0 * width as f32 * height as f32);
        let area_distortion = uv_area / (norm * 0.5);
        max_distortion = max_distortion.max(area_distortion);
        let edge_u = sub(points[1], points[0]);
        let edge_v = sub(points[2], points[0]);
        let du = span as f64 / width as f64;
        let dv = span as f64 / height as f64;
        let gram_a = dot(edge_u, edge_u) as f64 / (du * du);
        let gram_b = dot(edge_u, edge_v) as f64 / (du * dv);
        let gram_c = dot(edge_v, edge_v) as f64 / (dv * dv);
        let discriminant = ((gram_a - gram_c).powi(2) + 4.0 * gram_b * gram_b).sqrt();
        let eigen_max = (gram_a + gram_c + discriminant) / 2.0;
        let normal2 = norm as f64 * norm as f64;
        let determinant = normal2 / (du * du * dv * dv);
        let shape_stretch_ratio = if determinant > 0.0 {
            (eigen_max * eigen_max / determinant).sqrt() as f32
        } else {
            return Err("Degenerate 3D face reached UV atlas".into());
        };
        max_stretch = max_stretch.max(shape_stretch_ratio);
        let mut baked = false;
        let mut source_view_id = None;
        let mut ownership = if aligned_texels {
            vec![None; (config.tile_size * config.tile_size) as usize]
        } else { Vec::new() };
        let mut view_samples = vec![0usize; views.len()];
        if !candidates.is_empty() {
            for local_y in 1..if aligned_texels {
                config.tile_size
            } else {
                config.tile_size - 1
            } {
                if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                    return Err("Object UV processing cancelled".into());
                }
                for local_x in 1..if aligned_texels {
                    config.tile_size
                } else {
                    config.tile_size - 1
                } {
                    if local_x + local_y > config.tile_size {
                        continue;
                    }
                    let a = (local_x - if aligned_texels { 1 } else { 0 }) as f32 / span as f32;
                    let b = (local_y - if aligned_texels { 1 } else { 0 }) as f32 / span as f32;
                    let point = std::array::from_fn(|axis| {
                        points[0][axis] * (1.0 - a - b) + points[1][axis] * a + points[2][axis] * b
                    });
                    let mut selected = None;
                    for &(index, _) in &candidates {
                        let view = &views[index];
                        let Some(color) = sample(view, projection_uv(point, view.projection))
                        else {
                            continue;
                        };
                        let visible = if aligned_texels {
                            is_visible_quality(point, view, &depth_buffers[index])
                        } else {
                            is_visible(point, view, &depth_buffers[index])
                        };
                        if visible {
                            selected = Some((index, color));
                            break;
                        }
                    }
                    if let Some((index, color)) = selected {
                        let x = origin[0] + local_x;
                        let y = origin[1] + local_y;
                        let offset = ((y * width + x) * 4) as usize;
                        atlas[offset..offset + 4].copy_from_slice(&color);
                        if aligned_texels {
                            ownership[(local_y * config.tile_size + local_x) as usize] = Some(index);
                            view_samples[index] += 1;
                        }
                        baked = true;
                        visible_texels += 1;
                        source_view_id = Some(views[index].id.to_owned());
                    } else {
                        occluded_texels += 1;
                        for &(index, _) in &candidates {
                            let view = &views[index];
                            let xy = image_xy(point, view);
                            if !xy.iter().all(|v| v.is_finite())
                                || xy[0] < 0.0
                                || xy[1] < 0.0
                                || xy[0] > (view.width - 1) as f32
                                || xy[1] > (view.height - 1) as f32
                            {
                                visibility_outside_image_texels += 1;
                                continue;
                            }
                            let x = (xy[0] * 2.0 + 0.5)
                                .round()
                                .clamp(0.0, (view.width as usize * 2 - 1) as f32)
                                as usize;
                            let y = (xy[1] * 2.0 + 0.5)
                                .round()
                                .clamp(0.0, (view.height as usize * 2 - 1) as f32)
                                as usize;
                            if depth_buffers[index][y * view.width as usize * 2 + x].is_finite() {
                                visibility_behind_surface_texels += 1;
                            } else {
                                visibility_missing_depth_texels += 1;
                            }
                            break;
                        }
                    }
                }
            }
        }
        if baked && aligned_texels {
            let selected = view_samples.iter().enumerate().max_by_key(|(i, count)| (*count, std::cmp::Reverse(*i)))
                .filter(|(_, count)| **count > 0).map(|(i, _)| i);
            if let Some(index) = selected {
                baked = finish_quality_chart(&mut atlas, width, origin, config.tile_size, &ownership, index);
                source_view_id = baked.then(|| views[index].id.to_owned());
            } else {
                baked = false;
                source_view_id = None;
            }
        }
        if baked {
            projected += 1;
        }
        islands.push(ObjectUvIsland {
            face_id: face_id as u32,
            tile_xy: [tile_x, tile_y],
            source_view_id: if baked { source_view_id } else { None },
            texture_evidence: if baked {
                TextureEvidence::Projected
            } else {
                TextureEvidence::Unobserved
            },
            geometry_evidence: mesh.evidence[face_id],
            uv_area,
            area_distortion,
            shape_stretch_ratio,
        });
    }
    Ok(ObjectUvResult{face_corner_uvs:uvs,islands,atlas_rgba:atlas,
        report:ObjectUvReport{geometry_fingerprint:object_geometry_fingerprint(mesh),face_count:count,
            atlas_size:[width,height],atlas_bytes:bytes,projected_faces:projected,
            unobserved_faces:count-projected,seam_edges:count*3/2,overlap_cells:0,
            degenerate_uv_faces:0,maximum_area_distortion:max_distortion,
            maximum_shape_stretch_ratio:max_stretch,visibility_buffer_bytes:visibility_bytes,
            visible_texels,occluded_texels,
            visibility_missing_depth_texels,
            visibility_behind_surface_texels,
            visibility_outside_image_texels,
            limitations:vec!["One triangle per island is a bounded-overlap baseline, not optimized seams or distortion.".into(),
                "Projected color passes orthographic depth testing but remains dependent on camera calibration and source-image correspondence.".into(),
                "Unobserved atlas texels remain transparent; no color is invented.".into()]}})
}

/// Bake one calibrated perspective source into the same topology-independent UV atlas.
/// The source alpha is the local object mask; zero-alpha pixels are never observed.
pub fn generate_object_uv_perspective(
    mesh: &ObjectMesh,
    view: &ObjectPerspectiveTextureView<'_>,
    config: ObjectUvConfig,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_perspective_with_cancel(mesh, view, config, None)
}
pub fn generate_object_uv_perspective_cancellable(
    mesh: &ObjectMesh,
    view: &ObjectPerspectiveTextureView<'_>,
    config: ObjectUvConfig,
    cancel: &AtomicBool,
) -> Result<ObjectUvResult, String> {
    generate_object_uv_perspective_with_cancel(mesh, view, config, Some(cancel))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectAdaptiveBakeReport {
    pub source_view_id: String,
    pub projected_faces: usize,
    pub visible_texels: usize,
    pub occluded_candidates: usize,
    pub padding_texels: usize,
    pub transparent_texels: usize,
    pub visibility_buffer_bytes: u64,
    pub bake_preflight_bytes: u64,
    pub texture_evidence: TextureEvidence,
    pub rgba_fingerprint: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectAdaptiveSeamReport {
    pub compared_direct_pairs: u64,
    pub color_mismatch_pairs: u64,
    pub eligible_pairs: u64,
    pub corrected_pairs: u64,
    pub skipped_alpha: u64,
    pub skipped_visibility: u64,
    pub skipped_conflict: u64,
    pub modified_direct_texels: u64,
    pub refreshed_padding_texels: u64,
    pub visibility_rejection_examples: Vec<([u32; 2], [f32; 2], f32, f32)>,
    pub exact_visibility_fallbacks: u32,
    pub exact_visibility_accepted: u32,
    pub dependency_groups: u32,
    pub rejected_dependency_groups: u32,
}

#[derive(Clone, Copy)]
struct EdgeDependency {
    targets: [usize; 2],
    footprints: [[usize; 4]; 2],
    weights: [[f32; 4]; 2],
}
fn edge_color(
    atlas: &ObjectAdaptiveAtlas,
    index: usize,
    changes: &BTreeMap<usize, [u8; 4]>,
) -> [u8; 4] {
    changes.get(&index).copied().unwrap_or_else(|| {
        atlas.atlas_rgba[index * 4..index * 4 + 4]
            .try_into()
            .unwrap()
    })
}
fn edge_mismatch(
    atlas: &ObjectAdaptiveAtlas,
    edge: &EdgeDependency,
    changes: &BTreeMap<usize, [u8; 4]>,
) -> bool {
    let a = edge_color(atlas, edge.targets[0], changes);
    let b = edge_color(atlas, edge.targets[1], changes);
    (0..3).any(|c| a[c].abs_diff(b[c]) > 8)
}
fn edge_bilinear_color(
    atlas: &ObjectAdaptiveAtlas,
    edge: &EdgeDependency,
    side: usize,
    changes: &BTreeMap<usize, [u8; 4]>,
) -> [f32; 4] {
    let mut premul = [0.0f32; 4];
    for j in 0..4 {
        let rgba = edge_color(atlas, edge.footprints[side][j], changes);
        let alpha = rgba[3] as f32 / 255.0 * edge.weights[side][j];
        premul[3] += alpha;
        for c in 0..3 {
            premul[c] += rgba[c] as f32 * alpha;
        }
    }
    if premul[3] > 0.0 {
        for c in 0..3 {
            premul[c] /= premul[3];
        }
    }
    premul
}
fn edge_bilinear_delta(
    atlas: &ObjectAdaptiveAtlas,
    edge: &EdgeDependency,
    changes: &BTreeMap<usize, [u8; 4]>,
) -> f32 {
    let a = edge_bilinear_color(atlas, edge, 0, changes);
    let b = edge_bilinear_color(atlas, edge, 1, changes);
    (0..3).map(|c| (a[c] - b[c]).abs()).fold(0.0, f32::max)
}

fn exact_perspective_front_inverse_depth(
    mesh: &ObjectMesh,
    view: &ObjectPerspectiveTextureView<'_>,
    xy: [f32; 2],
    cancel: Option<&AtomicBool>,
) -> Result<Option<f32>, String> {
    let mut nearest = f32::NEG_INFINITY;
    for (face_index, face) in mesh.faces.iter().enumerate() {
        if face_index % 1024 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let world = face.map(|i| mesh.vertices[i as usize]);
        let normal = cross(sub(world[1], world[0]), sub(world[2], world[0]));
        let center = std::array::from_fn(|i| (world[0][i] + world[1][i] + world[2][i]) / 3.0);
        if dot(normal, sub(view.camera.origin, center)) <= 0.0 {
            continue;
        }
        let camera = world.map(|point| view.camera.camera_point(point));
        let clipped = clip_near(camera, view.camera.near);
        for triangle in 1..clipped.len().saturating_sub(1) {
            let p = [clipped[0], clipped[triangle], clipped[triangle + 1]];
            let projected = p.map(|point| perspective_xy(point, &view.camera));
            if let Some(w) = barycentric(xy, projected[0], projected[1], projected[2]) {
                nearest = nearest.max(w[0] / p[0][2] + w[1] / p[1][2] + w[2] / p[2][2]);
            }
        }
    }
    Ok(nearest.is_finite().then_some(nearest))
}

/// Experimental, local seam repair. Each corresponding edge midpoint chooses
/// one source pixel from the same calibrated world point. Only directly baked
/// texels may be changed; source alpha and 2x depth visibility are checked.
/// The accepted bake is unchanged unless the caller explicitly invokes this.
pub fn reconcile_adaptive_chart_edges(
    mesh: &ObjectMesh,
    atlas: &mut ObjectAdaptiveAtlas,
    edges: &[ObjectUvEdge],
    view: &ObjectPerspectiveTextureView<'_>,
    padding: u32,
    cancel: Option<&AtomicBool>,
) -> Result<ObjectAdaptiveSeamReport, String> {
    if !atlas.matches_mesh_and_uv(mesh) {
        return Err("Adaptive seam geometry or UV fingerprint mismatch".into());
    }
    view.camera.validate()?;
    let source_len = (view.width as usize)
        .checked_mul(view.height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("Seam source size overflow")?;
    if view.width == 0 || view.height == 0 || view.rgba.len() != source_len {
        return Err("Invalid seam source RGBA buffer".into());
    }
    let [width, height] = atlas.report.atlas_size;
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or("Seam atlas size overflow")?;
    let atlas_bytes = pixels.checked_mul(4).ok_or("Seam RGBA size overflow")?;
    if atlas.atlas_rgba.len() != atlas_bytes || atlas.texture_provenance.len() != pixels {
        return Err("Invalid seam atlas buffers".into());
    }
    let depth = perspective_depth(mesh, view, cancel)?;
    let mut report = ObjectAdaptiveSeamReport {
        compared_direct_pairs: 0,
        color_mismatch_pairs: 0,
        eligible_pairs: 0,
        corrected_pairs: 0,
        skipped_alpha: 0,
        skipped_visibility: 0,
        skipped_conflict: 0,
        modified_direct_texels: 0,
        refreshed_padding_texels: 0,
        visibility_rejection_examples: Vec::new(),
        exact_visibility_fallbacks: 0,
        exact_visibility_accepted: 0,
        dependency_groups: 0,
        rejected_dependency_groups: 0,
    };
    let mut proposals = Vec::<(usize, usize, [u8; 4], usize, usize)>::new();
    let mut desired = BTreeMap::<usize, Option<[u8; 4]>>::new();
    let mut dependencies = Vec::<EdgeDependency>::new();
    for (index, edge) in edges.iter().enumerate() {
        if index % 1024 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        if edge.face_count != 2 {
            continue;
        }
        let [a, b] = edge.faces.map(|f| f as usize);
        if a >= mesh.faces.len() || b >= mesh.faces.len() {
            return Err("Invalid seam face index".into());
        }
        let ca = atlas.face_chart_ids[a] as usize;
        let cb = atlas.face_chart_ids[b] as usize;
        if ca == cb {
            continue;
        }
        let mut targets = [0usize; 2];
        let mut footprints = [[0usize; 4]; 2];
        let mut weights = [[0.0f32; 4]; 2];
        let mut valid = true;
        for (side, face_id) in [a, b].into_iter().enumerate() {
            let mut uv = [[0.0f32; 2]; 2];
            for (j, &vertex) in edge.vertices.iter().enumerate() {
                let Some(corner) = mesh.faces[face_id].iter().position(|v| *v == vertex) else {
                    return Err("Seam edge vertex is absent from face".into());
                };
                uv[j] = atlas.face_corner_uvs[face_id][corner];
            }
            let fx = (uv[0][0] + uv[1][0]) * 0.5 * width as f32;
            let fy = (1.0 - (uv[0][1] + uv[1][1]) * 0.5) * height as f32;
            let x = fx.round() as i64;
            let y = fy.round() as i64;
            if x < 0 || y < 0 || x >= width as i64 || y >= height as i64 {
                valid = false;
                break;
            }
            let [rx, ry, rw, rh] = atlas.chart_rects[[ca, cb][side]];
            if x < rx as i64 || x >= (rx + rw) as i64 || y < ry as i64 || y >= (ry + rh) as i64 {
                valid = false;
                break;
            }
            let target = y as usize * width as usize + x as usize;
            if atlas.texture_provenance[target] != 1 {
                valid = false;
                break;
            }
            targets[side] = target;
            let cx = fx.clamp(rx as f32, (rx + rw - 1) as f32);
            let cy = fy.clamp(ry as f32, (ry + rh - 1) as f32);
            let bx = cx.floor() as usize;
            let by = cy.floor() as usize;
            let x1 = (bx + 1).min((rx + rw - 1) as usize);
            let y1 = (by + 1).min((ry + rh - 1) as usize);
            footprints[side] = [
                by * width as usize + bx,
                by * width as usize + x1,
                y1 * width as usize + bx,
                y1 * width as usize + x1,
            ];
            let tx = cx.fract();
            let ty = cy.fract();
            weights[side] = [
                (1.0 - tx) * (1.0 - ty),
                tx * (1.0 - ty),
                (1.0 - tx) * ty,
                tx * ty,
            ];
        }
        if !valid {
            continue;
        }
        dependencies.push(EdgeDependency {
            targets,
            footprints,
            weights,
        });
        report.compared_direct_pairs += 1;
        let left = &atlas.atlas_rgba[targets[0] * 4..targets[0] * 4 + 4];
        let right = &atlas.atlas_rgba[targets[1] * 4..targets[1] * 4 + 4];
        if !(0..3).any(|c| left[c].abs_diff(right[c]) > 8) {
            continue;
        }
        report.color_mismatch_pairs += 1;
        if edge
            .vertices
            .iter()
            .any(|&v| v as usize >= mesh.vertices.len())
        {
            return Err("Invalid seam vertex index".into());
        }
        let p = edge.vertices.map(|v| mesh.vertices[v as usize]);
        let world = std::array::from_fn(|i| (p[0][i] + p[1][i]) * 0.5);
        let Some([sx, sy, z]) = view.camera.project(world) else {
            report.skipped_visibility += 1;
            continue;
        };
        if sx < 0.0 || sy < 0.0 || sx > (view.width - 1) as f32 || sy > (view.height - 1) as f32 {
            report.skipped_visibility += 1;
            continue;
        }
        let source_x = sx.round() as usize;
        let source_y = sy.round() as usize;
        let offset = (source_y * view.width as usize + source_x) * 4;
        let color: [u8; 4] = view.rgba[offset..offset + 4].try_into().unwrap();
        if color[3] == 0 {
            report.skipped_alpha += 1;
            continue;
        }
        let dx = (sx * 2.0 + 0.5)
            .round()
            .clamp(0.0, (view.width * 2 - 1) as f32) as usize;
        let dy = (sy * 2.0 + 0.5)
            .round()
            .clamp(0.0, (view.height * 2 - 1) as f32) as usize;
        let nearest = depth[dy * view.width as usize * 2 + dx];
        if !nearest.is_finite() || nearest - 1.0 / z > 1e-3 {
            // The 2x buffer samples a nearby point. Resolve a bounded number
            // of borderline cases at the actual source coordinate, with a
            // stricter numerical comparison than the buffer's 0.001 guard.
            let exact = if report.exact_visibility_fallbacks < 32 {
                report.exact_visibility_fallbacks += 1;
                exact_perspective_front_inverse_depth(mesh, view, [sx, sy], cancel)?
            } else {
                None
            };
            if exact.is_some_and(|front| front - 1.0 / z <= 1e-5) {
                report.exact_visibility_accepted += 1;
            } else {
                if report.visibility_rejection_examples.len() < 8 {
                    report.visibility_rejection_examples.push((
                        edge.faces,
                        [sx, sy],
                        1.0 / z,
                        nearest,
                    ));
                }
                report.skipped_visibility += 1;
                continue;
            }
        }
        report.eligible_pairs += 1;
        for &target in &targets {
            desired
                .entry(target)
                .and_modify(|old| {
                    if old.is_some_and(|previous| previous != color) {
                        *old = None;
                    }
                })
                .or_insert(Some(color));
        }
        proposals.push((targets[0], targets[1], color, ca, cb));
    }
    // Reverse map only texels touched by a proposal. All directly sampled
    // seams, including previously matching ones, contribute dependencies.
    let proposed: std::collections::BTreeSet<usize> = proposals
        .iter()
        .flat_map(|(a, b, _, _, _)| [*a, *b])
        .collect();
    let mut reverse = BTreeMap::<usize, Vec<usize>>::new();
    for (index, dependency) in dependencies.iter().enumerate() {
        for target in dependency.footprints.iter().flatten() {
            if proposed.contains(target) {
                reverse.entry(*target).or_default().push(index);
            }
        }
    }
    // Connect proposals that touch a common directly sampled seam footprint.
    let mut parent: Vec<usize> = (0..proposals.len()).collect();
    let mut owner = BTreeMap::<usize, usize>::new();
    for (index, (a, b, _, _, _)) in proposals.iter().enumerate() {
        for target in [*a, *b] {
            for &dependent in reverse.get(&target).into_iter().flatten() {
                for neighbor in dependencies[dependent].footprints.iter().flatten() {
                    if let Some(&other) = owner.get(neighbor) {
                        let mut x = index;
                        while parent[x] != x {
                            x = parent[x];
                        }
                        let mut y = other;
                        while parent[y] != y {
                            y = parent[y];
                        }
                        if x != y {
                            parent[x.max(y)] = x.min(y);
                        }
                    }
                }
            }
            owner.insert(target, index);
        }
    }
    let mut groups = BTreeMap::<usize, Vec<usize>>::new();
    for index in 0..proposals.len() {
        let mut root = index;
        while parent[root] != root {
            root = parent[root];
        }
        groups.entry(root).or_default().push(index);
    }
    let mut affected = std::collections::BTreeSet::new();
    for group in groups.values() {
        report.dependency_groups += 1;
        let mut changes = BTreeMap::<usize, [u8; 4]>::new();
        let mut charts = std::collections::BTreeSet::new();
        let mut valid = true;
        for &index in group {
            let (left, right, color, ca, cb) = proposals[index];
            if desired.get(&left) != Some(&Some(color)) || desired.get(&right) != Some(&Some(color))
            {
                valid = false;
                break;
            }
            changes.insert(left, color);
            changes.insert(right, color);
            charts.insert(ca);
            charts.insert(cb);
        }
        let mut impacted = std::collections::BTreeSet::new();
        for target in changes.keys() {
            impacted.extend(reverse.get(target).into_iter().flatten().copied());
        }
        if valid {
            for index in impacted {
                let edge = &dependencies[index];
                let before = edge_bilinear_delta(atlas, edge, &BTreeMap::new());
                let after = edge_bilinear_delta(atlas, edge, &changes);
                if (!edge_mismatch(atlas, edge, &BTreeMap::new())
                    && edge_mismatch(atlas, edge, &changes))
                    || (before <= 8.0 && after > 8.0)
                {
                    valid = false;
                    break;
                }
            }
        }
        if !valid {
            report.rejected_dependency_groups += 1;
            report.skipped_conflict += group.len() as u64;
            continue;
        }
        for (target, color) in changes {
            let dst = &mut atlas.atlas_rgba[target * 4..target * 4 + 4];
            if dst != color {
                dst.copy_from_slice(&color);
                report.modified_direct_texels += 1;
            }
        }
        affected.extend(charts);
        report.corrected_pairs += group.len() as u64;
    }
    for chart in affected {
        let [rx, ry, rw, rh] = atlas.chart_rects[chart];
        if rw <= padding * 2 + 2 || rh <= padding * 2 + 2 {
            return Err("Invalid seam padding".into());
        }
        let min_x = rx + padding + 1;
        let max_x = rx + rw - padding - 2;
        let min_y = ry + padding + 1;
        let max_y = ry + rh - padding - 2;
        for y in ry..ry + rh {
            for x in rx..rx + rw {
                if x >= min_x && x <= max_x && y >= min_y && y <= max_y {
                    continue;
                }
                let target = y as usize * width as usize + x as usize;
                if atlas.texture_provenance[target] != 2 {
                    continue;
                }
                let sx = x.clamp(min_x, max_x);
                let sy = y.clamp(min_y, max_y);
                let source = sy as usize * width as usize + sx as usize;
                if atlas.texture_provenance[source] != 1 {
                    continue;
                }
                let color: [u8; 4] = atlas.atlas_rgba[source * 4..source * 4 + 4]
                    .try_into()
                    .unwrap();
                if atlas.atlas_rgba[target * 4..target * 4 + 4] != color {
                    atlas.atlas_rgba[target * 4..target * 4 + 4].copy_from_slice(&color);
                    report.refreshed_padding_texels += 1;
                }
            }
        }
    }
    Ok(report)
}

/// Bake one calibrated synthetic or user-supplied view into accepted adaptive
/// chart coordinates. Transparent texels remain unobserved; padding is filled
/// only from observed texels inside the same chart rectangle.
pub fn bake_adaptive_chart_perspective(
    mesh: &ObjectMesh,
    atlas: &mut ObjectAdaptiveAtlas,
    view: &ObjectPerspectiveTextureView<'_>,
    padding: u32,
    cancel: Option<&AtomicBool>,
) -> Result<ObjectAdaptiveBakeReport, String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
        return Err("Object UV processing cancelled".into());
    }
    if !atlas.matches_mesh_and_uv(mesh)
        || atlas.chart_rects.len() != atlas.report.applied_charts as usize
    {
        return Err("Adaptive atlas geometry or UV fingerprint mismatch".into());
    }
    view.camera.validate()?;
    let source_bytes = (view.width as usize)
        .checked_mul(view.height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("Source RGBA dimensions overflow")?;
    if view.width == 0 || view.height == 0 || view.rgba.len() != source_bytes {
        return Err("Invalid source RGBA buffer".into());
    }
    let [width, height] = atlas.report.atlas_size;
    let bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("Adaptive atlas dimensions overflow")?;
    if atlas.atlas_rgba.len() != bytes || atlas.texture_provenance.len() != bytes / 4 {
        return Err("Adaptive atlas buffer length mismatch".into());
    }
    let visibility_bytes = (view.width as u64)
        .checked_mul(view.height as u64)
        .and_then(|pixels| pixels.checked_mul(16))
        .ok_or("Visibility memory overflow")?;
    let requested = atlas
        .report
        .preflight_bytes
        .checked_add(visibility_bytes)
        .and_then(|v| v.checked_add(source_bytes as u64))
        .ok_or("Adaptive bake memory estimate overflow")?;
    let depth = perspective_depth(mesh, view, cancel)?;
    let mut baked_rgba = vec![0u8; bytes];
    let mut provenance = vec![0u8; bytes / 4];
    let mut visible = 0usize;
    let mut occluded = 0usize;
    let mut projected = 0usize;
    for (face_id, face) in mesh.faces.iter().enumerate() {
        if face_id % 256 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let world = face.map(|i| mesh.vertices[i as usize]);
        let normal = cross(sub(world[1], world[0]), sub(world[2], world[0]));
        let center =
            std::array::from_fn(|axis| (world[0][axis] + world[1][axis] + world[2][axis]) / 3.0);
        if dot(normal, sub(view.camera.origin, center)) <= 0.0 {
            continue;
        }
        let uv = atlas.face_corner_uvs[face_id];
        let xy = uv.map(|p| [p[0] * width as f32, (1.0 - p[1]) * height as f32]);
        let chart = atlas.face_chart_ids[face_id] as usize;
        let [rx, ry, rw, rh] = atlas.chart_rects[chart];
        if rw <= padding * 2 + 2 || rh <= padding * 2 + 2 {
            return Err("Adaptive chart has insufficient padding space".into());
        }
        let inner_min_x = rx + padding + 1;
        let inner_max_x = rx + rw - padding - 2;
        let inner_min_y = ry + padding + 1;
        let inner_max_y = ry + rh - padding - 2;
        let min_x = xy
            .iter()
            .map(|p| p[0])
            .fold(f32::INFINITY, f32::min)
            .ceil()
            .max(inner_min_x as f32) as u32;
        let max_x = xy
            .iter()
            .map(|p| p[0])
            .fold(f32::NEG_INFINITY, f32::max)
            .floor()
            .min(inner_max_x as f32) as u32;
        let min_y = xy
            .iter()
            .map(|p| p[1])
            .fold(f32::INFINITY, f32::min)
            .ceil()
            .max(inner_min_y as f32) as u32;
        let max_y = xy
            .iter()
            .map(|p| p[1])
            .fold(f32::NEG_INFINITY, f32::max)
            .floor()
            .min(inner_max_y as f32) as u32;
        if min_x > max_x || min_y > max_y {
            continue;
        }
        let mut baked = false;
        for y in min_y..=max_y {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                return Err("Object UV processing cancelled".into());
            }
            for x in min_x..=max_x {
                let Some(weight) = barycentric([x as f32, y as f32], xy[0], xy[1], xy[2]) else {
                    continue;
                };
                let point = std::array::from_fn(|axis| {
                    world[0][axis] * weight[0]
                        + world[1][axis] * weight[1]
                        + world[2][axis] * weight[2]
                });
                let Some([sx, sy, z]) = view.camera.project(point) else {
                    continue;
                };
                if sx < 0.0
                    || sy < 0.0
                    || sx > (view.width - 1) as f32
                    || sy > (view.height - 1) as f32
                {
                    continue;
                }
                let source_x = sx.round() as usize;
                let source_y = sy.round() as usize;
                let source = (source_y * view.width as usize + source_x) * 4;
                if view.rgba[source + 3] == 0 {
                    continue;
                }
                let dx = (sx * 2.0 + 0.5)
                    .round()
                    .clamp(0.0, (view.width * 2 - 1) as f32) as usize;
                let dy = (sy * 2.0 + 0.5)
                    .round()
                    .clamp(0.0, (view.height * 2 - 1) as f32) as usize;
                let nearest = depth[dy * view.width as usize * 2 + dx];
                if !nearest.is_finite() || nearest - 1.0 / z > 1e-3 {
                    occluded += 1;
                    continue;
                }
                let target = (y as usize * width as usize + x as usize) * 4;
                if baked_rgba[target + 3] == 0 {
                    visible += 1;
                }
                baked_rgba[target..target + 4].copy_from_slice(&view.rgba[source..source + 4]);
                provenance[target / 4] = 1;
                baked = true;
            }
        }
        if baked {
            projected += 1;
        }
    }
    let mut padding_texels = 0usize;
    for &[rx, ry, rw, rh] in &atlas.chart_rects {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        if rw <= padding * 2 + 2 || rh <= padding * 2 + 2 {
            return Err("Adaptive chart has insufficient padding space".into());
        }
        let inner_min_x = rx + padding + 1;
        let inner_max_x = rx + rw - padding - 2;
        let inner_min_y = ry + padding + 1;
        let inner_max_y = ry + rh - padding - 2;
        for y in ry..ry + rh {
            for x in rx..rx + rw {
                if x >= inner_min_x && x <= inner_max_x && y >= inner_min_y && y <= inner_max_y {
                    continue;
                }
                let sx = x.clamp(inner_min_x, inner_max_x);
                let sy = y.clamp(inner_min_y, inner_max_y);
                let source = (sy as usize * width as usize + sx as usize) * 4;
                let target = (y as usize * width as usize + x as usize) * 4;
                if baked_rgba[source + 3] > 0 && baked_rgba[target + 3] == 0 {
                    let color: [u8; 4] = baked_rgba[source..source + 4].try_into().unwrap();
                    baked_rgba[target..target + 4].copy_from_slice(&color);
                    provenance[target / 4] = 2;
                    padding_texels += 1;
                }
            }
        }
    }
    let transparent = baked_rgba
        .chunks_exact(4)
        .filter(|pixel| pixel[3] == 0)
        .count();
    let rgba_fingerprint = baked_rgba
        .iter()
        .fold(0xcbf29ce484222325u64, |hash, &byte| {
            (hash ^ byte as u64).wrapping_mul(0x100000001b3)
        });
    atlas.atlas_rgba = baked_rgba;
    atlas.texture_provenance = provenance;
    Ok(ObjectAdaptiveBakeReport {
        source_view_id: view.id.to_owned(),
        projected_faces: projected,
        visible_texels: visible,
        occluded_candidates: occluded,
        padding_texels,
        transparent_texels: transparent,
        visibility_buffer_bytes: visibility_bytes,
        bake_preflight_bytes: requested,
        texture_evidence: TextureEvidence::Projected,
        rgba_fingerprint,
    })
}
fn generate_object_uv_perspective_with_cancel(
    mesh: &ObjectMesh,
    view: &ObjectPerspectiveTextureView<'_>,
    config: ObjectUvConfig,
    cancel: Option<&AtomicBool>,
) -> Result<ObjectUvResult, String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
        return Err("Object UV processing cancelled".into());
    }
    view.camera.validate()?;
    let rgba_len = (view.width as usize)
        .checked_mul(view.height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("Perspective source dimensions overflow")?;
    if view.width == 0 || view.height == 0 || rgba_len != view.rgba.len() {
        return Err("Invalid perspective source RGBA buffer".into());
    }
    let visibility_bytes = view.width as u64 * view.height as u64 * 16;
    let mut result = generate_object_uv_with_cancel(mesh, &[], config, cancel)?;
    let depth = perspective_depth(mesh, view, cancel)?;
    let atlas_width = result.report.atlas_size[0] as usize;
    let mut visible = 0usize;
    let mut occluded = 0usize;
    let mut projected = 0usize;
    for (face_index, face) in mesh.faces.iter().enumerate() {
        if face_index % 256 == 0 && cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("Object UV processing cancelled".into());
        }
        let world = face.map(|index| mesh.vertices[index as usize]);
        let normal = cross(sub(world[1], world[0]), sub(world[2], world[0]));
        let center =
            std::array::from_fn(|axis| (world[0][axis] + world[1][axis] + world[2][axis]) / 3.0);
        if dot(normal, sub(view.camera.origin, center)) <= 0.0 {
            continue;
        }
        let tile = result.islands[face_index].tile_xy;
        let span = config.tile_size - 2;
        let mut baked = false;
        for local_y in 1..config.tile_size - 1 {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                return Err("Object UV processing cancelled".into());
            }
            for local_x in 1..config.tile_size - 1 {
                if local_x + local_y > config.tile_size {
                    continue;
                }
                let a = local_x as f32 / span as f32;
                let b = local_y as f32 / span as f32;
                let point = std::array::from_fn(|axis| {
                    world[0][axis] * (1.0 - a - b) + world[1][axis] * a + world[2][axis] * b
                });
                let Some([x, y, z]) = view.camera.project(point) else {
                    continue;
                };
                if x < 0.0 || y < 0.0 || x > (view.width - 1) as f32 || y > (view.height - 1) as f32
                {
                    continue;
                }
                let source_x = x.round() as usize;
                let source_y = y.round() as usize;
                let source = (source_y * view.width as usize + source_x) * 4;
                if view.rgba[source + 3] == 0 {
                    continue;
                }
                let depth_x = (x * 2.0 + 0.5)
                    .round()
                    .clamp(0.0, (view.width as usize * 2 - 1) as f32)
                    as usize;
                let depth_y = (y * 2.0 + 0.5)
                    .round()
                    .clamp(0.0, (view.height as usize * 2 - 1) as f32)
                    as usize;
                let nearest = depth[depth_y * view.width as usize * 2 + depth_x];
                if !nearest.is_finite() || nearest - 1.0 / z > 1e-3 {
                    occluded += 1;
                    continue;
                }
                let atlas_x = tile[0] as usize * config.tile_size as usize + local_x as usize;
                let atlas_y = tile[1] as usize * config.tile_size as usize + local_y as usize;
                let target = (atlas_y * atlas_width + atlas_x) * 4;
                result.atlas_rgba[target..target + 4]
                    .copy_from_slice(&view.rgba[source..source + 4]);
                visible += 1;
                baked = true;
            }
        }
        if baked {
            result.islands[face_index].source_view_id = Some(view.id.to_owned());
            result.islands[face_index].texture_evidence = TextureEvidence::Projected;
            projected += 1;
        }
    }
    result.report.projected_faces = projected;
    result.report.unobserved_faces = mesh.faces.len() - projected;
    result.report.visibility_buffer_bytes = visibility_bytes;
    result.report.visible_texels = visible;
    result.report.occluded_texels = occluded;
    result.report.limitations.push("Perspective baking currently accepts one camera view; image correspondence and subpixel coverage require independent validation.".into());
    result
        .report
        .limitations
        .retain(|note| !note.starts_with("Projected color passes orthographic"));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quality_chart_only_fills_well_observed_face_and_its_gutter() {
        let mut atlas = vec![0u8; 6 * 6 * 4];
        let offset = ((2 * 6 + 2) * 4) as usize;
        atlas[offset..offset + 4].copy_from_slice(&[10, 80, 20, 200]);
        let mut empty = atlas.clone();
        empty[offset + 3] = 0;
        assert!(!finish_quality_chart(&mut empty, 6, [0, 0], 6, &[None; 36], 0));
        assert_eq!(atlas[3], 0);
        let mut ownership = [None; 36];
        for y in 1..6 {
            for x in 1..6 {
                if x + y <= 6 {
                    let at = ((y * 6 + x) * 4) as usize;
                    atlas[at..at + 4].copy_from_slice(&[10, 80, 20, 200]);
                    ownership[(y * 6 + x) as usize] = Some(0);
                }
            }
        }
        assert!(finish_quality_chart(&mut atlas, 6, [0, 0], 6, &ownership, 0));
        assert!(
            atlas
                .chunks_exact(4)
                .all(|pixel| pixel == [10, 80, 20, 255])
        );
    }
    #[test]
    fn quality_chart_does_not_spread_color_from_another_view() {
        let mut atlas = vec![0u8; 6 * 6 * 4];
        let mut ownership = [None; 36];
        let first = (2 * 6 + 2) as usize;
        let other = (2 * 6 + 3) as usize;
        atlas[first * 4..first * 4 + 4].copy_from_slice(&[0, 100, 0, 255]);
        atlas[other * 4..other * 4 + 4].copy_from_slice(&[255, 0, 0, 255]);
        ownership[first] = Some(0);
        ownership[other] = Some(1);
        assert!(finish_quality_chart(&mut atlas, 6, [0, 0], 6, &ownership, 0));
        assert!(atlas.chunks_exact(4).all(|pixel| pixel == [0, 100, 0, 255]));
    }
    fn tetra() -> ObjectMesh {
        let mut mesh = ObjectMesh {
            vertices: vec![[0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [0., 0., 1.]],
            faces: vec![[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
            normals: vec![],
            evidence: vec![GeometryEvidence::Inferred; 4],
        };
        mesh.recompute_normals();
        mesh
    }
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
        let mut mesh = ObjectMesh {
            vertices,
            evidence: vec![GeometryEvidence::Inferred; faces.len()],
            faces,
            normals: vec![],
        };
        mesh.recompute_normals();
        mesh
    }
    #[test]
    fn cube_uv_projects_every_face_from_six_views() {
        let mesh = cube();
        let directions = [
            ("back", [0., 0., 1.], [1., 0., 0.], [0., 1., 0.]),
            ("front", [0., 0., -1.], [1., 0., 0.], [0., 1., 0.]),
            ("right", [1., 0., 0.], [0., 1., 0.], [0., 0., 1.]),
            ("left", [-1., 0., 0.], [0., 1., 0.], [0., 0., 1.]),
            ("top", [0., 1., 0.], [1., 0., 0.], [0., 0., 1.]),
            ("bottom", [0., -1., 0.], [1., 0., 0.], [0., 0., 1.]),
        ];
        let projections: Vec<_> = directions
            .iter()
            .map(|(_, outward, horizontal, vertical)| ObjectProjection {
                horizontal: *horizontal,
                vertical: *vertical,
                outward: *outward,
                horizontal_range: [0., 1.],
                vertical_range: [0., 1.],
            })
            .collect();
        let images: Vec<_> = (0..directions.len())
            .map(|index| {
                let color = [index as u8 * 30 + 20, 80, 160, 255];
                color.repeat(16 * 16)
            })
            .collect();
        let views: Vec<_> = directions
            .iter()
            .enumerate()
            .map(|(index, (id, _, _, _))| ObjectTextureView {
                id,
                width: 16,
                height: 16,
                rgba: &images[index],
                projection: &projections[index],
            })
            .collect();

        let result = generate_object_uv(&mesh, &views, ObjectUvConfig::default()).unwrap();

        assert_eq!(result.report.projected_faces, mesh.faces.len());
        assert!(result.matches_geometry(&mesh));
        for (face_range, expected_view) in [
            (0..2, "front"),
            (2..4, "back"),
            (4..6, "bottom"),
            (6..8, "right"),
            (8..10, "top"),
            (10..12, "left"),
        ] {
            assert!(face_range.into_iter().all(|face_id| {
                result.islands[face_id].source_view_id.as_deref() == Some(expected_view)
            }));
        }
    }
    #[test]
    fn islands_are_face_aligned_and_non_overlapping() {
        let mesh = tetra();
        let result = generate_object_uv(&mesh, &[], ObjectUvConfig::default()).unwrap();
        assert_eq!(result.face_corner_uvs.len(), mesh.faces.len());
        assert_eq!(result.report.overlap_cells, 0);
        assert_eq!(result.report.unobserved_faces, 4);
        assert!(result.matches_geometry(&mesh));
        assert_eq!(&result.png().unwrap()[..8], b"\x89PNG\r\n\x1a\n");
        let mut changed = mesh.clone();
        changed.faces.swap(0, 1);
        assert!(!result.matches_geometry(&changed));
    }
    #[test]
    fn invalid_geometry_is_rejected() {
        let mut mesh = tetra();
        mesh.faces.push(mesh.faces[0]);
        mesh.evidence.push(GeometryEvidence::Inferred);
        assert!(generate_object_uv(&mesh, &[], ObjectUvConfig::default()).is_err());
    }
    #[test]
    fn local_rgba_projection_records_source_without_inventing_unseen_color() {
        let mesh = tetra();
        let rgba = [230u8, 40, 20, 255].repeat(16);
        let projection = ObjectProjection {
            horizontal: [1., 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., -1.],
            horizontal_range: [-1., 1.],
            vertical_range: [-1., 1.],
        };
        let view = ObjectTextureView {
            id: "synthetic",
            width: 4,
            height: 4,
            rgba: &rgba,
            projection: &projection,
        };
        let result = generate_object_uv(&mesh, &[view], ObjectUvConfig::default()).unwrap();
        assert!(result.report.projected_faces >= 1);
        assert!(result.report.unobserved_faces >= 1);
        assert!(
            result
                .islands
                .iter()
                .any(|island| island.source_view_id.as_deref() == Some("synthetic"))
        );
        assert!(
            result
                .atlas_rgba
                .chunks_exact(4)
                .any(|color| color == [230, 40, 20, 255])
        );
        assert!(result.atlas_rgba.chunks_exact(4).any(|color| color[3] == 0));
    }
    #[test]
    fn invalid_projection_is_rejected() {
        let rgba = [255u8; 16];
        let projection = ObjectProjection {
            horizontal: [f32::NAN, 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., 1.],
            horizontal_range: [0., 1.],
            vertical_range: [0., 1.],
        };
        let view = ObjectTextureView {
            id: "invalid",
            width: 2,
            height: 2,
            rgba: &rgba,
            projection: &projection,
        };
        assert!(generate_object_uv(&tetra(), &[view], ObjectUvConfig::default()).is_err());
    }
    #[test]
    fn overlapping_closed_objects_hide_far_surface() {
        let mut mesh = tetra();
        let mut far = tetra();
        for point in &mut far.vertices {
            point[2] -= 2.0;
        }
        let base = mesh.vertices.len() as u32;
        mesh.vertices.extend(far.vertices);
        mesh.faces.extend(
            far.faces
                .into_iter()
                .map(|face| face.map(|index| index + base)),
        );
        mesh.evidence.extend(far.evidence);
        mesh.recompute_normals();
        let rgba = [180u8, 90, 30, 255].repeat(64 * 64);
        let projection = ObjectProjection {
            horizontal: [1., 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., 1.],
            horizontal_range: [-0.1, 1.1],
            vertical_range: [-0.1, 1.1],
        };
        let view = ObjectTextureView {
            id: "front",
            width: 64,
            height: 64,
            rgba: &rgba,
            projection: &projection,
        };
        let result = generate_object_uv(&mesh, &[view], ObjectUvConfig::default()).unwrap();
        assert!(result.report.visible_texels > 0);
        assert!(result.report.occluded_texels > 0);
        assert!(
            result.islands[4..]
                .iter()
                .all(|island| island.texture_evidence == TextureEvidence::Unobserved)
        );
    }
    #[test]
    fn quality_multi_view_assigns_front_and_back_views_to_their_faces() {
        let mesh = tetra();
        let front_projection = ObjectProjection {
            horizontal: [1., 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., 1.],
            horizontal_range: [-1., 1.],
            vertical_range: [-1., 1.],
        };
        let back_projection = ObjectProjection {
            horizontal: [-1., 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., -1.],
            horizontal_range: [-1., 1.],
            vertical_range: [-1., 1.],
        };
        let front = [180u8, 40, 20, 255].repeat(64 * 64);
        let back = [20u8, 80, 180, 255].repeat(64 * 64);
        let views = [
            ObjectTextureView {
                id: "front",
                width: 64,
                height: 64,
                rgba: &front,
                projection: &front_projection,
            },
            ObjectTextureView {
                id: "back",
                width: 64,
                height: 64,
                rgba: &back,
                projection: &back_projection,
            },
        ];
        let result = generate_object_uv_quality_cancellable(
            &mesh,
            &views,
            ObjectUvConfig {
                tile_size: 6,
                max_atlas_bytes: 16 * 1024 * 1024,
            },
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(
            result
                .islands
                .iter()
                .any(|island| island.source_view_id.as_deref() == Some("front"))
        );
        assert!(
            result
                .islands
                .iter()
                .any(|island| island.source_view_id.as_deref() == Some("back"))
        );
    }
    #[test]
    fn quality_planar_visibility_keeps_occluded_rear_surface_hidden() {
        let mut mesh = tetra();
        let mut rear = tetra();
        for point in &mut rear.vertices {
            point[2] -= 2.0;
        }
        let base = mesh.vertices.len() as u32;
        mesh.vertices.extend(rear.vertices);
        mesh.faces.extend(
            rear.faces
                .into_iter()
                .map(|face| face.map(|index| index + base)),
        );
        mesh.evidence.extend(rear.evidence);
        mesh.recompute_normals();
        let rgba = [180u8, 90, 30, 255].repeat(64 * 64);
        let projection = ObjectProjection {
            horizontal: [1., 0., 0.],
            vertical: [0., 1., 0.],
            outward: [0., 0., 1.],
            horizontal_range: [-0.1, 1.1],
            vertical_range: [-0.1, 1.1],
        };
        let view = ObjectTextureView {
            id: "front",
            width: 64,
            height: 64,
            rgba: &rgba,
            projection: &projection,
        };
        let cancel = AtomicBool::new(false);
        let result = generate_object_uv_quality_cancellable(
            &mesh,
            &[view],
            ObjectUvConfig {
                tile_size: 6,
                max_atlas_bytes: 16 * 1024 * 1024,
            },
            &cancel,
        )
        .unwrap();
        assert!(result.report.visible_texels > 0);
        assert!(result.report.occluded_texels > 0);
        assert!(
            result.islands[4..]
                .iter()
                .all(|island| island.texture_evidence == TextureEvidence::Unobserved)
        );
    }
    #[test]
    fn perspective_projection_uses_camera_depth_and_near_plane() {
        let camera = ObjectPerspectiveCamera {
            origin: [0., 0., 0.],
            right: [1., 0., 0.],
            down: [0., 1., 0.],
            forward: [0., 0., 1.],
            focal: [100., 100.],
            principal: [32., 32.],
            near: 0.1,
        };
        camera.validate().unwrap();
        assert_eq!(camera.project([1., 0., 2.]), Some([82., 32., 2.]));
        assert_eq!(camera.project([1., 0., 4.]), Some([57., 32., 4.]));
        assert_eq!(camera.project([0., 0., 0.05]), None);
        let bad = ObjectPerspectiveCamera {
            near: 0.0,
            ..camera
        };
        assert!(bad.validate().is_err());
    }
    #[test]
    fn perspective_bake_rejects_occluded_rear_object() {
        let mut mesh = tetra();
        let mut rear = tetra();
        for point in &mut mesh.vertices {
            point[2] += 2.0;
        }
        for point in &mut rear.vertices {
            point[2] += 4.0;
        }
        let base = mesh.vertices.len() as u32;
        mesh.vertices.extend(rear.vertices);
        mesh.faces.extend(
            rear.faces
                .into_iter()
                .map(|face| face.map(|index| index + base)),
        );
        mesh.evidence.extend(rear.evidence);
        mesh.recompute_normals();
        let camera = ObjectPerspectiveCamera {
            origin: [0.5, 0.5, 0.],
            right: [1., 0., 0.],
            down: [0., 1., 0.],
            forward: [0., 0., 1.],
            focal: [70., 70.],
            principal: [32., 32.],
            near: 0.1,
        };
        let rgba = [210u8, 100, 20, 255].repeat(64 * 64);
        let view = ObjectPerspectiveTextureView {
            id: "synthetic_perspective",
            width: 64,
            height: 64,
            rgba: &rgba,
            camera,
        };
        let result =
            generate_object_uv_perspective(&mesh, &view, ObjectUvConfig::default()).unwrap();
        assert!(result.report.visible_texels > 0);
        assert!(result.report.occluded_texels > 0);
        assert!(
            result.islands[4..]
                .iter()
                .all(|island| island.texture_evidence == TextureEvidence::Unobserved)
        );
    }
    #[test]
    fn near_clip_and_subpixel_triangle_are_rasterized() {
        let clipped = clip_near([[0., 0., 0.05], [1., 0., 1.], [0., 1., 1.]], 0.1);
        assert_eq!(clipped.len(), 4);
        assert!(clipped.iter().all(|point| point[2] >= 0.1));
        let mesh = ObjectMesh {
            vertices: vec![
                [0.04, 0.04, 0.],
                [0.5, 0.04, 0.],
                [0.04, 0.5, 0.],
                [0.04, 0.04, 0.2],
            ],
            faces: vec![[0, 2, 1]],
            normals: vec![],
            evidence: vec![GeometryEvidence::Inferred],
        };
        let rgba = [255u8; 4 * 4 * 4];
        let projection = ObjectProjection {
            horizontal: [1., 0., 0.],
            vertical: [0., -1., 0.],
            outward: [0., 0., -1.],
            horizontal_range: [0., 3.],
            vertical_range: [-3., 0.],
        };
        let view = ObjectTextureView {
            id: "tiny",
            width: 4,
            height: 4,
            rgba: &rgba,
            projection: &projection,
        };
        let depth = visibility_depth(&mesh, &view, None).unwrap();
        assert!(depth[1 * 8 + 1].is_finite());
        assert!(!depth[0].is_finite());
    }
    #[test]
    fn cancellation_rejects_before_partial_uv_output() {
        let cancelled = AtomicBool::new(true);
        assert!(
            generate_object_uv_cancellable(&tetra(), &[], ObjectUvConfig::default(), &cancelled)
                .err()
                .unwrap()
                .contains("cancelled")
        );
    }
}
