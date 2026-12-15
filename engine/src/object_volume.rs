//! Local, category independent voxel occupancy. Silhouettes constrain a visual hull, not measured surfaces.
use serde::{Deserialize, Serialize};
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
} // The browser worker records performance.now() around the WASM call.

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VolumeMode {
    SingleView,
    VisualHull,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionKind {
    Orthographic,
    Perspective,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectCamera {
    /// Camera position in right handed world coordinates: X right, Y up, Z depth.
    pub origin: [f32; 3],
    /// Unit vectors: image horizontal right, image vertical up, and ray direction into the scene.
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub forward: [f32; 3],
    pub projection: ProjectionKind,
    /// Orthographic visible width/height in world units; perspective focal lengths in pixels.
    pub scale_or_focal: [f32; 2],
    /// Perspective principal point in pixel coordinates. Ignored for orthographic projection.
    pub principal: [f32; 2],
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectVolumeView {
    pub id: String,
    pub width: u32,
    pub height: u32,
    /// Row major, top left origin, foreground is any nonzero value.
    pub mask: Vec<u8>,
    pub camera: ObjectCamera,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VolumeConfig {
    pub dimensions: [u32; 3], // X, Y, Z
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub max_bytes: usize,
    pub chunk_voxels: usize,
    pub thickness: f32,
    pub front_adjust: f32,
    pub back_adjust: f32,
}
impl Default for VolumeConfig {
    fn default() -> Self {
        Self {
            dimensions: [128, 192, 64],
            bounds_min: [-1.0, -1.5, -0.5],
            bounds_max: [1.0, 1.5, 0.5],
            max_bytes: 64 * 1024 * 1024,
            chunk_voxels: 65536,
            thickness: 0.92,
            front_adjust: 0.0,
            back_adjust: 0.0,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Reprojection {
    pub view_id: String,
    pub iou: f32,
    pub intersection: u64,
    pub union: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VolumeMetadata {
    pub method: VolumeMode,
    pub axis_order: String,
    pub coordinate_system: String,
    pub dimensions: [u32; 3],
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub occupied: u64,
    pub observed_views: Vec<String>,
    pub inferred_geometry: bool,
    pub observed_empty_voxels: u64,
    pub inferred_occupied_voxels: u64,
    pub unknown_voxels: u64,
    pub reprojection: Vec<Reprojection>,
    pub estimated_peak_bytes: u64,
    pub elapsed_ms: f64,
    pub limitations: Vec<String>,
}
#[derive(Clone, Debug)]
pub struct ObjectVolume {
    pub bits: Vec<u8>,
    pub evidence: Vec<u8>,
    pub metadata: VolumeMetadata,
}
pub trait VolumeObserver {
    fn progress(&mut self, percent: u8) -> bool;
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MetricDepthView {
    pub view: ObjectVolumeView,
    pub depth: Vec<f32>,
    pub validity: Vec<u8>,
    pub confidence: Option<Vec<f32>>,
    pub units: String,
    pub provenance: String,
}
impl MetricDepthView {
    pub fn validate(&self) -> Result<(), String> {
        check_view(&self.view)?;
        let n = self.view.mask.len();
        if self.depth.len() != n
            || self.validity.len() != n
            || self.confidence.as_ref().is_some_and(|v| v.len() != n)
            || self.units.trim().is_empty()
            || self.units == "relative"
            || self.provenance.trim().is_empty()
        {
            return Err("Depth fusion requires aligned metric samples and provenance".into());
        }
        for i in 0..n {
            if self.validity[i] != 0 && (!self.depth[i].is_finite() || self.depth[i] <= 0.0)
                || self
                    .confidence
                    .as_ref()
                    .is_some_and(|v| !v[i].is_finite() || v[i] < 0.0 || v[i] > 1.0)
            {
                return Err("Invalid metric depth or confidence".into());
            }
        }
        Ok(())
    }
}
pub trait TsdfFusionAdapter {
    fn fuse_metric(
        &mut self,
        views: &[MetricDepthView],
        config: &VolumeConfig,
    ) -> Result<ObjectVolume, String>;
}
pub trait IntelligentVolumeAdapter {
    fn reconstruct(
        &mut self,
        views: &[ObjectVolumeView],
        config: &VolumeConfig,
    ) -> Result<ObjectVolume, String>;
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn norm(a: [f32; 3]) -> f32 {
    dot(a, a).sqrt()
}
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn check_config(config: &VolumeConfig, source_bytes: usize) -> Result<(usize, u64), String> {
    let [x, y, z] = config.dimensions;
    let n = (x as usize)
        .checked_mul(y as usize)
        .and_then(|v| v.checked_mul(z as usize))
        .ok_or("Volume dimensions overflow")?;
    if x == 0 || y == 0 || z < 2 || n > 128_000_000 || config.chunk_voxels == 0 {
        return Err("Invalid volume resolution or chunk size".into());
    }
    if config
        .bounds_min
        .iter()
        .chain(config.bounds_max.iter())
        .any(|v| !v.is_finite())
        || (0..3).any(|i| config.bounds_min[i] >= config.bounds_max[i])
        || !config.thickness.is_finite()
        || !(0.0..=1.0).contains(&config.thickness)
        || !config.front_adjust.is_finite()
        || !config.back_adjust.is_finite()
        || config.front_adjust.abs() > 1.0
        || config.back_adjust.abs() > 1.0
    {
        return Err("Invalid volume configuration".into());
    }
    // Occupancy bits, evidence, source and reprojection buffers, plus working space.
    let cells = n as u64;
    let estimate = (source_bytes as u64)
        .checked_mul(3)
        .and_then(|bytes| bytes.checked_add(cells.div_ceil(8) + cells + 1024 * 1024))
        .ok_or("Volume memory estimate overflow")?;
    if estimate > config.max_bytes as u64 {
        return Err(format!(
            "Volume needs an estimated {estimate} bytes; memory budget is {} bytes. Reduce the grid or increase the budget.",
            config.max_bytes
        ));
    }
    Ok((n, estimate))
}
fn check_view(view: &ObjectVolumeView) -> Result<(), String> {
    let n = (view.width as usize)
        .checked_mul(view.height as usize)
        .ok_or("View dimensions overflow")?;
    if view.id.trim().is_empty()
        || n == 0
        || n > 16_777_216
        || view.mask.len() != n
        || !view.mask.iter().any(|v| *v != 0)
    {
        return Err("Invalid or empty view mask".into());
    }
    let c = &view.camera;
    if c.origin
        .iter()
        .chain(c.right.iter())
        .chain(c.up.iter())
        .chain(c.forward.iter())
        .chain(c.scale_or_focal.iter())
        .chain(c.principal.iter())
        .any(|v| !v.is_finite())
        || c.scale_or_focal.iter().any(|v| *v <= 0.0)
        || [c.right, c.up, c.forward]
            .iter()
            .any(|v| (norm(*v) - 1.0).abs() > 0.01)
        || dot(c.right, c.up).abs() > 0.01
        || dot(c.right, c.forward).abs() > 0.01
        || dot(c.up, c.forward).abs() > 0.01
        || dot(cross(c.right, c.up), c.forward) > -0.98
    {
        return Err("Invalid camera calibration or orthonormal axes".into());
    }
    Ok(())
}
fn project_uv(point: [f32; 3], view: &ObjectVolumeView) -> Option<(f32, f32)> {
    let c = &view.camera;
    let p = sub(point, c.origin);
    let (u, v) = match c.projection {
        ProjectionKind::Orthographic => (
            dot(p, c.right) / c.scale_or_focal[0] + 0.5,
            0.5 - dot(p, c.up) / c.scale_or_focal[1],
        ),
        ProjectionKind::Perspective => {
            let d = dot(p, c.forward);
            if d <= 1e-6 {
                return None;
            }
            (
                (c.scale_or_focal[0] * dot(p, c.right) / d + c.principal[0]) / view.width as f32,
                (c.principal[1] - c.scale_or_focal[1] * dot(p, c.up) / d) / view.height as f32,
            )
        }
    };
    if !u.is_finite() || !v.is_finite() {
        return None;
    }
    Some((u, v))
}
fn project(point: [f32; 3], view: &ObjectVolumeView) -> Option<usize> {
    let (u, v) = project_uv(point, view)?;
    if !(0.0..1.0).contains(&u) || !(0.0..1.0).contains(&v) {
        return None;
    }
    Some((v * view.height as f32) as usize * view.width as usize + (u * view.width as f32) as usize)
}

impl ObjectVolumeView {
    /// Sample the contour between mask pixel centres in the carving camera.
    pub(crate) fn foreground_at(&self, point: [f32; 3]) -> bool {
        let Some((u, v)) = project_uv(point, self) else {
            return false;
        };
        if !(0.0..1.0).contains(&u) || !(0.0..1.0).contains(&v) {
            return false;
        }
        let (w, h) = (self.width as usize, self.height as usize);
        let x = (u * w as f32 - 0.5).clamp(0.0, (w - 1) as f32);
        let y = (v * h as f32 - 0.5).clamp(0.0, (h - 1) as f32);
        let (x0, y0) = (x as usize, y as usize);
        let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
        let (fx, fy) = (x.fract(), y.fract());
        let at = |x, y| f32::from(self.mask[y * w + x] != 0);
        let top = at(x0, y0) * (1.0 - fx) + at(x1, y0) * fx;
        let bottom = at(x0, y1) * (1.0 - fx) + at(x1, y1) * fx;
        top * (1.0 - fy) + bottom * fy >= 0.5
    }
}
fn point(index: usize, c: &VolumeConfig) -> [f32; 3] {
    let [nx, ny, nz] = c.dimensions.map(|v| v as usize);
    let z = index % nz;
    let x = (index / nz) % nx;
    let y = index / (nz * nx);
    [
        c.bounds_min[0] + (x as f32 + 0.5) * (c.bounds_max[0] - c.bounds_min[0]) / nx as f32,
        c.bounds_min[1]
            + ((ny - 1 - y) as f32 + 0.5) * (c.bounds_max[1] - c.bounds_min[1]) / ny as f32,
        c.bounds_min[2] + (z as f32 + 0.5) * (c.bounds_max[2] - c.bounds_min[2]) / nz as f32,
    ]
}
fn set(bits: &mut [u8], i: usize) {
    bits[i / 8] |= 1 << (i % 8)
}
fn get(bits: &[u8], i: usize) -> bool {
    bits[i / 8] & (1 << (i % 8)) != 0
}
fn progress(observer: &mut Option<&mut dyn VolumeObserver>, value: u8) -> Result<(), String> {
    if observer.as_deref_mut().is_some_and(|o| !o.progress(value)) {
        Err("Volume processing cancelled".into())
    } else {
        Ok(())
    }
}
pub fn visual_hull(
    views: &[ObjectVolumeView],
    config: &VolumeConfig,
    mut observer: Option<&mut dyn VolumeObserver>,
) -> Result<ObjectVolume, String> {
    if views.len() < 2 {
        return Err("Visual hull requires at least two calibrated views".into());
    }
    let mut source = 0usize;
    for (i, v) in views.iter().enumerate() {
        check_view(v)?;
        if views[..i].iter().any(|p| p.id == v.id) {
            return Err("Duplicate view ID".into());
        }
        source = source
            .checked_add(v.mask.len())
            .ok_or("Input size overflow")?;
    }
    let (n, estimated_peak_bytes) = check_config(config, source)?;
    let start = clock_start();
    let mut bits = vec![0u8; (n + 7) / 8];
    let mut evidence = vec![0u8; n];
    progress(&mut observer, 0)?;
    for begin in (0..n).step_by(config.chunk_voxels) {
        let end = (begin + config.chunk_voxels).min(n);
        for i in begin..end {
            let p = point(i, config);
            let mut valid = 0usize;
            let mut carved = false;
            for v in views {
                if let Some(j) = project(p, v) {
                    valid += 1;
                    if v.mask[j] == 0 {
                        carved = true;
                        break;
                    }
                }
            }
            if carved {
                evidence[i] = 1;
            } else if valid == views.len() {
                set(&mut bits, i);
                evidence[i] = 2;
            }
        }
        progress(&mut observer, (end as f64 / n as f64 * 85.0) as u8)?;
    }
    let occupied = bits.iter().map(|v| v.count_ones() as u64).sum();
    if occupied == 0 {
        return Err("Calibrated views have no consistent occupied voxels".into());
    }
    let empty = evidence.iter().filter(|v| **v == 1).count() as u64;
    let unknown = n as u64 - empty - occupied;
    let mut result=ObjectVolume{bits,evidence,metadata:VolumeMetadata{method:VolumeMode::VisualHull,axis_order:"YXZ".into(),
        coordinate_system:"right_handed_x_right_y_up_z_depth_image_top_left".into(),dimensions:config.dimensions,
        bounds_min:config.bounds_min,bounds_max:config.bounds_max,occupied,observed_views:views.iter().map(|v|v.id.clone()).collect(),
        inferred_geometry:true,observed_empty_voxels:empty,inferred_occupied_voxels:occupied,unknown_voxels:unknown,
        reprojection:Vec::new(),estimated_peak_bytes,
        elapsed_ms:0.0,limitations:vec!["Silhouette intersection constrains occupancy but cannot measure concavities or hidden surfaces.".into()]}};
    for (i, view) in views.iter().enumerate() {
        result
            .metadata
            .reprojection
            .push(reprojection(&result, view));
        progress(&mut observer, (85 + 15 * (i + 1) / views.len()) as u8)?;
    }
    result.metadata.elapsed_ms = elapsed_ms(start);
    Ok(result)
}
pub fn single_view(
    view: &ObjectVolumeView,
    depth: &[f32],
    validity: &[u8],
    config: &VolumeConfig,
    mut observer: Option<&mut dyn VolumeObserver>,
) -> Result<ObjectVolume, String> {
    check_view(view)?;
    if view.camera.projection != ProjectionKind::Orthographic {
        return Err("Single-view thickness requires orthographic camera".into());
    }
    let pixels = view.mask.len();
    if depth.len() != pixels
        || validity.len() != pixels
        || depth.iter().any(|v| !v.is_finite() || *v < 0.0 || *v > 1.0)
    {
        return Err("Invalid aligned depth or validity".into());
    }
    let (n, estimated_peak_bytes) = check_config(config, pixels.checked_mul(6).ok_or("Input size overflow")?)?;
    let start = clock_start();
    let mut bits = vec![0u8; (n + 7) / 8];
    let mut evidence = vec![0u8; n];
    let center = dot(
        sub(
            [
                (config.bounds_min[0] + config.bounds_max[0]) / 2.0,
                (config.bounds_min[1] + config.bounds_max[1]) / 2.0,
                (config.bounds_min[2] + config.bounds_max[2]) / 2.0,
            ],
            view.camera.origin,
        ),
        view.camera.forward,
    );
    let extent = (0..3)
        .map(|i| (config.bounds_max[i] - config.bounds_min[i]) * view.camera.forward[i].abs())
        .sum::<f32>();
    for begin in (0..n).step_by(config.chunk_voxels) {
        let end = (begin + config.chunk_voxels).min(n);
        for i in begin..end {
            let p = point(i, config);
            if let Some(j) = project(p, view) {
                if view.mask[j] == 0 {
                    evidence[i] = 1;
                    continue;
                }
                if validity[j] == 0 {
                    continue;
                }
                let half = (0.5 / config.dimensions[2] as f32 + depth[j] * config.thickness * 0.5)
                    * extent;
                let distance = dot(sub(p, view.camera.origin), view.camera.forward) - center;
                if distance >= -half - config.front_adjust * extent * 0.5
                    && distance <= half + config.back_adjust * extent * 0.5
                {
                    set(&mut bits, i);
                    evidence[i] = 2;
                }
            }
        }
        progress(&mut observer, (end as f64 / n as f64 * 90.0) as u8)?;
    }
    let occupied = bits.iter().map(|v| v.count_ones() as u64).sum();
    if occupied == 0 {
        return Err("Single-view proxy is empty".into());
    }
    let empty = evidence.iter().filter(|v| **v == 1).count() as u64;
    let unknown = n as u64 - empty - occupied;
    let mut result=ObjectVolume{bits,evidence,metadata:VolumeMetadata{
        method:VolumeMode::SingleView,axis_order:"YXZ".into(),coordinate_system:"right_handed_x_right_y_up_z_depth_image_top_left".into(),
        dimensions:config.dimensions,bounds_min:config.bounds_min,bounds_max:config.bounds_max,occupied,observed_views:vec![view.id.clone()],
        inferred_geometry:true,observed_empty_voxels:empty,inferred_occupied_voxels:occupied,unknown_voxels:unknown,
        reprojection:Vec::new(),estimated_peak_bytes,
        elapsed_ms:0.0,limitations:vec!["Symmetric thickness is inferred from one silhouette and a relative depth proxy; not physical depth.".into()]}};
    result
        .metadata
        .reprojection
        .push(reprojection(&result, view));
    progress(&mut observer, 100)?;
    result.metadata.elapsed_ms = elapsed_ms(start);
    Ok(result)
}
pub fn projection(volume: &ObjectVolume, axis: usize) -> Result<Vec<u8>, String> {
    if axis > 2 {
        return Err("Invalid projection axis".into());
    }
    let [x, y, z] = volume.metadata.dimensions.map(|v| v as usize);
    let (w, h) = match axis {
        0 => (z, y),
        1 => (x, z),
        _ => (x, y),
    };
    let mut out = vec![0u8; w * h];
    for yy in 0..y {
        for xx in 0..x {
            for zz in 0..z {
                let i = (yy * x + xx) * z + zz;
                if !get(&volume.bits, i) {
                    continue;
                }
                let (u, v) = match axis {
                    0 => (zz, yy),
                    1 => (xx, zz),
                    _ => (xx, yy),
                };
                out[v * w + u] = 255;
            }
        }
    }
    Ok(out)
}
pub fn reprojection(volume: &ObjectVolume, view: &ObjectVolumeView) -> Reprojection {
    let mut projected = vec![0u8; view.mask.len()];
    let mut visited_centers = vec![0u8; view.mask.len()];
    let [x, y, z] = volume.metadata.dimensions.map(|v| v as usize);
    let cfg = VolumeConfig {
        dimensions: volume.metadata.dimensions,
        bounds_min: volume.metadata.bounds_min,
        bounds_max: volume.metadata.bounds_max,
        ..VolumeConfig::default()
    };
    let half = [
        (cfg.bounds_max[0] - cfg.bounds_min[0]) / (2.0 * x as f32),
        (cfg.bounds_max[1] - cfg.bounds_min[1]) / (2.0 * y as f32),
        (cfg.bounds_max[2] - cfg.bounds_min[2]) / (2.0 * z as f32),
    ];
    for i in 0..x * y * z {
        if get(&volume.bits, i) {
            let center = point(i, &cfg);
            if let Some(j) = project(center, view) {
                if visited_centers[j] != 0 {
                    continue;
                }
                visited_centers[j] = 1;
                let mut min_u = f32::INFINITY;
                let mut max_u = f32::NEG_INFINITY;
                let mut min_v = f32::INFINITY;
                let mut max_v = f32::NEG_INFINITY;
                for dx in [-1.0, 1.0] {
                    for dy in [-1.0, 1.0] {
                        for dz in [-1.0, 1.0] {
                            let corner = [
                                center[0] + dx * half[0],
                                center[1] + dy * half[1],
                                center[2] + dz * half[2],
                            ];
                            if let Some((u, v)) = project_uv(corner, view) {
                                min_u = min_u.min(u);
                                max_u = max_u.max(u);
                                min_v = min_v.min(v);
                                max_v = max_v.max(v);
                            }
                        }
                    }
                }
                if !min_u.is_finite() {
                    projected[j] = 1;
                    continue;
                }
                let left = ((min_u * view.width as f32).floor() as i64)
                    .clamp(0, view.width as i64 - 1) as usize;
                let right = ((max_u * view.width as f32).ceil() as i64).clamp(0, view.width as i64)
                    as usize;
                let top = ((min_v * view.height as f32).floor() as i64)
                    .clamp(0, view.height as i64 - 1) as usize;
                let bottom = ((max_v * view.height as f32).ceil() as i64)
                    .clamp(0, view.height as i64) as usize;
                for row in top..bottom {
                    projected[row * view.width as usize + left..row * view.width as usize + right]
                        .fill(1);
                }
            }
        }
    }
    let mut intersection = 0;
    let mut union = 0;
    for (a, b) in projected.iter().zip(&view.mask) {
        let aa = *a != 0;
        let bb = *b != 0;
        intersection += u64::from(aa && bb);
        union += u64::from(aa || bb);
    }
    Reprojection {
        view_id: view.id.clone(),
        iou: if union == 0 {
            1.0
        } else {
            intersection as f32 / union as f32
        },
        intersection,
        union,
    }
}
impl ObjectVolume {
    pub fn dense_u8(&self) -> Vec<u8> {
        (0..self
            .metadata
            .dimensions
            .iter()
            .map(|v| *v as usize)
            .product())
            .map(|i| u8::from(get(&self.bits, i)))
            .collect()
    }
    pub fn sparse_indices(&self) -> Vec<u32> {
        (0..self
            .metadata
            .dimensions
            .iter()
            .map(|v| *v as usize)
            .product::<usize>())
            .filter(|i| get(&self.bits, *i))
            .map(|i| i as u32)
            .collect()
    }
    /// Simple byte RLE over bit-packed occupancy. Header OVR1, then (run_length,value) pairs.
    pub fn compressed_rle(&self) -> Vec<u8> {
        let mut out = b"OVR1".to_vec();
        for dimension in self.metadata.dimensions {
            out.extend_from_slice(&dimension.to_le_bytes());
        }
        let mut i = 0;
        while i < self.bits.len() {
            let value = self.bits[i];
            let mut run = 1usize;
            while i + run < self.bits.len() && self.bits[i + run] == value && run < 255 {
                run += 1;
            }
            out.push(run as u8);
            out.push(value);
            i += run;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn view(
        id: &str,
        right: [f32; 3],
        up: [f32; 3],
        forward: [f32; 3],
        origin: [f32; 3],
        mask: Vec<u8>,
    ) -> ObjectVolumeView {
        ObjectVolumeView {
            id: id.into(),
            width: 16,
            height: 16,
            mask,
            camera: ObjectCamera {
                origin,
                right,
                up,
                forward,
                projection: ProjectionKind::Orthographic,
                scale_or_focal: [2.0, 2.0],
                principal: [0.0, 0.0],
            },
        }
    }
    fn front(mask: Vec<u8>) -> ObjectVolumeView {
        view(
            "front",
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, -1.0],
            [0.0, 0.0, 2.0],
            mask,
        )
    }
    fn side(mask: Vec<u8>) -> ObjectVolumeView {
        view(
            "side",
            [0.0, 0.0, -1.0],
            [0.0, 1.0, 0.0],
            [-1.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            mask,
        )
    }
    fn square() -> Vec<u8> {
        let mut m = vec![0; 256];
        for y in 3..13 {
            for x in 3..13 {
                m[y * 16 + x] = 255;
            }
        }
        m
    }
    fn config() -> VolumeConfig {
        VolumeConfig {
            dimensions: [16, 16, 16],
            bounds_min: [-1.0; 3],
            bounds_max: [1.0; 3],
            max_bytes: 4 * 1024 * 1024,
            chunk_voxels: 100,
            thickness: 0.92,
            front_adjust: 0.0,
            back_adjust: 0.0,
        }
    }
    #[test]
    fn enhanced_hull_tracks_a_subvoxel_camera_contour() {
        use crate::object_geometry::{
            GeometryConfig, GeometryQuality, extract_volume_geometry, extract_volume_geometry_with_views,
        };
        let mut shifted = front(square());
        // Shift the measured right edge from x=.625 to .65625 inside the same voxel.
        shifted.camera.origin[0] += 0.03125;
        let views = [shifted, side(square())];
        let volume = visual_hull(&views, &config(), None).unwrap();
        let config = GeometryConfig { quality: GeometryQuality::Enhanced, ..GeometryConfig::default() };
        let coarse = extract_volume_geometry(&volume, &config, None).unwrap();
        let refined = extract_volume_geometry_with_views(&volume, &config, &views, None).unwrap();
        assert_eq!(coarse.mesh.faces.len(), refined.mesh.faces.len());
        assert!(refined.report.validation.watertight);
        for p in refined.mesh.vertices.iter().filter(|p| p[0] > 0.5 && p[1].abs() < 0.2 && p[2].abs() < 0.2) {
            assert!((p[0] - 0.65625).abs() < 0.005, "right contour at {p:?}");
        }
        assert!(refined.mesh.vertices.iter().any(|p| p[0] > 0.65));
    }

    #[test]
    fn enhanced_wedge_shades_its_slope_as_one_plane() {
        use crate::object_geometry::{GeometryConfig, GeometryQuality, extract_volume_geometry_with_views};
        let mut front_view = front(Vec::new());
        let mut side_view = side(Vec::new());
        for view in [&mut front_view, &mut side_view] {
            view.width = 96;
            view.height = 96;
        }
        for row in 0..96 {
            for col in 0..96 {
                let u = (col as f32 + 0.5) / 48.0 - 1.0;
                let y = 1.0 - (row as f32 + 0.5) / 48.0;
                front_view.mask.push(u8::from(y.abs() < 0.7 && u.abs() < 0.61));
                let z = -u;
                side_view.mask.push(u8::from(y.abs() < 0.7 && z > -0.42 && z < 0.19 + 0.48 * y));
            }
        }
        let views = [front_view, side_view];
        let grid = VolumeConfig { dimensions: [64; 3], ..config() };
        let volume = visual_hull(&views, &grid, None).unwrap();
        let settings = GeometryConfig { quality: GeometryQuality::Enhanced, ..GeometryConfig::default() };
        let surface = extract_volume_geometry_with_views(&volume, &settings, &views, None).unwrap();
        let expected = [0.0, -0.48, 1.0];
        let scale = norm(expected);
        let mut samples = 0;
        let mut aligned = 0;
        for (p, n) in surface.mesh.vertices.iter().zip(&surface.mesh.normals) {
            if p[0].abs() < 0.4 && p[1].abs() < 0.45 && (p[2] - 0.19 - 0.48 * p[1]).abs() < 0.04 {
                samples += 1;
                aligned += usize::from(dot(*n, expected) / scale > 6_f32.to_radians().cos());
            }
        }
        assert!(samples > 500 && aligned * 100 >= samples * 95, "{aligned}/{samples} slope normals");
    }

    #[test]
    fn single_view_preserves_hole_and_marks_inference() {
        let mut m = square();
        for y in 6..9 {
            for x in 6..9 {
                m[y * 16 + x] = 0;
            }
        }
        let v = front(m.clone());
        let depth = vec![1.0; 256];
        let valid = vec![255; 256];
        let result = single_view(&v, &depth, &valid, &config(), None).unwrap();
        let mut limited = config();
        limited.max_bytes = result.metadata.estimated_peak_bytes as usize - 1;
        assert!(matches!(single_view(&v, &depth, &valid, &limited, None), Err(e) if e.contains("memory budget")));
        limited.max_bytes += 1;
        assert!(single_view(&v, &depth, &valid, &limited, None).is_ok());
        assert_eq!(projection(&result, 2).unwrap(), m);
        assert!(result.metadata.inferred_geometry);
        assert_eq!(result.metadata.reprojection[0].iou, 1.0);
        assert_eq!(result.metadata.axis_order, "YXZ");
        assert_eq!(
            result.metadata.observed_empty_voxels
                + result.metadata.inferred_occupied_voxels
                + result.metadata.unknown_voxels,
            4096
        );
    }
    #[test]
    fn reprojection_covers_voxel_footprints_on_higher_resolution_view() {
        let low = square();
        let mut high = vec![0u8; 64 * 64];
        for y in 0..64 {
            for x in 0..64 {
                high[y * 64 + x] = low[(y / 4) * 16 + x / 4];
            }
        }
        let mut view = front(high);
        view.width = 64;
        view.height = 64;
        let result = single_view(
            &view,
            &vec![1.0; 64 * 64],
            &vec![255; 64 * 64],
            &config(),
            None,
        )
        .unwrap();
        assert!(
            result.metadata.reprojection[0].iou > 0.9,
            "voxel footprint IoU was {}",
            result.metadata.reprojection[0].iou
        );
    }
    #[test]
    fn visual_hull_carves_and_checks_budget() {
        let m = square();
        let a = front(m.clone());
        let b = side(m);
        let result = visual_hull(&[a.clone(), b.clone()], &config(), None).unwrap();
        assert!(result.metadata.occupied > 0);
        assert!(result.metadata.occupied < 4096);
        assert!(result.metadata.reprojection.iter().all(|r| r.iou > 0.8));
        let mut low = config();
        low.max_bytes = 1;
        assert!(matches!(visual_hull(&[a, b], &low, None), Err(e) if e.contains("memory budget")));
    }
    #[test]
    fn rejects_invalid_camera_and_missing_view() {
        let m = square();
        let a = front(m.clone());
        assert!(visual_hull(&[a.clone()], &config(), None).is_err());
        let mut b = side(m);
        b.camera.right = [2.0, 0.0, 0.0];
        assert!(visual_hull(&[a, b], &config(), None).is_err());
    }
    #[test]
    fn rejects_reflected_camera_frame() {
        let a = front(square());
        let mut b = side(square());
        b.camera.forward = [1.0, 0.0, 0.0];
        assert!(visual_hull(&[a, b], &config(), None)
            .unwrap_err()
            .contains("camera calibration"));
    }
    struct Stop;
    impl VolumeObserver for Stop {
        fn progress(&mut self, _: u8) -> bool {
            false
        }
    }
    #[test]
    fn cancellation() {
        let a = front(square());
        let b = side(square());
        assert!(
            visual_hull(&[a, b], &config(), Some(&mut Stop))
                .unwrap_err()
                .contains("cancelled")
        );
    }
    #[test]
    fn rle_round_trip() {
        let v = front(square());
        let result = single_view(&v, &vec![1.0; 256], &vec![255; 256], &config(), None).unwrap();
        let data = result.compressed_rle();
        assert_eq!(&data[..4], b"OVR1");
        let mut decoded = Vec::new();
        for pair in data[16..].chunks_exact(2) {
            decoded.extend(std::iter::repeat_n(pair[1], pair[0] as usize));
        }
        assert_eq!(decoded, result.bits);
        assert_eq!(
            result.dense_u8().iter().filter(|v| **v != 0).count() as u64,
            result.metadata.occupied
        );
    }
    #[test]
    fn relative_depth_cannot_be_metric_fusion_input() {
        let v = front(square());
        let input = MetricDepthView {
            view: v,
            depth: vec![1.0; 256],
            validity: vec![255; 256],
            confidence: None,
            units: "relative".into(),
            provenance: "distance transform".into(),
        };
        assert!(input.validate().is_err());
    }
}
