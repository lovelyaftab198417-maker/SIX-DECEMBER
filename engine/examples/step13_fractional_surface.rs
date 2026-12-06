//! Isolated same-volume Step 13 candidate. Production Geometry V1 is not modified.
use object_engine_core::{
    MeshLimits, ObjectBinding, ObjectBounds, ObjectJoint, ObjectMaterial, ObjectRequest, ObjectRig,
    export_object_glb_indexed, extract_object_surface_with_options,
    object_geometry::{validate_geometry_scale_aware, validate_geometry_with_threshold},
    object_implicit::{ImplicitConfig, ObjectImplicitField},
    object_uv::{
        ObjectPerspectiveCamera, ObjectPerspectiveTextureView, ObjectUvConfig,
        generate_object_uv_perspective, object_geometry_fingerprint,
    },
    object_uv_seams::validate_object_uv_result,
    write_object_glb_atomic, write_object_glb_streaming,
};
use serde_json::json;
use std::{fs, path::Path, time::Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "geometry".into());
    if ![
        "geometry",
        "texture",
        "material",
        "rig",
        "rig_weighted_bind",
        "rig_weighted_pose",
    ]
    .contains(&mode.as_str())
    {
        return Err(
            "Use geometry, texture, material, rig, rig_weighted_bind or rig_weighted_pose".into(),
        );
    }
    let started = Instant::now();
    let mask = fs::read("outputs/step-06-refined/front-mask-u8.bin")?;
    let raw_depth = fs::read("outputs/step-06-refined/relative-thickness-f32.bin")?;
    let source_bits = fs::read("outputs/step-07/source-volume-bits.bin")?;
    if mask.len() != 256 * 384
        || raw_depth.len() != mask.len() * 4
        || source_bits.len() != (256 * 384 * 96) / 8
    {
        return Err("Saved aligned Step 06 input dimensions mismatch".into());
    }
    let depth: Vec<f32> = raw_depth
        .chunks_exact(4)
        .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
        .collect();
    let validity: Vec<u8> = mask.iter().map(|v| if *v > 0 { 255 } else { 0 }).collect();
    let config = ImplicitConfig {
        dimensions: [256, 384, 96],
        bounds_min: [-1.0; 3],
        bounds_max: [1.0; 3],
        thickness: 0.92,
        max_bytes: 256 * 1048576,
        ..ImplicitConfig::default()
    };
    let field = ObjectImplicitField::new_v1_aligned(&mask, &depth, &validity, &config)?;
    let field_ms = started.elapsed().as_secs_f64() * 1000.0;
    let mut differing = 0u64;
    let mut occupied = 0u64;
    for y in 0..384usize {
        for x in 0..256usize {
            for z in 0..96usize {
                let i = (y * 256 + x) * 96 + z;
                let candidate = field.occupancy_at(x, y, z);
                let original = source_bits[i / 8] & (1 << (i % 8)) != 0;
                differing += u64::from(candidate != original);
                occupied += u64::from(candidate);
            }
        }
    }
    if differing != 0 {
        return Err(format!(
            "Candidate changed {differing} V1 occupancy voxels; reject before extraction"
        )
        .into());
    }
    let extraction_start = Instant::now();
    let mesh = extract_object_surface_with_options(
        &field,
        &[],
        MeshLimits {
            max_vertices: 2_000_000,
            max_faces: 4_000_000,
        },
        None,
    )?;
    let extraction_ms = extraction_start.elapsed().as_secs_f64() * 1000.0;
    drop(field);
    let validation_start = Instant::now();
    let validation = validate_geometry_with_threshold(&mesh, 1e-24);
    let validation_ms = validation_start.elapsed().as_secs_f64() * 1000.0;
    if !validation.valid {
        return Err(format!("Candidate failed topology validation: {validation:?}").into());
    }
    let scale_aware = validate_geometry_scale_aware(&mesh);
    if !scale_aware.valid {
        return Err(format!("Candidate failed scale-aware validation: {scale_aware:?}").into());
    }
    let material = if mode == "material" {
        ObjectMaterial {
            base_color: [0.4, 0.7, 0.9, 1.0],
            roughness: 0.42,
            metallic: 0.25,
        }
    } else {
        ObjectMaterial::default()
    };
    let request = ObjectRequest {
        bounds: ObjectBounds {
            min: [-1.; 3],
            max: [1.; 3],
        },
        resolution: [8; 3],
        views: Vec::new(),
        material,
        observations: Vec::new(),
    };
    let export_start = Instant::now();
    let output_name = match mode.as_str() {
        "geometry" => "fractional-surface-v1-aligned-experimental.glb",
        "texture" => "fractional-surface-synthetic-texture-experimental.glb",
        "material" => "fractional-surface-material-experimental.glb",
        "rig_weighted_bind" => "fractional-surface-weighted-bind-experimental.glb",
        "rig_weighted_pose" => "fractional-surface-weighted-pose-experimental.glb",
        _ => "fractional-surface-rig-fixture-experimental.glb",
    };
    let output = Path::new("outputs/step-13").join(output_name);
    let mut atlas_size = None;
    let mut uv_fingerprint = None;
    let mut visible_texels = None;
    let mut projected_faces = None;
    let mut unobserved_faces = None;
    let mut occluded_texels = None;
    let mut uv_integrity = None;
    let bytes = if mode == "texture" {
        let mut rgba = vec![0u8; 256 * 256 * 4];
        for y in 0..256 {
            for x in 0..256 {
                let offset = (y * 256 + x) * 4;
                let color = if (x / 16 + y / 16) % 2 == 0 { 220 } else { 40 };
                rgba[offset..offset + 4].copy_from_slice(&[color, 100, 255 - color, 255]);
            }
        }
        let camera = ObjectPerspectiveCamera {
            origin: [0., 0., -3.],
            right: [1., 0., 0.],
            down: [0., -1., 0.],
            forward: [0., 0., 1.],
            focal: [250., 250.],
            principal: [128., 128.],
            near: 0.1,
        };
        let view = ObjectPerspectiveTextureView {
            id: "synthetic_checkerboard",
            width: 256,
            height: 256,
            rgba: &rgba,
            camera,
        };
        let uv = generate_object_uv_perspective(
            &mesh,
            &view,
            ObjectUvConfig {
                tile_size: 4,
                max_atlas_bytes: 256 * 1048576,
            },
        )?;
        let integrity = validate_object_uv_result(&mesh, &uv)?;
        if !uv.matches_geometry(&mesh) || integrity.face_count != mesh.faces.len() {
            return Err("Candidate UV fingerprint/integrity mismatch".into());
        }
        atlas_size = Some(uv.report.atlas_size);
        uv_fingerprint = Some(uv.report.geometry_fingerprint);
        visible_texels = Some(uv.report.visible_texels);
        projected_faces = Some(uv.report.projected_faces);
        unobserved_faces = Some(uv.report.unobserved_faces);
        occluded_texels = Some(uv.report.occluded_texels);
        uv_integrity = Some(integrity);
        write_object_glb_streaming(&output, &request, &mesh, &uv, None, None)?;
        fs::metadata(&output)?.len() as usize
    } else {
        let identity = [
            1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
        ];
        let rig = if mode.starts_with("rig_weighted") {
            let child_local = [
                1.,
                0.,
                0.,
                0.,
                0.,
                1.,
                0.,
                0.,
                0.,
                0.,
                1.,
                0.,
                if mode == "rig_weighted_pose" {
                    0.2
                } else {
                    0.0
                },
                0.25,
                0.0,
                1.,
            ];
            let child_inverse_bind = [
                1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., -0.25, 0., 1.,
            ];
            let mut joints = Vec::with_capacity(mesh.vertices.len());
            let mut weights = Vec::with_capacity(mesh.vertices.len());
            for point in &mesh.vertices {
                let child_weight = ((point[1] + 1.0) * 0.5).clamp(0.0, 1.0);
                joints.push([0, 1, 0, 0]);
                weights.push([1.0 - child_weight, child_weight, 0.0, 0.0]);
            }
            Some(ObjectRig {
                joints: vec![
                    ObjectJoint {
                        name: "root".into(),
                        parent: None,
                        local_matrix: identity,
                        inverse_bind_matrix: identity,
                    },
                    ObjectJoint {
                        name: "child".into(),
                        parent: Some(0),
                        local_matrix: child_local,
                        inverse_bind_matrix: child_inverse_bind,
                    },
                ],
                binding: ObjectBinding::Weighted { joints, weights },
            })
        } else if mode == "rig" {
            Some(ObjectRig {
                joints: vec![ObjectJoint {
                    name: "object_joint".into(),
                    parent: None,
                    local_matrix: identity,
                    inverse_bind_matrix: identity,
                }],
                binding: ObjectBinding::Rigid(vec![0; mesh.vertices.len()]),
            })
        } else {
            None
        };
        let glb = export_object_glb_indexed(&request, &mesh, None, rig.as_ref(), None)?;
        write_object_glb_atomic(&output, &glb)?;
        glb.len()
    };
    let export_ms = export_start.elapsed().as_secs_f64() * 1000.0;
    let report = json!({"status":"experimental","mode":mode,"method":"V1-aligned fractional implicit field, existing marching tetrahedra",
        "source":"Step 06 aligned front-mask-u8.bin and relative-thickness-f32.bin",
        "resolution_xyz":[256,384,96],"source_occupancy_difference_voxels":differing,
        "occupied_voxels":occupied,"vertices":mesh.vertices.len(),"triangles":mesh.faces.len(),
        "field_ms":field_ms,"extraction_ms":extraction_ms,"validation_ms":validation_ms,"export_ms":export_ms,
        "total_ms":started.elapsed().as_secs_f64()*1000.0,"peak_working_set_bytes":memory_peaks().0,
        "peak_commit_bytes":memory_peaks().1,"validation":validation,"scale_aware_validation":scale_aware,"glb_bytes":bytes,
        "glb_path":output,"geometry_fingerprint":object_geometry_fingerprint(&mesh),
        "uv_geometry_fingerprint":uv_fingerprint,"atlas_size":atlas_size,"visible_texels":visible_texels,
        "projected_faces":projected_faces,"unobserved_faces":unobserved_faces,
        "occluded_texels":occluded_texels,"uv_integrity":uv_integrity,
        "texture_source":if mode=="texture"{"deterministic 256x256 synthetic checkerboard"}else{"none"},
        "limitations":["Relative silhouette thickness proxy; no measured hidden depth.",
            "Same occupancy signs do not guarantee same zero-crossing position or signed volume."]});
    let report_path =
        Path::new("outputs/step-13").join(format!("fractional-surface-{mode}-integration.json"));
    fs::write(report_path, serde_json::to_vec_pretty(&report)?)?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(windows)]
fn memory_peaks() -> (u64, u64) {
    use std::ffi::c_void;
    #[repr(C)]
    struct Counters {
        cb: u32,
        faults: u32,
        peak_working_set: usize,
        working_set: usize,
        peak_paged: usize,
        paged: usize,
        peak_nonpaged: usize,
        nonpaged: usize,
        pagefile: usize,
        peak_pagefile: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
    }
    #[link(name = "psapi")]
    unsafe extern "system" {
        fn GetProcessMemoryInfo(process: *mut c_void, counters: *mut Counters, cb: u32) -> i32;
    }
    let mut c = Counters {
        cb: std::mem::size_of::<Counters>() as u32,
        faults: 0,
        peak_working_set: 0,
        working_set: 0,
        peak_paged: 0,
        paged: 0,
        peak_nonpaged: 0,
        nonpaged: 0,
        pagefile: 0,
        peak_pagefile: 0,
    };
    unsafe {
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) == 0 {
            (0, 0)
        } else {
            (c.peak_working_set as u64, c.peak_pagefile as u64)
        }
    }
}
#[cfg(not(windows))]
fn memory_peaks() -> (u64, u64) {
    (0, 0)
}
