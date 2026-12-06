//! Read-only seam planning on the saved validated Step 07 production V1 mesh.
use object_engine_core::{
    GeometryEvidence, ObjectMesh,
    object_uv::{
        ObjectPerspectiveCamera, ObjectPerspectiveTextureView, bake_adaptive_chart_perspective,
        reconcile_adaptive_chart_edges,
    },
    object_uv_charts::{
        ObjectAdaptiveAtlas, ObjectChartConfig, generate_adaptive_object_chart_uv,
        generate_object_chart_uv, split_object_uv_charts,
    },
    object_uv_seams::{ObjectSeamMode, plan_object_uv_seams},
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
    let prefix = "outputs/step-07/rust-original";
    let vertices = triples(&format!("{prefix}-positions-f32.bin"))?;
    let faces = faces(&format!("{prefix}-faces-u32.bin"))?;
    let mut mesh = ObjectMesh {
        vertices,
        evidence: vec![GeometryEvidence::Inferred; faces.len()],
        faces,
        normals: Vec::new(),
    };
    mesh.recompute_normals();
    let mode = match std::env::args().nth(1).as_deref() {
        Some("original") => ObjectSeamMode::Original,
        Some("balanced") => ObjectSeamMode::Balanced,
        Some("high_quality") => ObjectSeamMode::HighQuality,
        _ => return Err("Pass original, balanced or high_quality".into()),
    };
    let baseline = working_set();
    let start = Instant::now();
    let plan = plan_object_uv_seams(&mesh, mode, None)?;
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    let angles_2_to_8 = plan
        .edges
        .iter()
        .filter(|edge| {
            edge.dihedral_degrees
                .is_some_and(|angle| angle > 2.0 && angle <= 8.0)
        })
        .count();
    let mut chart_sizes = vec![0u64; plan.chart_count as usize];
    for chart in &plan.face_chart_ids {
        chart_sizes[*chart as usize] += 1;
    }
    let largest_chart = chart_sizes.iter().copied().max().unwrap_or(0);
    let required_overlap_pairs: u64 = chart_sizes
        .iter()
        .map(|size| size.saturating_mul(size.saturating_sub(1)) / 2)
        .sum();
    let chart_attempt = std::env::args().nth(2).as_deref() == Some("chart");
    let operation = std::env::args().nth(2);
    let seam_candidate = matches!(
        operation.as_deref(),
        Some("seam" | "seam_reverse" | "seam_offset" | "seam_diagonal" | "seam_gradient")
    );
    let split_attempt = matches!(
        operation.as_deref(),
        Some("split" | "adaptive" | "bake" | "gradient")
    ) || seam_candidate;
    let split_result = if split_attempt {
        let start = Instant::now();
        let split = split_object_uv_charts(&mesh, &plan, 512.0, 128, 16_384)?;
        let atlas = if matches!(operation.as_deref(), Some("adaptive" | "bake" | "gradient"))
            || seam_candidate
        {
            Some(
                match generate_adaptive_object_chart_uv(
                    &mesh,
                    &split,
                    512.0,
                    2,
                    4096,
                    256 * 1024 * 1024,
                    2_000_000,
                    12.0,
                ) {
                    Ok(mut uv) => {
                        let coordinate_ms = start.elapsed().as_secs_f64() * 1000.0;
                        let shared_uv_audit = uv_continuity(&mesh, &plan, &uv, false);
                        let baked = if matches!(operation.as_deref(), Some("bake" | "gradient"))
                            || seam_candidate
                        {
                            let mut rgba = vec![0u8; 256 * 256 * 4];
                            for y in 0..256 {
                                for x in 0..256 {
                                    let at = (y * 256 + x) * 4;
                                    let color = if matches!(
                                        operation.as_deref(),
                                        Some("gradient" | "seam_gradient")
                                    ) {
                                        [x as u8, y as u8, ((x + y) / 2) as u8, 255]
                                    } else {
                                        let c = if operation.as_deref() == Some("seam_diagonal") {
                                            if ((x + y) / 16) % 2 == 0 { 220 } else { 40 }
                                        } else if operation.as_deref() == Some("seam_offset") {
                                            if (((x + 7) / 16) + ((y + 5) / 16)) % 2 == 0 {
                                                220
                                            } else {
                                                40
                                            }
                                        } else if (x / 16 + y / 16) % 2 == 0 {
                                            220
                                        } else {
                                            40
                                        };
                                        [c, 100, 255 - c, 255]
                                    };
                                    rgba[at..at + 4].copy_from_slice(&color);
                                }
                            }
                            let view = ObjectPerspectiveTextureView {
                                id: if matches!(
                                    operation.as_deref(),
                                    Some("gradient" | "seam_gradient")
                                ) {
                                    "synthetic_gradient"
                                } else {
                                    "synthetic_checkerboard"
                                },
                                width: 256,
                                height: 256,
                                rgba: &rgba,
                                camera: ObjectPerspectiveCamera {
                                    origin: [0., 0., -3.],
                                    right: [1., 0., 0.],
                                    down: [0., -1., 0.],
                                    forward: [0., 0., 1.],
                                    focal: [250., 250.],
                                    principal: [128., 128.],
                                    near: 0.1,
                                },
                            };
                            let bake =
                                bake_adaptive_chart_perspective(&mesh, &mut uv, &view, 2, None)?;
                            fs::create_dir_all("outputs/step-08")?;
                            let name = match operation.as_deref() {
                                Some("gradient" | "seam_gradient") => "gradient",
                                Some("seam_offset") => "checkerboard-offset",
                                Some("seam_diagonal") => "checkerboard-diagonal",
                                _ => "checkerboard",
                            };
                            fs::write(
                                format!("outputs/step-08/v1-chart-adaptive-{name}-rgba.bin"),
                                &uv.atlas_rgba,
                            )?;
                            let file = fs::File::create(format!(
                                "outputs/step-08/v1-chart-adaptive-{name}-atlas.png"
                            ))?;
                            let mut encoder = png::Encoder::new(
                                file,
                                uv.report.atlas_size[0],
                                uv.report.atlas_size[1],
                            );
                            encoder.set_color(png::ColorType::Rgba);
                            encoder.set_depth(png::BitDepth::Eight);
                            let mut writer = encoder.write_header()?;
                            writer.write_image_data(&uv.atlas_rgba)?;
                            writer.finish()?;
                            fs::write(
                                format!("outputs/step-08/v1-chart-adaptive-{name}-provenance.bin"),
                                &uv.texture_provenance,
                            )?;
                            if name == "checkerboard" {
                                let mut bytes = Vec::with_capacity(uv.face_corner_uvs.len() * 24);
                                for face in &uv.face_corner_uvs {
                                    for corner in face {
                                        for value in corner {
                                            bytes.extend_from_slice(&value.to_le_bytes());
                                        }
                                    }
                                }
                                fs::write("outputs/step-08/v1-chart-adaptive-uv-f32.bin", bytes)?;
                                let mut ids = Vec::with_capacity(uv.face_chart_ids.len() * 4);
                                for id in &uv.face_chart_ids {
                                    ids.extend_from_slice(&id.to_le_bytes());
                                }
                                fs::write(
                                    "outputs/step-08/v1-chart-adaptive-chart-ids-u32.bin",
                                    ids,
                                )?;
                                let mut rects = Vec::with_capacity(uv.chart_rects.len() * 16);
                                for rect in &uv.chart_rects {
                                    for value in rect {
                                        rects.extend_from_slice(&value.to_le_bytes());
                                    }
                                }
                                fs::write(
                                    "outputs/step-08/v1-chart-adaptive-rects-u32.bin",
                                    rects,
                                )?;
                            }
                            let baseline_continuity = uv_continuity(&mesh, &plan, &uv, true);
                            let candidate = if seam_candidate {
                                let start = Instant::now();
                                let reversed;
                                let edges = if operation.as_deref() == Some("seam_reverse") {
                                    reversed = plan.edges.iter().rev().cloned().collect::<Vec<_>>();
                                    &reversed
                                } else {
                                    &plan.edges
                                };
                                let repair = reconcile_adaptive_chart_edges(
                                    &mesh, &mut uv, edges, &view, 2, None,
                                )?;
                                let independent_after = uv_continuity(&mesh, &plan, &uv, true);
                                let suffix = if operation.as_deref() == Some("seam_reverse") {
                                    "checkerboard-reverse"
                                } else {
                                    name
                                };
                                fs::write(
                                    format!(
                                        "outputs/step-08/v1-chart-seam-candidate-{suffix}-rgba.bin"
                                    ),
                                    &uv.atlas_rgba,
                                )?;
                                fs::write(
                                    format!(
                                        "outputs/step-08/v1-chart-seam-candidate-{suffix}-provenance.bin"
                                    ),
                                    &uv.texture_provenance,
                                )?;
                                Some(
                                    json!({"repair":repair,"independent_after":independent_after,
                                "elapsed_ms":start.elapsed().as_secs_f64()*1000.0}),
                                )
                            } else {
                                None
                            };
                            Some(json!({"bake":bake,
                            "texture_continuity":baseline_continuity,"seam_candidate":candidate}))
                        } else {
                            None
                        };
                        json!({"status":"accepted_experimental_coordinates",
                        "report":uv.report,"coordinate_ms":coordinate_ms,
                        "shared_uv_continuity":shared_uv_audit,
                        "bake":baked,"elapsed_ms":start.elapsed().as_secs_f64()*1000.0,
                        "peak_process_rss_bytes":peak_rss(),
                        "peak_process_commit_bytes":peak_commit()})
                    }
                    Err(error) => json!({"status":"rejected","reason":error,
                    "elapsed_ms":start.elapsed().as_secs_f64()*1000.0,
                    "peak_process_rss_bytes":peak_rss()}),
                },
            )
        } else {
            None
        };
        Some(
            json!({"status":"split_plan_only","texels_per_world_unit":512.0,
            "max_chart_span_px":128,"max_chart_area_px":16_384,
            "elapsed_ms":start.elapsed().as_secs_f64()*1000.0,
            "peak_process_rss_bytes":peak_rss(),"adaptive_atlas":atlas,"report":{
                "geometry_fingerprint":split.geometry_fingerprint,
                "proposed_charts":split.proposed_charts,
                "applied_charts":split.applied_charts,
                "chart_splits":split.chart_splits,
                "applied_seam_edges":split.applied_seam_edges,
                "largest_chart_faces":split.largest_chart_faces}}),
        )
    } else {
        None
    };
    let chart_result = if chart_attempt {
        let start = Instant::now();
        let candidate = generate_object_chart_uv(
            &mesh,
            &plan,
            ObjectChartConfig {
                tile_size: 8,
                padding: 1,
                max_atlas_bytes: 128 * 1024 * 1024,
                max_overlap_pairs: 2_000_000,
                max_shape_stretch: 12.0,
            },
        );
        Some(match candidate {
            Ok(uv) => json!({"status":"accepted_experimental_candidate",
                "elapsed_ms":start.elapsed().as_secs_f64()*1000.0,
                "report":uv.report}),
            Err(error) => json!({"status":"rejected","reason":error,
                "elapsed_ms":start.elapsed().as_secs_f64()*1000.0}),
        })
    } else {
        None
    };
    let report = json!({"fixture":"saved_step07_production_v1_geometry",
        "mode":mode,"mesh_faces":mesh.faces.len(),"mesh_vertices":mesh.vertices.len(),
        "chart_count":plan.chart_count,"connected_components":plan.connected_components,
        "shared_edges":plan.shared_edges,"sharp_edges":plan.sharp_edges,
        "boundary_edges":plan.boundary_edges,"non_manifold_edges":plan.non_manifold_edges,
        "seam_edges":plan.seam_edges,"seam_length":plan.seam_length,
        "adjacent_angles_above_2_up_to_8_degrees":angles_2_to_8,
        "largest_proposed_chart_faces":largest_chart,
        "full_pairwise_overlap_checks_needed":required_overlap_pairs,
        "planning_ms":ms,"rss_before_planning_bytes":baseline,
        "rss_after_planning_bytes":working_set(),"process_peak_rss_bytes":peak_rss(),
        "chart_attempt":chart_result,"split_attempt":split_result,
        "limitations":plan.limitations});
    fs::create_dir_all("outputs/step-08")?;
    let name = match mode {
        ObjectSeamMode::Original => "original",
        ObjectSeamMode::Balanced => "balanced",
        ObjectSeamMode::HighQuality => "high_quality",
    };
    let filename = if chart_attempt {
        format!("v1-chart-candidate-{name}.json")
    } else if operation.as_deref() == Some("bake") {
        format!("v1-chart-baked-{name}.json")
    } else if seam_candidate {
        format!(
            "v1-chart-seam-candidate-{}.json",
            match operation.as_deref() {
                Some("seam_reverse") => "checkerboard-reverse",
                Some("seam_gradient") => "gradient",
                Some("seam_offset") => "checkerboard-offset",
                Some("seam_diagonal") => "checkerboard-diagonal",
                _ => "checkerboard",
            }
        )
    } else if operation.as_deref() == Some("gradient") {
        format!("v1-chart-gradient-{name}.json")
    } else if operation.as_deref() == Some("adaptive") {
        format!("v1-chart-adaptive-{name}.json")
    } else if split_attempt {
        format!("v1-chart-split-{name}.json")
    } else {
        format!("v1-seam-plan-compact-{name}.json")
    };
    fs::write(
        format!("outputs/step-08/{filename}"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
fn uv_continuity(
    mesh: &ObjectMesh,
    plan: &object_engine_core::object_uv_seams::ObjectUvSeamPlan,
    uv: &ObjectAdaptiveAtlas,
    texture: bool,
) -> serde_json::Value {
    let [width, height] = uv.report.atlas_size;
    let mut shared_edges = 0u64;
    let mut uv_errors = 0u64;
    let mut seam_samples = 0u64;
    let mut color_errors = 0u64;
    let mut unavailable = 0u64;
    let mut mismatch_examples = Vec::new();
    for edge in &plan.edges {
        if edge.face_count != 2 {
            continue;
        }
        let [a, b] = edge.faces.map(|face| face as usize);
        if uv.face_chart_ids[a] == uv.face_chart_ids[b] {
            shared_edges += 1;
            for vertex in edge.vertices {
                let ia = mesh.faces[a].iter().position(|v| *v == vertex).unwrap();
                let ib = mesh.faces[b].iter().position(|v| *v == vertex).unwrap();
                let pa = uv.face_corner_uvs[a][ia];
                let pb = uv.face_corner_uvs[b][ib];
                if (pa[0] - pb[0]).abs() > 1e-6 || (pa[1] - pb[1]).abs() > 1e-6 {
                    uv_errors += 1;
                }
            }
        } else if texture {
            let sample = |face: usize| -> Option<([u8; 4], [usize; 2])> {
                let points = edge.vertices.map(|vertex| {
                    let index = mesh.faces[face].iter().position(|v| *v == vertex).unwrap();
                    uv.face_corner_uvs[face][index]
                });
                let u = (points[0][0] + points[1][0]) * 0.5;
                let v = (points[0][1] + points[1][1]) * 0.5;
                let x = (u * width as f32).round().clamp(0.0, (width - 1) as f32) as usize;
                let y = ((1.0 - v) * height as f32)
                    .round()
                    .clamp(0.0, (height - 1) as f32) as usize;
                let pixel = y * width as usize + x;
                if uv.texture_provenance[pixel] != 1 {
                    return None;
                }
                let color = uv.atlas_rgba[pixel * 4..pixel * 4 + 4].try_into().ok()?;
                Some((color, [x, y]))
            };
            match (sample(a), sample(b)) {
                (Some((left, xy_a)), Some((right, xy_b))) => {
                    seam_samples += 1;
                    if (0..3).any(|c| left[c].abs_diff(right[c]) > 8) {
                        color_errors += 1;
                        if mismatch_examples.len() < 24 {
                            let point = edge.vertices.map(|i| mesh.vertices[i as usize]);
                            let middle = std::array::from_fn::<_, 3, _>(|i| {
                                (point[0][i] + point[1][i]) * 0.5
                            });
                            let z = middle[2] + 3.0;
                            let source_xy = [
                                250.0 * middle[0] / z + 128.0,
                                -250.0 * middle[1] / z + 128.0,
                            ];
                            mismatch_examples.push(json!({"faces":edge.faces,
                                "source_xy":source_xy,"atlas_xy":[xy_a,xy_b],
                                "colors":[left,right]}));
                        }
                    }
                }
                _ => unavailable += 1,
            }
        }
    }
    json!({"shared_edges_checked":shared_edges,"shared_uv_endpoint_errors":uv_errors,
        "directly_sampled_seam_pairs":seam_samples,
        "seam_color_delta_over_8":color_errors,
        "unavailable_or_unobserved_seam_pairs":unavailable,
        "mismatch_examples":mismatch_examples})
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
#[cfg(windows)]
fn working_set() -> u64 {
    memory().0
}
#[cfg(windows)]
fn peak_rss() -> u64 {
    memory().1
}
#[cfg(windows)]
fn peak_commit() -> u64 {
    memory().2
}
#[cfg(not(windows))]
fn working_set() -> u64 {
    0
}
#[cfg(not(windows))]
fn peak_rss() -> u64 {
    0
}
#[cfg(not(windows))]
fn peak_commit() -> u64 {
    0
}
