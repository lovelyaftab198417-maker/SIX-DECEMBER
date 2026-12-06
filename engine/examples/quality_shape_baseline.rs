//! Reproducible synthetic baseline for the first universal lab acceptance step.
use object_engine_core::object_quality::{QualityView, reconstruct_quality_to_path};
use object_engine_core::{
    ObjectBounds, ObjectMaterial, ObjectProjection, ObjectRequest, ObjectView, ScaleMethod,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, sync::atomic::AtomicBool};

fn view(id: &str, shape: &str, side: bool) -> (ObjectView, QualityView) {
    let mut alpha = Vec::with_capacity(32 * 32);
    let mut rgba = Vec::with_capacity(32 * 32 * 4);
    for y in 0..32_i32 {
        for x in 0..32_i32 {
            let inside = match shape {
                "round" => (x - 16).pow(2) + (y - 16).pow(2) < 100,
                "wide_box" => (3..29).contains(&x) && (10..22).contains(&y),
                "tall_bar" => (11..21).contains(&x) && (2..30).contains(&y),
                _ => unreachable!(),
            };
            let a = if inside { 255 } else { 0 };
            alpha.push(a);
            rgba.extend_from_slice(&[200, 80, 20, a]);
        }
    }
    let projection = if side {
        ObjectProjection {
            horizontal: [0.0, 0.0, -1.0],
            vertical: [0.0, 1.0, 0.0],
            outward: [1.0, 0.0, 0.0],
            horizontal_range: [-1.0, 1.0],
            vertical_range: [-1.0, 1.0],
        }
    } else {
        ObjectProjection {
            horizontal: [1.0, 0.0, 0.0],
            vertical: [0.0, 1.0, 0.0],
            outward: [0.0, 0.0, 1.0],
            horizontal_range: [-1.0, 1.0],
            vertical_range: [-1.0, 1.0],
        }
    };
    (
        ObjectView {
            id: id.into(),
            width: 32,
            height: 32,
            alpha,
            png: None,
            projection,
            source_hash: None,
            scale_method: ScaleMethod::Unknown,
            scale_uncertainty: None,
            reference_measurement: None,
        },
        QualityView {
            rgba,
            supplied_mask: None,
        },
    )
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let output = PathBuf::from("outputs/universal-baseline");
    fs::create_dir_all(&output)?;
    let selected = std::env::args().nth(1);
    if let Some(ref case) = selected {
        if !["round", "wide_box", "tall_bar", "round_two_view"].contains(&case.as_str()) {
            return Err(format!("unknown baseline case: {case}").into());
        }
    }
    let mut cases = Vec::new();
    for (name, shape, multi) in [
        ("round", "round", false),
        ("wide_box", "wide_box", false),
        ("tall_bar", "tall_bar", false),
        ("round_two_view", "round", true),
    ] {
        if selected.as_deref().is_some_and(|case| case != name) {
            continue;
        }
        let (front, front_source) = view("front", shape, false);
        let mut views = vec![front];
        let mut sources = vec![front_source];
        if multi {
            let (side, side_source) = view("side", shape, true);
            views.push(side);
            sources.push(side_source);
        }
        let request = ObjectRequest {
            bounds: ObjectBounds {
                min: [-1.0; 3],
                max: [1.0; 3],
            },
            resolution: [16, 16, 16],
            views,
            material: ObjectMaterial::default(),
            observations: Vec::new(),
        };
        let path = output.join(if selected.is_some() {
            format!("{name}-isolated.glb")
        } else {
            format!("{name}.glb")
        });
        let result = reconstruct_quality_to_path(
            &request,
            sources,
            None,
            &path,
            &AtomicBool::new(false),
            "quality",
        )
        .map_err(|e| format!("{name}: {e}"))?;
        let bytes = fs::read(&path)?;
        let metrics: Vec<_> = result
            .metrics
            .iter()
            .map(|m| {
                json!({
                    "stage": m.stage, "elapsed_ms": m.elapsed_ms,
                    "live_owned_bytes": m.live_owned_bytes,
                    "working_set_bytes": m.working_set_bytes,
                    "process_peak_working_set_bytes": m.process_peak_working_set_bytes,
                    "private_commit_bytes": m.private_commit_bytes,
                })
            })
            .collect();
        cases.push(json!({
            "case": name, "shape": shape, "views": if multi { 2 } else { 1 },
            "source": "synthetic 32x32 alpha silhouette", "scale_method": "unknown",
            "glb": path.to_string_lossy(), "glb_bytes": bytes.len(),
            "glb_sha256": format!("{:x}", Sha256::digest(&bytes)),
            "vertices": result.vertices, "faces": result.faces,
            "observed_faces": result.observed_faces, "inferred_faces": result.inferred_faces,
            "geometry_fingerprint": result.geometry_fingerprint,
            "atlas_size": result.atlas_size, "stage_metrics": metrics,
        }));
    }
    let report = json!({
        "scope": "Step 1 synthetic Quality-path baseline; no real-photo or physical-scale acceptance",
        "note": if selected.is_some() { "Fresh-process Windows peak working-set snapshots; sampled at stage boundaries, not a continuous peak profiler." } else { "Cases run sequentially in one process; peak working-set snapshots are cumulative." },
        "cases": cases,
    });
    let report_path =
        output.join(selected.map_or("report.json".into(), |case| format!("report-{case}.json")));
    fs::write(&report_path, serde_json::to_vec_pretty(&report)?)?;
    println!("{}", report_path.display());
    Ok(())
}
