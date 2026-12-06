use object_engine_core::{
    GeometryEvidence, ObjectBinding, ObjectBounds, ObjectJoint, ObjectMaterial, ObjectMesh,
    ObjectRequest, ObjectRig, export_object_glb_indexed,
    object_core_profile::{ObjectCoreProfile, ObjectQuality},
    object_uv::{
        ObjectPerspectiveCamera, ObjectPerspectiveTextureView, ObjectUvConfig, generate_object_uv,
    },
    write_object_glb_atomic, write_object_glb_streaming,
};
use serde_json::json;
use std::{fs, path::Path, time::Instant};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mode = std::env::args().nth(1).unwrap_or("geometry".into());
    if ![
        "geometry",
        "texture",
        "texture_stream",
        "texture_synthetic_stream",
        "rig",
    ]
    .contains(&mode.as_str())
    {
        return Err(
            "Use geometry, texture, texture_stream, texture_synthetic_stream or rig".into(),
        );
    }
    let prefix = "outputs/step-07/rust-original";
    let positions = fs::read(format!("{prefix}-positions-f32.bin"))?;
    let indices = fs::read(format!("{prefix}-faces-u32.bin"))?;
    if positions.len() % 12 != 0 || indices.len() % 12 != 0 {
        return Err("Invalid saved V1 buffers".into());
    }
    let vertices = positions
        .chunks_exact(12)
        .map(|b| {
            std::array::from_fn(|i| f32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap()))
        })
        .collect();
    let faces: Vec<[u32; 3]> = indices
        .chunks_exact(12)
        .map(|b| {
            std::array::from_fn(|i| u32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap()))
        })
        .collect();
    let mut mesh = ObjectMesh {
        vertices,
        faces,
        evidence: vec![GeometryEvidence::Inferred; indices.len() / 12],
        normals: Vec::new(),
    };
    mesh.recompute_normals();
    mesh.validate()?;
    if mesh.faces.len() != 754_180 {
        return Err("Saved V1 face count mismatch".into());
    }
    let request = ObjectRequest {
        bounds: ObjectBounds {
            min: [-1.; 3],
            max: [1.; 3],
        },
        resolution: [8; 3],
        views: Vec::new(),
        material: ObjectMaterial::default(),
        observations: Vec::new(),
    };
    let mut source_rgba = Vec::new();
    let uv = if mode == "texture_synthetic_stream" {
        source_rgba.resize(256 * 256 * 4, 0);
        for y in 0..256 {
            for x in 0..256 {
                let offset = (y * 256 + x) * 4;
                let color = if (x / 16 + y / 16) % 2 == 0 { 220 } else { 40 };
                source_rgba[offset..offset + 4].copy_from_slice(&[color, 100, 255 - color, 255]);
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
            rgba: &source_rgba,
            camera,
        };
        let mut profile = ObjectCoreProfile::for_quality(ObjectQuality::HighQuality);
        profile.uv_tile_size = 4;
        Some(profile.generate_uv_perspective(&mesh, &view)?.0)
    } else if mode == "texture" || mode == "texture_stream" {
        Some(generate_object_uv(
            &mesh,
            &[],
            ObjectUvConfig {
                tile_size: 4,
                max_atlas_bytes: 256 * 1024 * 1024,
            },
        )?)
    } else {
        None
    };
    let identity = [
        1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
    ];
    let rig = if mode == "rig" {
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
    let start = Instant::now();
    if mode == "texture_stream" || mode == "texture_synthetic_stream" {
        fs::create_dir_all("outputs/step-12")?;
        let path = if mode == "texture_synthetic_stream" {
            "outputs/step-12/v1-streamed-synthetic-texture.glb"
        } else {
            "outputs/step-12/v1-streamed-texture.glb"
        };
        let result = write_object_glb_streaming(
            Path::new(path),
            &request,
            &mesh,
            uv.as_ref().unwrap(),
            None,
            None,
        );
        let report = match result {
            Ok(()) => json!({"mode":mode,"status":"exported","source":"saved_production_v1",
                "source_vertices":mesh.vertices.len(),"source_triangles":mesh.faces.len(),
                "exported_vertices":mesh.faces.len()*3,"exported_triangles":mesh.faces.len(),
                "glb_bytes":fs::metadata(path)?.len(),"path":path,
                "export_ms":start.elapsed().as_secs_f64()*1000.0,
                "peak_working_set_bytes":memory_peaks().0,"peak_commit_bytes":memory_peaks().1,
                "texture_note":if mode=="texture_synthetic_stream"{
                    "Synthetic checkerboard source; not original photo."
                }else{"Transparent per-face baseline atlas; no original photo."}}),
            Err(error) => json!({"mode":mode,"status":"rejected","reason":error,
                "source_triangles":mesh.faces.len(),"export_ms":start.elapsed().as_secs_f64()*1000.0,
                "peak_working_set_bytes":memory_peaks().0,"peak_commit_bytes":memory_peaks().1}),
        };
        let report_path = if mode == "texture_synthetic_stream" {
            "outputs/step-12/v1-streamed-synthetic-texture-report.json"
        } else {
            "outputs/step-12/v1-streamed-texture-report.json"
        };
        fs::write(report_path, serde_json::to_vec_pretty(&report)?)?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    let result = export_object_glb_indexed(&request, &mesh, uv.as_ref(), rig.as_ref(), None);
    let elapsed = start.elapsed().as_secs_f64() * 1000.0;
    fs::create_dir_all("outputs/step-12")?;
    let mut report = json!({"mode":mode,"source":"saved_production_v1","source_vertices":mesh.vertices.len(),
        "source_triangles":mesh.faces.len(),"export_ms":elapsed,
        "peak_working_set_bytes":memory_peaks().0,"peak_commit_bytes":memory_peaks().1,
        "texture_note":if mode=="texture"{"Transparent per-face baseline atlas; no original photo."}else{"No texture."}});
    match result {
        Ok(bytes) => {
            let json_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
            let doc: serde_json::Value = serde_json::from_slice(&bytes[20..20 + json_len])?;
            let vertices: usize = doc["meshes"][0]["primitives"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| {
                    let id = p["attributes"]["POSITION"].as_u64().unwrap() as usize;
                    doc["accessors"][id]["count"].as_u64().unwrap() as usize
                })
                .sum();
            let path = format!("outputs/step-12/v1-indexed-{mode}.glb");
            write_object_glb_atomic(Path::new(&path), &bytes)?;
            report["status"] = json!("exported");
            report["glb_bytes"] = json!(bytes.len());
            report["exported_vertices"] = json!(vertices);
            report["exported_triangles"] = json!(mesh.faces.len());
            report["path"] = json!(path);
        }
        Err(error) => {
            report["status"] = json!("rejected");
            report["reason"] = json!(error);
        }
    }
    fs::write(
        format!("outputs/step-12/v1-indexed-{mode}-report.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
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
