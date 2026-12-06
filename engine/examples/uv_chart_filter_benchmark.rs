use object_engine_core::object_uv::sample_adaptive_chart_trilinear;
use object_engine_core::object_uv_charts::{ObjectAdaptiveAtlas, ObjectAdaptiveAtlasReport};
use std::{fs, time::Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = "outputs/step-08/";
    let fixture = std::env::args().nth(1).unwrap_or_else(|| "gradient".into());
    if fixture != "gradient" && fixture != "checkerboard" {
        return Err("Expected gradient or checkerboard".into());
    }
    let raw = fs::read(format!("{root}v1-chart-adaptive-{fixture}-rgba.bin"))?;
    let rect_bytes = fs::read(format!("{root}v1-chart-adaptive-rects-u32.bin"))?;
    if rect_bytes.len() % 16 != 0 {
        return Err("Invalid chart rectangle buffer".into());
    }
    let rects: Vec<[u32; 4]> = rect_bytes
        .chunks_exact(16)
        .map(|chunk| {
            std::array::from_fn(|index| {
                u32::from_le_bytes(chunk[index * 4..index * 4 + 4].try_into().unwrap())
            })
        })
        .collect();
    let [width, height] = [4096u32, 3306u32];
    if raw.len() != width as usize * height as usize * 4 || rects.len() != 87316 {
        return Err("Saved V1 atlas dimensions or chart count changed".into());
    }
    let atlas = ObjectAdaptiveAtlas {
        face_corner_uvs: vec![],
        face_chart_ids: vec![],
        chart_rects: rects,
        texture_provenance: vec![],
        atlas_rgba: raw,
        report: ObjectAdaptiveAtlasReport {
            geometry_fingerprint: 0,
            uv_fingerprint: 0,
            proposed_charts: 0,
            applied_charts: 87316,
            chart_splits: 0,
            applied_seam_edges: 0,
            largest_chart_faces: 0,
            texels_per_world_unit: 512.,
            atlas_size: [width, height],
            atlas_bytes: width as u64 * height as u64 * 4,
            packed_rect_pixels: 0,
            atlas_utilization: 0.,
            overlap_pairs_checked: 0,
            maximum_shape_stretch: 0.,
            preflight_bytes: 0,
            memory_budget_bytes: 256 * 1024 * 1024,
        },
    };
    let baseline = memory();
    let begin = Instant::now();
    let mut samples = 0u64;
    let mut transparent = 0u64;
    let mut boundary_samples = 0u64;
    let mut boundary_clamp_errors = 0u64;
    for (id, &[x, y, w, h]) in atlas.chart_rects.iter().enumerate() {
        if w == 0 || h == 0 {
            return Err("Empty saved chart".into());
        }
        for point in [
            [x as f32 + w as f32 - 1.5, y as f32 + h as f32 * 0.5],
            [x as f32 + w as f32 * 0.5, y as f32 + h as f32 * 0.5],
            [x as f32 + 0.1, y as f32 + 0.1],
        ] {
            for lod in [0., 0.5, 1., 1.5, 2., 2.5, 3.] {
                let color = sample_adaptive_chart_trilinear(&atlas, id as u32, point, lod)?;
                samples += 1;
                if color[3] == 0 {
                    transparent += 1;
                }
            }
        }
        let edge = [x as f32 + w as f32 - 1., y as f32 + h as f32 * 0.5];
        let outside = [edge[0] + 4., edge[1]];
        boundary_samples += 1;
        if sample_adaptive_chart_trilinear(&atlas, id as u32, edge, 0.)?
            != sample_adaptive_chart_trilinear(&atlas, id as u32, outside, 0.)?
        {
            boundary_clamp_errors += 1;
        }
    }
    let now = memory();
    let result = serde_json::json!({"fixture":format!("saved_v1_{fixture}_atlas"),
        "charts":atlas.chart_rects.len(),"atlas_size":[width,height],
        "virtual_mip_lods_tested":[0.,0.5,1.,1.5,2.,2.5,3.],"samples":samples,
        "boundary_clamp_samples":boundary_samples,"boundary_clamp_errors":boundary_clamp_errors,
        "transparent_samples":transparent,"elapsed_ms":begin.elapsed().as_secs_f64()*1000.,
        "working_set_before_bytes":baseline.0,"working_set_after_bytes":now.0,
        "peak_working_set_bytes":now.1,"peak_process_commit_bytes":now.2,
        "persistent_mip_bytes":0,
        "limitations":["CPU virtual mip sampler; not a GPU or GLB filtering test",
            "Three locations per chart do not establish full texture continuity"]});
    let path = format!("{root}v1-chart-adaptive-{fixture}-chart-filter-benchmark.json");
    fs::write(&path, serde_json::to_vec_pretty(&result)?)?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}
#[cfg(windows)]
fn memory() -> (u64, u64, u64) {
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
            (0, 0, 0)
        } else {
            (
                c.working_set as u64,
                c.peak_working_set as u64,
                c.peak_pagefile as u64,
            )
        }
    }
}
#[cfg(not(windows))]
fn memory() -> (u64, u64, u64) {
    (0, 0, 0)
}
