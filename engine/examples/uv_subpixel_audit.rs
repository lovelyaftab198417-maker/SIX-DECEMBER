//! Independent 2x2 subpixel raster audit of the saved experimental UV atlas.
use serde_json::json;
use std::{fs, time::Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let start = Instant::now();
    let root = "outputs/step-08/v1-chart-adaptive";
    let bytes = fs::read(format!("{root}-uv-f32.bin"))?;
    let ids_bytes = fs::read(format!("{root}-chart-ids-u32.bin"))?;
    let rect_bytes = fs::read(format!("{root}-rects-u32.bin"))?;
    if bytes.len() % 24 != 0 || ids_bytes.len() * 6 != bytes.len() || rect_bytes.len() % 16 != 0 {
        return Err("Invalid saved UV buffer dimensions".into());
    }
    let uvs: Vec<[[f64; 2]; 3]> = bytes
        .chunks_exact(24)
        .map(|face| {
            std::array::from_fn(|corner| {
                std::array::from_fn(|axis| {
                    let offset = (corner * 2 + axis) * 4;
                    f32::from_le_bytes(face[offset..offset + 4].try_into().unwrap()) as f64
                })
            })
        })
        .collect();
    let ids: Vec<u32> = ids_bytes
        .chunks_exact(4)
        .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
        .collect();
    let rects: Vec<[u32; 4]> = rect_bytes
        .chunks_exact(16)
        .map(|rect| {
            std::array::from_fn(|i| u32::from_le_bytes(rect[i * 4..i * 4 + 4].try_into().unwrap()))
        })
        .collect();
    let report: serde_json::Value =
        serde_json::from_slice(&fs::read("outputs/step-08/v1-chart-baked-balanced.json")?)?;
    let size = &report["split_attempt"]["adaptive_atlas"]["report"]["atlas_size"];
    let width = size[0].as_u64().ok_or("Missing atlas width")? as usize;
    let height = size[1].as_u64().ok_or("Missing atlas height")? as usize;
    let mut groups = vec![Vec::<usize>::new(); rects.len()];
    for (face, &chart) in ids.iter().enumerate() {
        groups
            .get_mut(chart as usize)
            .ok_or("Chart ID exceeds rectangle count")?
            .push(face);
    }
    let mut subpixel_samples = 0u64;
    let mut overlap_samples = 0u64;
    let mut faces_with_samples = 0u64;
    let mut faces_without_samples = 0u64;
    let mut samples_outside_inner = 0u64;
    for (chart, faces) in groups.iter().enumerate() {
        let [rx, ry, rw, rh] = rects[chart];
        if rw == 0
            || rh == 0
            || rx as usize + rw as usize > width
            || ry as usize + rh as usize > height
        {
            return Err("Chart rectangle out of bounds".into());
        }
        let sample_count = (rw as usize)
            .checked_mul(rh as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or("Subpixel buffer overflow")?;
        let mut owner = vec![u32::MAX; sample_count];
        for &face in faces {
            let points = uvs[face].map(|uv| [uv[0] * width as f64, (1.0 - uv[1]) * height as f64]);
            let a = points[0];
            let b = points[1];
            let c = points[2];
            let det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
            if !det.is_finite() || det == 0.0 {
                return Err("Degenerate saved UV face".into());
            }
            let x0 = points
                .iter()
                .map(|p| p[0])
                .fold(f64::INFINITY, f64::min)
                .floor()
                .max(rx as f64) as usize;
            let x1 = points
                .iter()
                .map(|p| p[0])
                .fold(f64::NEG_INFINITY, f64::max)
                .ceil()
                .min((rx + rw - 1) as f64) as usize;
            let y0 = points
                .iter()
                .map(|p| p[1])
                .fold(f64::INFINITY, f64::min)
                .floor()
                .max(ry as f64) as usize;
            let y1 = points
                .iter()
                .map(|p| p[1])
                .fold(f64::NEG_INFINITY, f64::max)
                .ceil()
                .min((ry + rh - 1) as f64) as usize;
            let mut covered = false;
            if x0 <= x1 && y0 <= y1 {
                for y in y0..=y1 {
                    for x in x0..=x1 {
                        for sub in 0..4 {
                            let sx = x as f64 + if sub & 1 == 0 { 0.25 } else { 0.75 };
                            let sy = y as f64 + if sub & 2 == 0 { 0.25 } else { 0.75 };
                            let u =
                                ((sx - a[0]) * (c[1] - a[1]) - (sy - a[1]) * (c[0] - a[0])) / det;
                            let v =
                                ((b[0] - a[0]) * (sy - a[1]) - (b[1] - a[1]) * (sx - a[0])) / det;
                            if u <= 1e-9 || v <= 1e-9 || u + v >= 1.0 - 1e-9 {
                                continue;
                            }
                            covered = true;
                            subpixel_samples += 1;
                            if x < rx as usize + 3
                                || x >= (rx + rw - 3) as usize
                                || y < ry as usize + 3
                                || y >= (ry + rh - 3) as usize
                            {
                                samples_outside_inner += 1;
                            }
                            let offset =
                                (((y - ry as usize) * rw as usize + (x - rx as usize)) * 4) + sub;
                            if owner[offset] != u32::MAX && owner[offset] != face as u32 {
                                overlap_samples += 1;
                            } else {
                                owner[offset] = face as u32;
                            }
                        }
                    }
                }
            }
            if covered {
                faces_with_samples += 1;
            } else {
                faces_without_samples += 1;
            }
        }
    }
    let result = json!({"fixture":"saved_v1_adaptive_uv","subpixel_grid":"2x2",
        "mesh_faces":uvs.len(),"charts":rects.len(),
        "interior_subpixel_samples":subpixel_samples,
        "overlapping_subpixel_samples":overlap_samples,
        "samples_in_reserved_padding":samples_outside_inner,
        "faces_with_interior_subpixel_sample":faces_with_samples,
        "faces_without_interior_subpixel_sample":faces_without_samples,
        "elapsed_ms":start.elapsed().as_secs_f64()*1000.0,
        "limitations":["Finite 2x2 subpixel sampling cannot prove continuous triangle non-overlap.",
            "Faces smaller than the sample grid may have no sampled interior despite valid UV area."]});
    fs::write(
        "outputs/step-08/v1-chart-adaptive-subpixel-audit.json",
        serde_json::to_vec_pretty(&result)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}
