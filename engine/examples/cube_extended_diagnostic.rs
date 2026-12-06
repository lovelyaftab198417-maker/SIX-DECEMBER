//! Experimental scalar and multi-cell stress sweep; not a proof of MC33 topology.
use object_engine_core::{
    MeshLimits, ObjectBounds, ObjectField,
    object_cube_experiment::{
        extract_cube_surface_bilinear_best_fan, extract_cube_surface_bilinear_best_fan_checked,
        orient_closed_cube_mesh,
    },
    object_geometry::{validate_geometry, validate_geometry_scale_aware},
};
use serde_json::json;
use std::fs;

fn field(n: usize, seed: u64, pattern: Option<u8>, style: usize) -> ObjectField {
    let dim = n + 2;
    let mut result = ObjectField {
        values: vec![-1.0; dim * dim * dim],
        shape: [dim; 3],
        bounds: ObjectBounds {
            min: [-1.0; 3],
            max: [1.0; 3],
        },
        resolution: [n; 3],
    };
    let mut state = seed;
    for z in 0..n {
        for y in 0..n {
            for x in 0..n {
                let bit = z * 4 + y * 2 + x;
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let inside = pattern
                    .map(|p| p & (1 << bit) != 0)
                    .unwrap_or(state >> 62 == 0);
                let magnitude = match style {
                    0 => 1.0,
                    1 => 1e-4,
                    2 => {
                        if (x + y + z) % 2 == 0 {
                            1e-4
                        } else {
                            1.0
                        }
                    }
                    3 => 0.1 + (state >> 32) as f32 / (u32::MAX as f32) * 2.9,
                    _ => 1.0,
                };
                let index = result.index(x + 1, y + 1, z + 1);
                result.values[index] = if style == 4 && inside {
                    0.0
                } else if style == 5 && inside {
                    -0.0
                } else if inside {
                    magnitude
                } else {
                    -magnitude
                };
            }
        }
    }
    result
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let limits = MeshLimits {
        max_vertices: 100_000,
        max_faces: 200_000,
    };
    if std::env::args().nth(1).as_deref() == Some("multicell_trace") {
        let seed = std::env::args()
            .nth(2)
            .map(|v| v.parse::<u64>())
            .transpose()?
            .unwrap_or(2);
        let shape = std::env::args()
            .nth(3)
            .map(|v| v.parse::<usize>())
            .transpose()?
            .unwrap_or(0);
        if !(0..4).contains(&shape) {
            return Err("shape must be 0..3".into());
        }
        let mut f = field(4, seed, None, 3);
        let mut zero_nodes = Vec::new();
        for z in 2..=if shape == 3 { 3 } else { 2 } {
            for y in 2..=if shape >= 2 { 3 } else { 2 } {
                for x in 2..=if shape >= 1 { 3 } else { 2 } {
                    let i = f.index(x, y, z);
                    f.values[i] = 0.0;
                    zero_nodes.push(
                        json!({"grid_xyz":[x,y,z],"node_id":i,"world_xyz":f.position(x,y,z)}),
                    );
                }
            }
        }
        let raw = extract_cube_surface_bilinear_best_fan(&f, limits, None)?;
        let result = json!({"seed":seed,"shape":shape,"field_shape_xyz":f.shape,
            "scalar_values_xyz_linear":f.values,"zero_nodes":zero_nodes,
            "vertices":raw.vertices,"faces":raw.faces,
            "validation_before_orientation":validate_geometry_scale_aware(&raw)});
        let path = format!("outputs/step-07/cube-multicell-trace-{seed}-{shape}.json");
        fs::write(path, serde_json::to_vec_pretty(&result)?)?;
        println!(
            "seed={seed} shape={shape} vertices={} faces={}",
            raw.vertices.len(),
            raw.faces.len()
        );
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("multicell_zero") {
        let mut valid = 0usize;
        let mut unresolved = Vec::new();
        for seed in 1..=100u64 {
            for shape in 0..4 {
                for signed in [false, true] {
                    let mut f = field(4, seed, None, 3);
                    let mut zero_nodes = Vec::new();
                    for z in 2..=if shape == 3 { 3 } else { 2 } {
                        for y in 2..=if shape >= 2 { 3 } else { 2 } {
                            for x in 2..=if shape >= 1 { 3 } else { 2 } {
                                let i = f.index(x, y, z);
                                f.values[i] = if signed { -0.0 } else { 0.0 };
                                zero_nodes.push(json!({"grid_xyz":[x,y,z],"node_id":i}));
                            }
                        }
                    }
                    let scalar_values = f.values.clone();
                    let result = extract_cube_surface_bilinear_best_fan_checked(f, limits, None);
                    match result {
                        Ok(_) => valid += 1,
                        Err(error) => unresolved.push(json!({"seed":seed,
                "shape":shape,"signed_zero":signed,"zero_nodes":zero_nodes,
                "field_shape_xyz":[6,6,6],"scalar_values_xyz_linear":scalar_values,
                "error":error})),
                    }
                }
            }
        }
        let report = json!({"fixtures":800,"valid_mesh_count":valid,
            "unresolved_count":unresolved.len(),"unresolved":unresolved,
            "shapes":["single_corner","zero_edge","zero_face","zero_cell"]});
        fs::write(
            "outputs/step-07/cube-multicell-zero-diagnostic.json",
            serde_json::to_vec_pretty(&report)?,
        )?;
        println!(
            "multicell_zero_fixtures=800 valid={valid} unresolved={}",
            report["unresolved_count"]
        );
        return Ok(());
    }
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("mixed_zero" | "mixed_zero_checked")
    ) {
        let checked = std::env::args().nth(1).as_deref() == Some("mixed_zero_checked");
        let mut failures = Vec::new();
        let mut valid = 0usize;
        for pattern in 1u16..255 {
            for signed in [false, true] {
                let mut f = field(2, pattern as u64, Some(pattern as u8), 0);
                let bit = (0..8).find(|bit| pattern & (1 << bit) == 0).unwrap();
                let [x, y, z] = [bit % 2, (bit / 2) % 2, bit / 4];
                let i = f.index(x + 1, y + 1, z + 1);
                f.values[i] = if signed { -0.0 } else { 0.0 };
                let result = if checked {
                    extract_cube_surface_bilinear_best_fan_checked(f, limits, None)
                        .map(|mesh| validate_geometry_scale_aware(&mesh))
                } else {
                    extract_cube_surface_bilinear_best_fan(&f, limits, None).and_then(|mut mesh| {
                        orient_closed_cube_mesh(&mut mesh)?;
                        Ok(validate_geometry_scale_aware(&mesh))
                    })
                };
                if result.as_ref().is_ok_and(|q| q.valid) {
                    valid += 1;
                } else {
                    failures.push(json!({"pattern":pattern,"signed_zero":signed,
                "zero_corner":[x,y,z],"validation":result.as_ref().ok(),"error":result.err()}));
                }
            }
        }
        let report = json!({"fixtures":508,"valid_mesh_count":valid,
            "unresolved_count":failures.len(),"failures":failures});
        let path = if checked {
            "outputs/step-07/cube-mixed-zero-checked-diagnostic.json"
        } else {
            "outputs/step-07/cube-mixed-zero-diagnostic.json"
        };
        fs::write(path, serde_json::to_vec_pretty(&report)?)?;
        println!(
            "mixed_zero_fixtures=508 valid={valid} unresolved={}",
            report["unresolved_count"]
        );
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("zero") {
        let mut failures = Vec::new();
        let mut singular = Vec::new();
        let mut valid = 0usize;
        for pattern in 1u16..255 {
            for style in [4, 5] {
                let f = field(2, pattern as u64, Some(pattern as u8), style);
                let result = extract_cube_surface_bilinear_best_fan(&f, limits, None).and_then(
                    |mut mesh| {
                        orient_closed_cube_mesh(&mut mesh)?;
                        Ok(validate_geometry_scale_aware(&mesh))
                    },
                );
                match result {
                    Ok(q) if q.valid => valid += 1,
                    Err(error) if error.starts_with("SingularZeroLevel:") => singular
                        .push(json!({"pattern":pattern,
                    "style":style,"diagnostic":error})),
                    other => failures.push(json!({"pattern":pattern,"style":style,
                    "error":other.err()})),
                }
            }
        }
        let report = json!({"policy":"scalar > 0 is inside; +0 and -0 are boundary/outside",
            "fixtures":508,"valid_mesh_count":valid,"singular_count":singular.len(),
            "unexplained_invalid_count":failures.len(),"singular":singular,"failures":failures});
        fs::write(
            "outputs/step-07/cube-exact-zero-diagnostic.json",
            serde_json::to_vec_pretty(&report)?,
        )?;
        println!(
            "exact_zero_fixtures=508 valid={valid} singular={} unexplained_invalid={}",
            report["singular_count"], report["unexplained_invalid_count"]
        );
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("trace") {
        let style = std::env::args()
            .nth(2)
            .map(|v| v.parse::<usize>())
            .transpose()?
            .unwrap_or(1);
        let f = field(2, 1, Some(1), style);
        let raw = extract_cube_surface_bilinear_best_fan(&f, limits, None)?;
        let report = json!({"pattern":1,"style":style,
            "positive_value":f.values[f.index(1,1,1)],"negative_value":f.values[f.index(2,1,1)],"padding_value":-1.0,
            "vertices":raw.vertices,"faces":raw.faces,"validation":validate_geometry(&raw),
            "scale_aware_validation":validate_geometry_scale_aware(&raw)});
        fs::write(
            "outputs/step-07/cube-near-zero-pattern-1.json",
            serde_json::to_vec_pretty(&report)?,
        )?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    let mut failures = Vec::new();
    let mut total = 0usize;
    for pattern in 1u16..255 {
        for style in 0..4 {
            let f = field(2, pattern as u64, Some(pattern as u8), style);
            total += 1;
            let outcome =
                extract_cube_surface_bilinear_best_fan(&f, limits, None).and_then(|mut mesh| {
                    orient_closed_cube_mesh(&mut mesh)?;
                    Ok(validate_geometry_scale_aware(&mesh))
                });
            if !outcome.as_ref().is_ok_and(|q| q.valid) {
                failures.push(json!({"kind":"corner",
            "pattern":pattern,"style":style,"error":outcome.err()}));
            }
        }
    }
    // Deterministic local stress set: 200 binary and 200 non-binary 4^3 fields.
    for seed in 0..200u64 {
        for style in [0, 3] {
            let f = field(4, seed + 1, None, style);
            total += 1;
            let outcome =
                extract_cube_surface_bilinear_best_fan(&f, limits, None).and_then(|mut mesh| {
                    orient_closed_cube_mesh(&mut mesh)?;
                    Ok(validate_geometry_scale_aware(&mesh))
                });
            if !outcome.as_ref().is_ok_and(|q| q.valid) {
                failures.push(json!({"kind":"multicell",
            "seed":seed,"style":style,"error":outcome.err()}));
            }
        }
    }
    let report = json!({"candidate":"experimental_bilinear_best_fan","corner_styles":
        ["binary","near_zero_equal","mixed_near_zero","nonbinary_weighted"],
        "corner_patterns":254,"multicell_dimensions":[4,4,4],"multicell_seeds":200,
        "total_fixtures":total,"invalid_count":failures.len(),"failures":failures,
        "limitations":["A finite deterministic fixture sweep cannot prove topology safety.",
            "This checks mesh validity, not exact trilinear component topology or self-intersections."]});
    fs::write(
        "outputs/step-07/cube-extended-diagnostic.json",
        serde_json::to_vec_pretty(&report)?,
    )?;
    println!("fixtures={total} invalid={}", report["invalid_count"]);
    Ok(())
}
