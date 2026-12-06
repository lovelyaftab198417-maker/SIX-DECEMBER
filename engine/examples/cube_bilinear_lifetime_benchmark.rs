//! Experimental 96-layer cube contour benchmark; never selects the production extractor.
use object_engine_core::{
    MeshLimits, ObjectBounds, ObjectField,
    object_cube_experiment::{extract_cube_surface_bilinear_best_fan, orient_closed_cube_mesh},
    object_geometry::validate_geometry,
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufWriter, Write},
    time::Instant,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let report: Value =
        serde_json::from_slice(&fs::read("outputs/step-06/object-volume-report.json")?)?;
    let shape = &report["shape_yxz"];
    let ny = shape[0].as_u64().ok_or("height")? as usize;
    let nx = shape[1].as_u64().ok_or("width")? as usize;
    let nz = shape[2].as_u64().ok_or("depth")? as usize;
    if (nx, ny, nz) != (256, 384, 96) {
        return Err("Only the fixed current 96-layer sample is supported".into());
    }
    let bits = fs::read("outputs/step-07/source-volume-bits.bin")?;
    if bits.len() != (nx * ny * nz + 7) / 8 {
        return Err("Invalid source bit count".into());
    }
    let sample = |i: usize| bits[i / 8] & (1 << (i % 8)) != 0;
    let dimensions = [nx, ny, nz];
    let spacing = [2.0 / nx as f32, 2.0 / ny as f32, 2.0 / nz as f32];
    let mut field = ObjectField {
        values: vec![-1.0; (nx + 2) * (ny + 2) * (nz + 2)],
        shape: [nx + 2, ny + 2, nz + 2],
        bounds: ObjectBounds {
            min: std::array::from_fn(|a| -1.0 + spacing[a] * 0.5),
            max: std::array::from_fn(|a| 1.0 + spacing[a] * 0.5),
        },
        resolution: dimensions,
    };
    for y in 0..ny {
        for x in 0..nx {
            for z in 0..nz {
                if sample((y * nx + x) * nz + z) {
                    let i = field.index(x + 1, ny - y, z + 1);
                    field.values[i] = 1.0;
                }
            }
        }
    }
    let started = Instant::now();
    let mut mesh = extract_cube_surface_bilinear_best_fan(
        &field,
        MeshLimits {
            max_vertices: 2_000_000,
            max_faces: 4_000_000,
        },
        None,
    )?;
    drop(field);
    orient_closed_cube_mesh(&mut mesh)?;
    let extraction_ms = started.elapsed().as_secs_f64() * 1000.0;
    let validation_start = Instant::now();
    let validation = validate_geometry(&mesh);
    let validation_ms = validation_start.elapsed().as_secs_f64() * 1000.0;
    let peak = peak_rss();
    let mut vertices = BufWriter::new(fs::File::create(
        "outputs/step-07/cube-bilinear-best-lifetime-experimental-positions-f32.bin",
    )?);
    for point in &mesh.vertices {
        for coordinate in point {
            vertices.write_all(&coordinate.to_le_bytes())?;
        }
    }
    let mut faces = BufWriter::new(fs::File::create(
        "outputs/step-07/cube-bilinear-best-lifetime-experimental-faces-u32.bin",
    )?);
    for face in &mesh.faces {
        for index in face {
            faces.write_all(&index.to_le_bytes())?;
        }
    }
    let result = json!({"method":"experimental_bilinear_best_fan_not_mc33",
        "source":"production_v1_96_layer_binary_field","vertices":mesh.vertices.len(),"faces":mesh.faces.len(),
        "extraction_ms":extraction_ms,"validation_ms":validation_ms,"peak_native_process_rss_bytes":peak,
        "validation":validation,"production_selected":false,
        "limitations":["Face ambiguity is resolved consistently, but interior ambiguity is not proven for all configurations.",
            "No extraction memory budget is enforced in this standalone experiment."]});
    fs::write(
        "outputs/step-07/cube-bilinear-best-lifetime-experimental-report.json",
        serde_json::to_vec_pretty(&result)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

#[cfg(windows)]
fn peak_rss() -> u64 {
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
        fn GetLastError() -> u32;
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
            eprintln!(
                "GetProcessMemoryInfo failed with Windows error {}, buffer {}",
                GetLastError(),
                counters.cb
            );
            0
        } else {
            counters.peak_working_set as u64
        }
    }
}
#[cfg(not(windows))]
fn peak_rss() -> u64 {
    0
}
