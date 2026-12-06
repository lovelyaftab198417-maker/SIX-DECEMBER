//! Explicit orchestration of the existing production stages. No reconstruction algorithm lives here.
use crate::MeshObserver;
use crate::object_boundary::{BoundaryConfig, BoundaryObserver, extract_boundaries};
use crate::object_depth::{DepthConfig, DepthInput, DepthObserver, mathematical_depth};
use crate::object_geometry::{GeometryConfig, GeometryQuality, extract_volume_geometry};
use crate::object_mask::{MaskOptions, MaskStatus, process_rgba};
use crate::object_mesh_optimization::{OptimizationObserver, optimize_object_buffers};
use crate::object_segmentation::{SegmentationConfig, SegmentationObserver, segment_object};
use crate::object_uv::{
    ObjectTextureView, ObjectUvConfig, ObjectUvIsland, generate_object_uv_quality_cancellable,
};
use crate::object_uv_seams::validate_object_uv_result;
use crate::object_volume::{
    ObjectCamera, ObjectVolumeView, ProjectionKind, VolumeConfig, VolumeObserver, single_view,
    visual_hull,
};
use crate::{GeometryEvidence, ObjectRequest, ObjectRig, write_object_glb_streaming_with_options};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

pub const QUALITY_BUDGET_BYTES: usize = 300 * 1024 * 1024;
#[cfg(windows)]
fn process_memory_snapshot() -> Option<(usize, usize, usize)> {
    use std::ffi::c_void;
    #[repr(C)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set: usize,
        working_set: usize,
        quota_peak_paged: usize,
        quota_paged: usize,
        quota_peak_nonpaged: usize,
        quota_nonpaged: usize,
        pagefile: usize,
        peak_pagefile: usize,
        private_usage: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn K32GetProcessMemoryInfo(handle: *mut c_void, counters: *mut Counters, size: u32) -> i32;
    }
    let mut counters = Counters {
        cb: std::mem::size_of::<Counters>() as u32,
        page_fault_count: 0,
        peak_working_set: 0,
        working_set: 0,
        quota_peak_paged: 0,
        quota_paged: 0,
        quota_peak_nonpaged: 0,
        quota_nonpaged: 0,
        pagefile: 0,
        peak_pagefile: 0,
        private_usage: 0,
    };
    // SAFETY: the current-process handle is valid and `counters` points to a writable C-layout buffer.
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
    (ok != 0).then_some((
        counters.working_set,
        counters.peak_working_set,
        counters.private_usage,
    ))
}
#[cfg(not(windows))]
fn process_memory_snapshot() -> Option<(usize, usize, usize)> {
    None
}
struct CancelObserver<'a>(&'a AtomicBool);
impl SegmentationObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
impl BoundaryObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
impl DepthObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
impl VolumeObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
impl MeshObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
impl OptimizationObserver for CancelObserver<'_> {
    fn progress(&mut self, _: u8) -> bool {
        !self.0.load(Ordering::Relaxed)
    }
}
fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err("Quality processing cancelled".into())
    } else {
        Ok(())
    }
}

pub struct QualityView {
    pub rgba: Vec<u8>,
    /// Optional explicitly supplied, pixel-aligned grayscale object mask.
    pub supplied_mask: Option<Vec<u8>>,
}

#[derive(Clone, Debug)]
pub struct QualityStageMetric {
    pub stage: &'static str,
    pub elapsed_ms: f64,
    /// Owned raw buffers known to this orchestrator at the stage boundary.
    pub live_owned_bytes: usize,
    /// Windows process snapshots include runtime and other allocations; they are not stage-exclusive.
    pub working_set_bytes: Option<usize>,
    pub process_peak_working_set_bytes: Option<usize>,
    pub private_commit_bytes: Option<usize>,
}
fn metric(stage: &'static str, started: Instant, live_owned_bytes: usize) -> QualityStageMetric {
    let memory = process_memory_snapshot();
    QualityStageMetric {
        stage,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        live_owned_bytes,
        working_set_bytes: memory.map(|v| v.0),
        process_peak_working_set_bytes: memory.map(|v| v.1),
        private_commit_bytes: memory.map(|v| v.2),
    }
}

#[derive(Debug)]
pub struct QualityResult {
    pub vertices: usize,
    pub faces: usize,
    pub observed_faces: usize,
    pub inferred_faces: usize,
    pub atlas_size: [u32; 2],
    pub projected_faces: usize,
    pub unobserved_faces: usize,
    pub visible_texels: usize,
    pub occluded_texels: usize,
    pub geometry_fingerprint: u64,
    pub indexing_method: &'static str,
    pub metrics: Vec<QualityStageMetric>,
}

fn camera(request: &ObjectRequest, i: usize) -> ObjectCamera {
    let p = &request.views[i].projection;
    let center: [f32; 3] =
        std::array::from_fn(|a| (request.bounds.min[a] + request.bounds.max[a]) * 0.5);
    let extent = (0..3)
        .map(|a| request.bounds.max[a] - request.bounds.min[a])
        .fold(0.0f32, f32::max);
    let dot = |axis: [f32; 3]| (0..3).map(|a| center[a] * axis[a]).sum::<f32>();
    let horizontal_mid = (p.horizontal_range[0] + p.horizontal_range[1]) * 0.5;
    let vertical_mid = (p.vertical_range[0] + p.vertical_range[1]) * 0.5;
    let origin = std::array::from_fn(|a| {
        center[a]
            + p.horizontal[a] * (horizontal_mid - dot(p.horizontal))
            + p.vertical[a] * (vertical_mid - dot(p.vertical))
            + p.outward[a] * (extent * 2.0)
    });
    ObjectCamera {
        origin,
        right: p.horizontal,
        up: p.vertical,
        forward: p.outward.map(|v| -v),
        projection: ProjectionKind::Orthographic,
        scale_or_focal: [
            p.horizontal_range[1] - p.horizontal_range[0],
            p.vertical_range[1] - p.vertical_range[0],
        ],
        principal: [0.0, 0.0],
    }
}

fn live_bytes(
    views: &[QualityView],
    masks: &[ObjectVolumeView],
    extra: &[usize],
) -> Result<usize, String> {
    views
        .iter()
        .map(|v| v.rgba.len() + v.supplied_mask.as_ref().map_or(0, Vec::len))
        .chain(masks.iter().map(|v| v.mask.len()))
        .chain(extra.iter().copied())
        .try_fold(0usize, |n, b| {
            n.checked_add(b)
                .ok_or_else(|| "Quality live buffer estimate overflow".into())
        })
}

/// Runs production V1; the caller owns the output path and removes incomplete output on error.
pub fn reconstruct_quality_to_path(
    request: &ObjectRequest,
    mut source: Vec<QualityView>,
    rig: Option<&ObjectRig>,
    path: &Path,
    cancel: &AtomicBool,
    mode: &str,
) -> Result<QualityResult, String> {
    check_cancel(cancel)?;
    request.validate_quality()?;
    for view in &request.views {
        let p = &view.projection;
        let cross = [
            p.horizontal[1] * p.vertical[2] - p.horizontal[2] * p.vertical[1],
            p.horizontal[2] * p.vertical[0] - p.horizontal[0] * p.vertical[2],
            p.horizontal[0] * p.vertical[1] - p.horizontal[1] * p.vertical[0],
        ];
        let handedness = (0..3).map(|a| cross[a] * p.outward[a]).sum::<f32>();
        if handedness < 0.99 {
            return Err(format!(
                "Camera: view {} has inconsistent right-handed axes",
                view.id
            ));
        }
    }
    if source.len() != request.views.len() {
        return Err("Quality source/view count differs".into());
    }
    if path.exists() {
        return Err("Quality output path already exists".into());
    }
    for image in &mut source {
        if let Some(mask) = &image.supplied_mask {
            if mask.len().checked_mul(4) != Some(image.rgba.len()) {
                return Err("Mask: supplied mask is unaligned".into());
            }
            for (pixel, coverage) in image.rgba.chunks_exact_mut(4).zip(mask) {
                pixel[3] = pixel[3].min(*coverage);
            }
        }
    }
    let mut metrics = Vec::new();
    let mut volume_views = Vec::with_capacity(source.len());
    let mut single_depth = None;
    for (i, image) in source.iter().enumerate() {
        check_cancel(cancel)?;
        let started = Instant::now();
        let view = &request.views[i];
        if image.rgba.len()
            != view
                .width
                .checked_mul(view.height)
                .and_then(|n| n.checked_mul(4))
                .ok_or("Quality image size overflow")?
        {
            return Err(format!("Input: view {} RGBA dimensions differ", view.id));
        }
        let mut mask = process_rgba(&image.rgba, view.width, view.height, MaskOptions::default())
            .map_err(|e| format!("Mask: {e}"))?;
        if let Some(supplied) = &image.supplied_mask {
            if supplied.len() != view.width * view.height || !supplied.iter().any(|v| *v >= 128) {
                return Err(format!(
                    "Mask: view {} supplied mask is unaligned or empty",
                    view.id
                ));
            }
            mask.soft = supplied.clone();
            mask.binary = supplied
                .iter()
                .map(|v| if *v >= 128 { 255 } else { 0 })
                .collect();
            mask.status = MaskStatus::Ready;
        }
        if mask.status != MaskStatus::Ready {
            return Err(format!(
                "Mask: view {} requires an explicit nonempty object mask",
                view.id
            ));
        }
        let mask_bytes = mask
            .soft
            .len()
            .checked_add(mask.binary.len())
            .ok_or("Mask size overflow")?;
        metrics.push(metric(
            "mask",
            started,
            live_bytes(&source, &volume_views, &[mask_bytes])?,
        ));
        let started = Instant::now();
        let segment = segment_object(
            &image.rgba,
            &mask.binary,
            &mask.soft,
            view.width as u32,
            view.height as u32,
            &SegmentationConfig::default(),
            Some(&mut CancelObserver(cancel)),
        )
        .map_err(|e| format!("Segmentation: {e}"))?;
        let segment_bytes = segment
            .segment_map
            .len()
            .checked_mul(4)
            .ok_or("Segment size overflow")?;
        metrics.push(metric(
            "segmentation",
            started,
            live_bytes(&source, &volume_views, &[mask_bytes, segment_bytes])?,
        ));
        let started = Instant::now();
        let boundary = extract_boundaries(
            &image.rgba,
            &mask.binary,
            &mask.soft,
            &segment.segment_map,
            view.width as u32,
            view.height as u32,
            &BoundaryConfig::default(),
            Some(&mut CancelObserver(cancel)),
        )
        .map_err(|e| format!("Boundary: {e}"))?;
        let boundary_bytes = boundary
            .boundaries
            .iter()
            .try_fold(0usize, |n, b| {
                n.checked_add(
                    b.original_points
                        .len()
                        .checked_add(b.optimized_points.len())?
                        .checked_mul(8)?,
                )
            })
            .ok_or("Boundary size overflow")?;
        metrics.push(metric(
            "boundary",
            started,
            live_bytes(
                &source,
                &volume_views,
                &[mask_bytes, segment_bytes, boundary_bytes],
            )?,
        ));
        let started = Instant::now();
        let depth = mathematical_depth(
            DepthInput {
                rgba: &image.rgba,
                binary: &mask.binary,
                soft: &mask.soft,
                segment_map: &segment.segment_map,
                width: view.width as u32,
                height: view.height as u32,
                boundaries: Some(&boundary),
            },
            &DepthConfig {
                width: view.width as u32,
                height: view.height as u32,
                max_bytes: QUALITY_BUDGET_BYTES,
                ..DepthConfig::default()
            },
            Some(&mut CancelObserver(cancel)),
        )
        .map_err(|e| format!("Depth: {e}"))?;
        let depth_bytes = depth
            .normalized
            .len()
            .checked_mul(4)
            .and_then(|n| n.checked_add(depth.validity.len()))
            .ok_or("Depth size overflow")?;
        metrics.push(metric(
            "relative_depth",
            started,
            live_bytes(
                &source,
                &volume_views,
                &[mask_bytes, segment_bytes, boundary_bytes, depth_bytes],
            )?,
        ));
        if i == 0 && source.len() == 1 {
            single_depth = Some(depth);
        }
        let mask_bytes = mask.binary;
        volume_views.push(ObjectVolumeView {
            id: view.id.clone(),
            width: view.width as u32,
            height: view.height as u32,
            mask: mask_bytes,
            camera: camera(request, i),
        });
        let live = live_bytes(&source, &volume_views, &[])?;
        if live > QUALITY_BUDGET_BYTES {
            return Err(format!(
                "Input: owned buffers exceed {} bytes",
                QUALITY_BUDGET_BYTES
            ));
        }
    }
    let started = Instant::now();
    let config = VolumeConfig {
        dimensions: request.resolution.map(|n| n as u32),
        bounds_min: request.bounds.min,
        bounds_max: request.bounds.max,
        max_bytes: QUALITY_BUDGET_BYTES,
        ..VolumeConfig::default()
    };
    let volume = if let Some(depth) = &single_depth {
        single_view(
            &volume_views[0],
            &depth.normalized,
            &depth.validity,
            &config,
            Some(&mut CancelObserver(cancel)),
        )
    } else {
        visual_hull(&volume_views, &config, Some(&mut CancelObserver(cancel)))
    }
    .map_err(|e| format!("Volume: {e}"))?;
    drop(single_depth);
    let live = live_bytes(
        &source,
        &volume_views,
        &[volume.bits.len(), volume.evidence.len()],
    )?;
    metrics.push(metric("volume", started, live));
    let started = Instant::now();
    let geometry = extract_volume_geometry(
        &volume,
        &GeometryConfig {
            max_bytes: QUALITY_BUDGET_BYTES,
            quality: if mode == "enhanced" {
                GeometryQuality::Enhanced
            } else {
                GeometryQuality::Original
            },
            ..GeometryConfig::default()
        },
        Some(&mut CancelObserver(cancel)),
    )
    .map_err(|e| format!("Geometry V1: {e}"))?;
    if !geometry.report.validation.valid {
        return Err("Geometry V1: mesh validation failed".into());
    }
    let mesh = geometry.mesh;
    drop(volume);
    drop(volume_views);
    let mesh_bytes = mesh
        .vertices
        .len()
        .checked_mul(24)
        .and_then(|n| n.checked_add(mesh.faces.len().checked_mul(13)?))
        .ok_or("Mesh estimate overflow")?;
    metrics.push(metric(
        "geometry_v1",
        started,
        live_bytes(&source, &[], &[mesh_bytes])?,
    ));
    let started = Instant::now();
    let texture_views: Vec<_> = source
        .iter()
        .enumerate()
        .map(|(i, image)| ObjectTextureView {
            id: &request.views[i].id,
            width: request.views[i].width as u32,
            height: request.views[i].height as u32,
            rgba: &image.rgba,
            projection: &request.views[i].projection,
        })
        .collect();
    // Quality-only candidate uses six-pixel tiles to reduce missing source
    // samples. The established production UV baseline is unchanged.
    let columns = (mesh.faces.len() as f64).sqrt().ceil() as usize;
    let rows = mesh.faces.len().div_ceil(columns);
    let atlas_bytes = columns
        .checked_mul(rows)
        .and_then(|n| n.checked_mul(144))
        .ok_or("UV atlas estimate overflow")?;
    let uv_metadata_bytes = mesh
        .faces
        .len()
        .checked_mul(24 + std::mem::size_of::<ObjectUvIsland>())
        .ok_or("UV metadata estimate overflow")?;
    let visibility_bytes = texture_views
        .iter()
        .try_fold(0usize, |n, v| {
            n.checked_add(
                (v.width as usize)
                    .checked_mul(v.height as usize)?
                    .checked_mul(16)?,
            )
        })
        .ok_or("UV visibility estimate overflow")?;
    let uv_preflight = live_bytes(
        &source,
        &[],
        &[
            mesh_bytes,
            atlas_bytes,
            uv_metadata_bytes,
            visibility_bytes,
            16 * 1024 * 1024,
        ],
    )?;
    if uv_preflight > QUALITY_BUDGET_BYTES {
        return Err(format!(
            "UV: overlapping buffer estimate {uv_preflight} exceeds {} bytes",
            QUALITY_BUDGET_BYTES
        ));
    }
    let uv = generate_object_uv_quality_cancellable(
        &mesh,
        &texture_views,
        ObjectUvConfig {
            tile_size: 6,
            max_atlas_bytes: QUALITY_BUDGET_BYTES as u64,
        },
        cancel,
    )
    .map_err(|e| format!("UV: {e}"))?;
    if !uv.matches_geometry(&mesh) {
        return Err("UV: geometry fingerprint mismatch".into());
    }
    let uv_bytes = uv
        .atlas_rgba
        .len()
        .checked_add(
            uv.face_corner_uvs
                .len()
                .checked_mul(24)
                .ok_or("UV size overflow")?,
        )
        .ok_or("UV size overflow")?;
    metrics.push(metric(
        "uv_texture",
        started,
        live_bytes(&source, &[], &[mesh_bytes, uv_bytes])?,
    ));
    let started = Instant::now();
    let corners = mesh
        .faces
        .len()
        .checked_mul(3)
        .ok_or("Index count overflow")?;
    let optimization_bound = (corners as u64)
        .checked_mul(if rig.is_some() { 128 } else { 96 })
        .and_then(|n| n.checked_add(corners as u64 * 4))
        .and_then(|n| n.checked_add(mesh.faces.len() as u64 * 8))
        .ok_or("Optimization estimate overflow")?;
    let resident = live_bytes(&source, &[], &[mesh_bytes, uv_bytes])?;
    let indexing_method = if optimization_bound
        .checked_add(resident as u64)
        .is_some_and(|n| n <= QUALITY_BUDGET_BYTES as u64)
    {
        let indexed = optimize_object_buffers(
            &mesh,
            Some(&uv),
            None,
            rig,
            QUALITY_BUDGET_BYTES as u64,
            Some(&mut CancelObserver(cancel)),
        )
        .map_err(|e| format!("Optimization: {e}"))?;
        indexed
            .validate_against(&mesh, Some(&uv), None, rig)
            .map_err(|e| format!("Optimization: {e}"))?;
        metrics.push(metric(
            "lossless_index_optimization",
            started,
            resident
                .checked_add(indexed.buffer_bytes())
                .ok_or("Indexed buffer size overflow")?,
        ));
        "deduplicated_index_buffers"
    } else {
        // The existing streaming writer emits one source face/corner in order, preserving UV,
        // normals, skin binding and provenance without materializing a huge hash map.
        validate_object_uv_result(&mesh, &uv)
            .map_err(|e| format!("Streaming index validation: {e}"))?;
        if let Some(rig) = rig {
            rig.validate(&mesh)
                .map_err(|e| format!("Streaming rig validation: {e}"))?;
        }
        metrics.push(metric(
            "lossless_streaming_corner_mapping",
            started,
            resident,
        ));
        "streaming_per_corner_no_dedup"
    };
    let started = Instant::now();
    check_cancel(cancel)?;
    write_object_glb_streaming_with_options(
        path,
        request,
        &mesh,
        &uv,
        rig,
        QUALITY_BUDGET_BYTES as u64,
        true,
        Some(&mut CancelObserver(cancel)),
    )
    .map_err(|e| format!("GLB export: {e}"))?;
    let file_bytes = usize::try_from(
        std::fs::metadata(path)
            .map_err(|e| format!("GLB metadata: {e}"))?
            .len(),
    )
    .map_err(|_| "GLB response size overflow")?;
    if file_bytes > QUALITY_BUDGET_BYTES {
        return Err(format!(
            "GLB response: {file_bytes} bytes exceed {} byte target",
            QUALITY_BUDGET_BYTES
        ));
    }
    check_cancel(cancel)?;
    metrics.push(metric(
        "glb_export",
        started,
        live_bytes(&source, &[], &[mesh_bytes, uv_bytes])?,
    ));
    Ok(QualityResult {
        vertices: mesh.vertices.len(),
        faces: mesh.faces.len(),
        observed_faces: mesh
            .evidence
            .iter()
            .filter(|e| **e == GeometryEvidence::Observed)
            .count(),
        inferred_faces: mesh
            .evidence
            .iter()
            .filter(|e| **e == GeometryEvidence::Inferred)
            .count(),
        atlas_size: uv.report.atlas_size,
        projected_faces: uv.report.projected_faces,
        unobserved_faces: uv.report.unobserved_faces,
        visible_texels: uv.report.visible_texels,
        occluded_texels: uv.report.occluded_texels,
        geometry_fingerprint: uv.report.geometry_fingerprint,
        indexing_method,
        metrics,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ObjectBinding, ObjectBounds, ObjectJoint, ObjectMaterial, ObjectProjection,
        ObjectReferenceMeasurement, ObjectView, ScaleMethod,
    };

    fn fixture(opaque: bool, supplied: bool) -> (ObjectRequest, Vec<QualityView>) {
        let mut rgba = Vec::new();
        let mut alpha = Vec::new();
        for y in 0..32 {
            for x in 0..32 {
                let value = if (x as i32 - 16).pow(2) + (y as i32 - 16).pow(2) < 100 {
                    255
                } else {
                    0
                };
                alpha.push(value);
                rgba.extend_from_slice(&[200, 80, 20, if opaque { 255 } else { value }]);
            }
        }
        let request = ObjectRequest {
            bounds: ObjectBounds {
                min: [-1.0; 3],
                max: [1.0; 3],
            },
            resolution: [16, 16, 16],
            views: vec![ObjectView {
                id: "front".into(),
                width: 32,
                height: 32,
                alpha: alpha.clone(),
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
            }],
            material: ObjectMaterial::default(),
            observations: Vec::new(),
        };
        (
            request,
            vec![QualityView {
                rgba,
                supplied_mask: supplied.then_some(alpha),
            }],
        )
    }

    #[test]
    fn quality_single_view_export_and_opaque_mask_gate() {
        let path = std::env::temp_dir().join(format!("quality-fixture-{}.glb", std::process::id()));
        let (request, source) = fixture(false, false);
        let cancel = AtomicBool::new(false);
        let result = reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality");
        if path.exists() {
            std::fs::remove_file(&path).unwrap();
        }
        let result = result.unwrap();
        assert!(result.faces > 0);
        assert_eq!(result.faces, result.inferred_faces);
        assert!(result.metrics.iter().any(|m| m.stage == "glb_export"));
        let (request, source) = fixture(true, false);
        let error = reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality")
            .err()
            .unwrap();
        assert!(error.contains("explicit nonempty object mask"));
        let (request, source) = fixture(true, true);
        let result = reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality");
        if path.exists() {
            std::fs::remove_file(&path).unwrap();
        }
        assert!(result.is_ok(), "{result:?}");
    }

    #[test]
    fn quality_multi_view_export_and_cancel() {
        let path =
            std::env::temp_dir().join(format!("quality-multi-fixture-{}.glb", std::process::id()));
        let (mut request, mut source) = fixture(false, false);
        let mut side = request.views[0].clone();
        side.id = "side".into();
        side.projection.horizontal = [0.0, 0.0, -1.0];
        side.projection.outward = [1.0, 0.0, 0.0];
        request.views.push(side);
        source.push(QualityView {
            rgba: source[0].rgba.clone(),
            supplied_mask: None,
        });
        let cancel = AtomicBool::new(false);
        let result = reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality");
        if path.exists() {
            std::fs::remove_file(&path).unwrap();
        }
        assert!(result.is_ok(), "{result:?}");
        let (request, source) = fixture(false, false);
        cancel.store(true, Ordering::Relaxed);
        assert!(
            reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality")
                .unwrap_err()
                .contains("cancelled")
        );
    }

    #[test]
    fn quality_generic_shape_baseline() {
        let cancel = AtomicBool::new(false);
        let mut fingerprints = std::collections::HashSet::new();
        for (name, inside) in [
            ("round", 0_u8),
            ("wide_box", 1_u8),
            ("tall_bar", 2_u8),
        ] {
            let (mut request, mut source) = fixture(false, false);
            for y in 0..32_usize {
                for x in 0..32_usize {
                    let active = match inside {
                        0 => (x as i32 - 16).pow(2) + (y as i32 - 16).pow(2) < 100,
                        1 => (3..29).contains(&x) && (10..22).contains(&y),
                        _ => (11..21).contains(&x) && (2..30).contains(&y),
                    };
                    let alpha = if active { 255 } else { 0 };
                    request.views[0].alpha[y * 32 + x] = alpha;
                    source[0].rgba[(y * 32 + x) * 4 + 3] = alpha;
                }
            }
            let path = std::env::temp_dir().join(format!(
                "quality-shape-{name}-{}.glb",
                std::process::id()
            ));
            let result = reconstruct_quality_to_path(
                &request, source, None, &path, &cancel, "quality",
            );
            let bytes = std::fs::read(&path).unwrap_or_default();
            if path.exists() {
                std::fs::remove_file(&path).unwrap();
            }
            let result = result.unwrap();
            assert!(bytes.starts_with(b"glTF"), "{name}");
            assert!(result.faces > 0, "{name}");
            assert_eq!(result.faces, result.inferred_faces, "{name}");
            assert!(fingerprints.insert(result.geometry_fingerprint), "{name}");
        }
    }

    #[test]
    fn quality_reference_length_scales_export_node_without_rescaling_mesh() {
        let path = std::env::temp_dir().join(format!(
            "quality-reference-{}.glb", std::process::id()
        ));
        let (mut request, source) = fixture(false, false);
        let reference = ObjectReferenceMeasurement {
            start_px: [8.0, 16.0], end_px: [24.0, 16.0],
            length_metres: 0.5, uncertainty_metres: Some(0.01),
        };
        request.views[0].scale_method = ScaleMethod::KnownReferenceLength;
        request.views[0].reference_measurement = Some(reference);
        request.validate_quality().unwrap();
        let cancel = AtomicBool::new(false);
        reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality").unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        let json_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
        let doc: serde_json::Value = serde_json::from_slice(&bytes[20..20 + json_len]).unwrap();
        let scale = &doc["asset"]["extras"]["objectScale"];
        assert_eq!(scale["metresPerModelUnit"], 0.5);
        assert_eq!(scale["referenceLengthMetres"], 0.5);
        assert_eq!(scale["coordinateUnit"], "model_unit");
        assert_eq!(doc["nodes"][0]["scale"], serde_json::json!([0.5, 0.5, 0.5]));
        let position = doc["meshes"][0]["primitives"][0]["attributes"]["POSITION"]
            .as_u64().unwrap() as usize;
        let raw_max = doc["accessors"][position]["max"].as_array().unwrap();
        assert!(raw_max.iter().all(|v| v.as_f64().unwrap() <= 1.0));
        request.views[0].reference_measurement.as_mut().unwrap().end_px = [8.0, 16.0];
        assert!(request.validate_quality().unwrap_err().contains("reference measurement"));
    }

    #[test]
    fn quality_optional_generic_rig_exports_skin() {
        let path =
            std::env::temp_dir().join(format!("quality-rig-fixture-{}.glb", std::process::id()));
        let (request, source) = fixture(false, false);
        let cancel = AtomicBool::new(false);
        let baseline =
            reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality").unwrap();
        std::fs::remove_file(&path).unwrap();
        let identity = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let rig = ObjectRig {
            joints: vec![ObjectJoint {
                name: "part".into(),
                parent: None,
                local_matrix: identity,
                inverse_bind_matrix: identity,
            }],
            binding: ObjectBinding::Rigid(vec![0; baseline.vertices]),
        };
        let (request, source) = fixture(false, false);
        let result =
            reconstruct_quality_to_path(&request, source, Some(&rig), &path, &cancel, "quality");
        let bytes = std::fs::read(&path).unwrap_or_default();
        if path.exists() {
            std::fs::remove_file(&path).unwrap();
        }
        assert!(result.is_ok(), "{result:?}");
        let json_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
        let document: serde_json::Value =
            serde_json::from_slice(&bytes[20..20 + json_len]).unwrap();
        assert_eq!(document["skins"].as_array().unwrap().len(), 1);
        assert_eq!(document["materials"].as_array().unwrap().len(), 2);
        assert_eq!(
            document["materials"][1]["extras"]["textureEvidence"],
            "unobserved"
        );
    }

    #[test]
    fn quality_rejects_reflected_camera_basis_and_invalid_mask_alignment() {
        let path = std::env::temp_dir().join(format!(
            "quality-invalid-fixture-{}.glb",
            std::process::id()
        ));
        let cancel = AtomicBool::new(false);
        let (mut request, source) = fixture(false, false);
        request.views[0].projection.outward = [0.0, 0.0, -1.0];
        assert!(
            reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality")
                .unwrap_err()
                .contains("right-handed")
        );
        let (request, mut source) = fixture(true, true);
        source[0].supplied_mask = Some(vec![255; 31]);
        assert!(
            reconstruct_quality_to_path(&request, source, None, &path, &cancel, "quality")
                .unwrap_err()
                .contains("unaligned")
        );
        assert!(!path.exists());
    }
}
