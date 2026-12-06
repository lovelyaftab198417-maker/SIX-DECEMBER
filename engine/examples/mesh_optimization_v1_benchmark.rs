use object_engine_core::{
    GeometryEvidence, ObjectMesh, object_mesh_optimization::optimize_object_buffers,
};
use serde_json::json;
use std::{fs, time::Instant};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let started = Instant::now();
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
    let original_vertices = mesh.vertices.len();
    let original_faces = mesh.faces.len();
    if original_faces != 754_180 {
        return Err("Saved V1 face count differs from benchmark contract".into());
    }
    let original_bytes = mesh.vertices.len() * 24 + mesh.faces.len() * 12;
    let expanded_render_bytes = original_faces * 3 * 32;
    let optimize_started = Instant::now();
    let optimized = optimize_object_buffers(&mesh, None, None, None, 256 * 1024 * 1024, None)?;
    let processing_ms = optimize_started.elapsed().as_secs_f64() * 1000.0;
    let report = json!({"source":"saved_production_v1","uv":"none; UV baseline not benchmarked",
        "original_vertices":original_vertices,"optimized_vertices":optimized.positions.len(),
        "original_triangles":original_faces,"optimized_triangles":optimized.indices.len()/3,
        "original_mesh_buffer_bytes":original_bytes,"expanded_render_buffer_bytes":expanded_render_bytes,
        "optimized_render_buffer_bytes":optimized.buffer_bytes(),
        "optimization_ms":processing_ms,"load_and_optimization_ms":started.elapsed().as_secs_f64()*1000.0,
        "peak_working_set_bytes":memory_peaks().0,"peak_commit_bytes":memory_peaks().1,
        "geometry_deviation":0.0,"notes":"Exact source-index and attribute validation; no simplification."});
    fs::create_dir_all("outputs/step-11")?;
    fs::write(
        "outputs/step-11/v1-mesh-optimization-report.json",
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
