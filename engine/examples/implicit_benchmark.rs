use object_engine_core::{
    MeshLimits, extract_object_surface_with_options,
    object_geometry::validate_geometry_with_threshold,
    object_implicit::{ImplicitConfig, ObjectImplicitField},
};
use serde_json::json;
use std::{
    fs,
    io::{BufWriter, Write},
    path::Path,
    time::Instant,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let layers: u32 = std::env::args()
        .nth(1)
        .ok_or("Usage: implicit_benchmark 96|128|192|256")?
        .parse()?;
    if ![96, 128, 192, 256].contains(&layers) {
        return Err("Unsupported benchmark layer count".into());
    }
    let mask = fs::read("outputs/step-06-refined/front-mask-u8.bin")?;
    let depth_bytes = fs::read("outputs/step-06-refined/relative-thickness-f32.bin")?;
    if depth_bytes.len() != 256 * 384 * 4 {
        return Err("Invalid aligned relative depth".into());
    }
    let depth: Vec<f32> = depth_bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    let validity: Vec<u8> = mask.iter().map(|v| if *v > 0 { 255 } else { 0 }).collect();
    let config = ImplicitConfig {
        dimensions: [256, 384, layers],
        max_bytes: 64 * 1024 * 1024,
        ..ImplicitConfig::default()
    };
    let started = Instant::now();
    let field = ObjectImplicitField::new(&mask, &depth, &validity, &config)?;
    let field_ms = started.elapsed().as_secs_f64() * 1000.0;
    let total = 256 * 384 * layers as usize;
    let mut bits = vec![0u8; (total + 7) / 8];
    let mut occupied = 0u64;
    for y in 0..384usize {
        for x in 0..256usize {
            for z in 0..layers as usize {
                if field.occupancy_at(x, y, z) {
                    let i = (y * 256 + x) * layers as usize + z;
                    bits[i / 8] |= 1 << (i % 8);
                    occupied += 1;
                }
            }
        }
    }
    let occupancy_ms = started.elapsed().as_secs_f64() * 1000.0 - field_ms;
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
    let validation_start = Instant::now();
    let validation = validate_geometry_with_threshold(&mesh, 1e-24);
    let validation_ms = validation_start.elapsed().as_secs_f64() * 1000.0;
    if !validation.valid {
        eprintln!("Refined topology failure: {validation:?}");
        return Err("Refined implicit mesh failed topology validation".into());
    }
    let measured_peak = peak_rss();
    let volume_dir = Path::new("outputs/step-06-refined");
    let mesh_dir = Path::new("outputs/step-07-refined");
    fs::create_dir_all(volume_dir)?;
    fs::create_dir_all(mesh_dir)?;
    fs::write(
        volume_dir.join(format!("occupancy-{layers}-yxz.bits")),
        &bits,
    )?;
    let mut positions = BufWriter::new(fs::File::create(
        mesh_dir.join(format!("geometry-{layers}-positions-f32.bin")),
    )?);
    for point in &mesh.vertices {
        for value in point {
            positions.write_all(&value.to_le_bytes())?;
        }
    }
    let mut faces = BufWriter::new(fs::File::create(
        mesh_dir.join(format!("geometry-{layers}-faces-u32.bin")),
    )?);
    for face in &mesh.faces {
        for index in face {
            faces.write_all(&index.to_le_bytes())?;
        }
    }
    let volume_report = json!({"method":"single_view_continuous_implicit_proxy","axis_order":"YXZ",
        "dimensions":[256,384,layers],"occupied":occupied,"total":total,"bitpacked_bytes":bits.len(),
        "scalar_storage_bytes":field.estimated_storage_bytes(),"relative_depth_units":"proxy",
        "inferred_geometry":true,"observed_views":["front"],"field_ms":field_ms,"occupancy_ms":occupancy_ms,
        "limitations":["Implicit scalar values are continuous but not an exact signed distance field.",
            "Only front silhouette evidence is observed; physical back and sides are not measured."]});
    fs::write(
        volume_dir.join(format!("volume-{layers}-report.json")),
        serde_json::to_vec_pretty(&volume_report)?,
    )?;
    let geometry_report = json!({"method":"on_demand_implicit_marching_tetrahedra","layers":layers,
        "vertices":mesh.vertices.len(),"faces":mesh.faces.len(),"extraction_ms":extraction_ms,
        "validation_ms":validation_ms,"peak_native_process_rss_bytes":measured_peak,"validation":validation,
        "source_volume_report":format!("outputs/step-06-refined/volume-{layers}-report.json"),
        "limitations":["Marching Cubes ambiguity resolution is not implemented; topology-safe tetrahedra remain the extraction algorithm.",
            "This benchmark includes on-demand field evaluation; no full dense 3D Float32 field was allocated."]});
    fs::write(
        mesh_dir.join(format!("geometry-{layers}-report.json")),
        serde_json::to_vec_pretty(&geometry_report)?,
    )?;
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({"volume":volume_report,"geometry":geometry_report}))?
    );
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
