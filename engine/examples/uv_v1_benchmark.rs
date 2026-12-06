//! Step 08 isolated atlas baseline on the saved, validated Step 07 V1 mesh.
use object_engine_core::{
    GeometryEvidence, ObjectMesh,
    object_core_profile::{ObjectCoreProfile, ObjectQuality},
    object_geometry::validate_geometry,
    object_uv::{
        ObjectPerspectiveCamera, ObjectPerspectiveTextureView, ObjectUvConfig, generate_object_uv,
    },
    object_uv_seams::validate_object_uv_result,
};
use serde_json::json;
use std::{fs, time::Instant};

fn triples(path: &str) -> Result<Vec<[f32; 3]>, Box<dyn std::error::Error>> {
    let bytes = fs::read(path)?;
    if bytes.len() % 12 != 0 {
        return Err("Invalid position buffer length".into());
    }
    Ok(bytes
        .chunks_exact(12)
        .map(|chunk| {
            std::array::from_fn(|axis| {
                f32::from_le_bytes(chunk[axis * 4..axis * 4 + 4].try_into().unwrap())
            })
        })
        .collect())
}
fn faces(path: &str) -> Result<Vec<[u32; 3]>, Box<dyn std::error::Error>> {
    let bytes = fs::read(path)?;
    if bytes.len() % 12 != 0 {
        return Err("Invalid face buffer length".into());
    }
    Ok(bytes
        .chunks_exact(12)
        .map(|chunk| {
            std::array::from_fn(|axis| {
                u32::from_le_bytes(chunk[axis * 4..axis * 4 + 4].try_into().unwrap())
            })
        })
        .collect())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let option = std::env::args().nth(1);
    let candidate = option.as_deref() == Some("candidate");
    let synthetic = option.as_deref() == Some("synthetic");
    let prefix = if candidate {
        "outputs/step-07/cube-bilinear-best-checked-experimental"
    } else {
        "outputs/step-07/rust-original"
    };
    let vertices = triples(&format!("{prefix}-positions-f32.bin"))?;
    let faces = faces(&format!("{prefix}-faces-u32.bin"))?;
    let mut mesh = ObjectMesh {
        vertices,
        evidence: vec![GeometryEvidence::Inferred; faces.len()],
        faces,
        normals: Vec::new(),
    };
    mesh.recompute_normals();
    let quality = validate_geometry(&mesh);
    if !quality.valid {
        return Err("Saved V1 geometry failed validation".into());
    }
    let start = Instant::now();
    let mut source_rgba = vec![0u8; 256 * 256 * 4];
    if synthetic {
        for y in 0..256 {
            for x in 0..256 {
                let offset = (y * 256 + x) * 4;
                let color = if (x / 16 + y / 16) % 2 == 0 { 220 } else { 40 };
                source_rgba[offset..offset + 4].copy_from_slice(&[color, 100, 255 - color, 255]);
            }
        }
    }
    let (uv, profile_estimate) = if synthetic {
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
            rgba: &source_rgba,
            camera,
        };
        let mut profile = ObjectCoreProfile::for_quality(ObjectQuality::HighQuality);
        profile.uv_tile_size = 4; // Explicitly retain the saved V1 baseline atlas resolution.
        let (result, estimate) = profile.generate_uv_perspective(&mesh, &view)?;
        (result, Some(estimate))
    } else {
        (
            generate_object_uv(
                &mesh,
                &[],
                ObjectUvConfig {
                    tile_size: 4,
                    max_atlas_bytes: 128 * 1024 * 1024,
                },
            )?,
            None,
        )
    };
    let uv_ms = start.elapsed().as_secs_f64() * 1000.0;
    let uv_integrity = validate_object_uv_result(&mesh, &uv)?;
    let png = uv.png()?;
    let end_to_end_ms = start.elapsed().as_secs_f64() * 1000.0;
    fs::create_dir_all("outputs/step-08")?;
    let name = if candidate {
        "experimental_v2_sample"
    } else if synthetic {
        "production_v1_synthetic_texture_profiled"
    } else {
        "production_v1_sample"
    };
    fs::write(format!("outputs/step-08/{name}-atlas.png"), &png)?;
    let result = json!({"source":name,
        "mesh_vertices":mesh.vertices.len(),"mesh_faces":mesh.faces.len(),
        "mesh_validation":quality,"uv_report":uv.report,"uv_integrity":uv_integrity,
        "uv_processing_ms":uv_ms,"end_to_end_uv_integrity_png_ms":end_to_end_ms,
        "profile_preflight_estimate":profile_estimate,"atlas_png_bytes":png.len(),
        "native_peak_process_rss_bytes":memory_peaks().0,
        "native_peak_process_commit_bytes":memory_peaks().1,
        "limitations":[if synthetic{"Synthetic checkerboard texture, not the original Step 01 photograph."}
            else{"No source RGBA views supplied; atlas remains transparent and unobserved."},
            "One island per face is a baseline, not optimized production unwrapping."]});
    fs::write(
        format!("outputs/step-08/{name}-report.json"),
        serde_json::to_vec_pretty(&result)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&result)?);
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
    let mut counters = Counters {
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
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) == 0 {
            (0, 0)
        } else {
            (
                counters.peak_working_set as u64,
                counters.peak_pagefile as u64,
            )
        }
    }
}
#[cfg(not(windows))]
fn memory_peaks() -> (u64, u64) {
    (0, 0)
}
