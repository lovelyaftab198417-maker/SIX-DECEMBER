use object_engine_core::object_geometry::{
    GeometryConfig, GeometryQuality, extract_volume_geometry,
};
use object_engine_core::object_volume::{ObjectVolume, VolumeMetadata, VolumeMode};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufWriter, Write},
    path::Path,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let label = std::env::args().nth(1).unwrap_or_else(|| "original".into());
    let quality = match label.as_str() {
        "original" => GeometryQuality::Original,
        "balanced" => GeometryQuality::Balanced,
        "high_quality" => GeometryQuality::HighQuality,
        _ => return Err("Unknown quality mode".into()),
    };
    let source: Value =
        serde_json::from_slice(&fs::read("outputs/step-06/object-volume-report.json")?)?;
    let shape = &source["shape_yxz"];
    let dimensions = [
        shape[1].as_u64().ok_or("width")? as u32,
        shape[0].as_u64().ok_or("height")? as u32,
        shape[2].as_u64().ok_or("depth")? as u32,
    ];
    let bits = fs::read("outputs/step-07/source-volume-bits.bin")?;
    let occupied = source["occupied"].as_u64().ok_or("occupied")?;
    let volume = ObjectVolume {
        bits,
        evidence: vec![],
        metadata: VolumeMetadata {
            method: VolumeMode::SingleView,
            axis_order: "YXZ".into(),
            coordinate_system: "right_handed_x_right_y_up_z_depth_image_top_left".into(),
            dimensions,
            bounds_min: [-1.0; 3],
            bounds_max: [1.0; 3],
            occupied,
            observed_views: vec!["front".into()],
            inferred_geometry: true,
            observed_empty_voxels: 0,
            inferred_occupied_voxels: occupied,
            unknown_voxels: 0,
            reprojection: vec![],
            estimated_peak_bytes: 0,
            elapsed_ms: 0.0,
            limitations: vec![],
        },
    };
    let budget_mib = std::env::args()
        .nth(2)
        .and_then(|value| value.parse::<usize>().ok());
    let config = GeometryConfig {
        quality,
        max_bytes: budget_mib.unwrap_or(512) * 1048576,
        ..GeometryConfig::default()
    };
    let result = extract_volume_geometry(&volume, &config, None)?;
    let measured_peak = peak_rss();
    if std::env::args().any(|arg| arg == "export") {
        let mut positions = BufWriter::new(fs::File::create(format!(
            "outputs/step-07/rust-{label}-positions-f32.bin"
        ))?);
        for point in &result.mesh.vertices {
            for value in point {
                positions.write_all(&value.to_le_bytes())?;
            }
        }
        let mut faces = BufWriter::new(fs::File::create(format!(
            "outputs/step-07/rust-{label}-faces-u32.bin"
        ))?);
        for face in &result.mesh.faces {
            for index in face {
                faces.write_all(&index.to_le_bytes())?;
            }
        }
    }
    let report = json!({"source":"outputs/step-06/object-volume.npz via source-volume-bits.bin",
        "source_occupied":occupied,"peak_process_rss_bytes":measured_peak,"geometry":result.report});
    let filename = if let Some(budget) = budget_mib {
        format!("outputs/step-07/object-geometry-rust-{label}-{budget}mib-report.json")
    } else {
        format!("outputs/step-07/object-geometry-rust-{label}-report.json")
    };
    let target = Path::new(&filename);
    fs::write(target, serde_json::to_vec_pretty(&report)?)?;
    println!("{}", serde_json::to_string_pretty(&report)?);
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
