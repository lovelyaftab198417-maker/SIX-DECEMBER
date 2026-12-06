//! Synthetic Step 08-B texture benchmark. Run one atlas size per process.
use object_engine_core::{
    GeometryEvidence, ObjectMesh,
    object_uv::{
        ObjectPerspectiveCamera, ObjectPerspectiveTextureView, ObjectUvConfig,
        generate_object_uv_perspective,
    },
    object_uv_seams::validate_object_uv_result,
};
use serde_json::json;
use std::{env, fs, time::Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let size: usize = env::args()
        .nth(1)
        .ok_or("Pass atlas size: 512, 1024, 2048 or 4096")?
        .parse()?;
    if ![512, 1024, 2048, 4096].contains(&size) {
        return Err("Unsupported atlas benchmark size".into());
    }
    let fixed = env::args().nth(2).as_deref() == Some("fixed");
    let columns = if fixed { 32 } else { size / 128 };
    let tile_size = if fixed { size / 32 } else { 128 };
    let tetra_count = columns * columns / 4;
    let mut mesh = ObjectMesh {
        vertices: Vec::new(),
        faces: Vec::new(),
        normals: Vec::new(),
        evidence: Vec::new(),
    };
    for index in 0..tetra_count {
        let gx = index % columns;
        let gy = index / columns;
        let x = gx as f32 * 1.3;
        let y = gy as f32 * 1.3;
        let base = mesh.vertices.len() as u32;
        mesh.vertices
            .extend([[x, y, 2.], [x + 1., y, 2.], [x, y + 1., 2.], [x, y, 3.]]);
        mesh.faces.extend(
            [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]].map(|face| face.map(|v| v + base)),
        );
        mesh.evidence.extend([GeometryEvidence::Inferred; 4]);
    }
    mesh.recompute_normals();
    let source_size = 256usize;
    let mut rgba = vec![0u8; source_size * source_size * 4];
    for y in 0..source_size {
        for x in 0..source_size {
            let index = (y * source_size + x) * 4;
            let value = if (x / 16 + y / 16) % 2 == 0 { 230 } else { 40 };
            rgba[index..index + 4].copy_from_slice(&[value, 120, 255 - value, 255]);
        }
    }
    let camera = ObjectPerspectiveCamera {
        origin: [-1., -1., -2.],
        right: [1., 0., 0.],
        down: [0., 1., 0.],
        forward: [0., 0., 1.],
        focal: [40., 40.],
        principal: [0., 0.],
        near: 0.1,
    };
    let view = ObjectPerspectiveTextureView {
        id: "synthetic_checkerboard",
        width: source_size as u32,
        height: source_size as u32,
        rgba: &rgba,
        camera,
    };
    let baseline = working_set();
    let start = Instant::now();
    let result = generate_object_uv_perspective(
        &mesh,
        &view,
        ObjectUvConfig {
            tile_size: tile_size as u32,
            max_atlas_bytes: 128 * 1024 * 1024,
        },
    )?;
    let elapsed = start.elapsed().as_secs_f64() * 1000.0;
    let integrity = validate_object_uv_result(&mesh, &result)?;
    let stage_rss = working_set();
    let peak = peak_rss();
    fs::create_dir_all("outputs/step-08")?;
    let report = json!({"fixture":"synthetic_rgba_checkerboard", "atlas_requested":size,
        "fixed_mesh_across_resolutions":fixed,
        "atlas_actual":result.report.atlas_size,"face_count":mesh.faces.len(),
        "uv_processing_ms":elapsed,"rss_before_uv_bytes":baseline,
        "rss_after_uv_bytes":stage_rss,"process_peak_rss_bytes":peak,
        "peak_minus_pre_uv_rss_bytes":peak.saturating_sub(baseline),
        "report":result.report,"uv_integrity":integrity,
        "limitations":["Synthetic texture, not the original Step 01 photo.",
            "Process peak includes startup and fixture creation; peak minus baseline is a process-level estimate, not allocation attribution."]});
    let suffix = if fixed { "fixed-" } else { "" };
    fs::write(
        format!("outputs/step-08/synthetic-visibility-{suffix}{size}.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
#[cfg(windows)]
fn memory() -> (u64, u64) {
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
            (c.working_set as u64, c.peak_working_set as u64)
        }
    }
}
#[cfg(windows)]
fn working_set() -> u64 {
    memory().0
}
#[cfg(windows)]
fn peak_rss() -> u64 {
    memory().1
}
#[cfg(not(windows))]
fn working_set() -> u64 {
    0
}
#[cfg(not(windows))]
fn peak_rss() -> u64 {
    0
}
