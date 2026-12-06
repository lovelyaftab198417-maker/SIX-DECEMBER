//! Exhaustive isolated-corner and symmetry diagnostics for the experimental cube extractor.
#![recursion_limit = "256"]
use object_engine_core::{
    MeshLimits, ObjectBounds, ObjectField, extract_object_surface_with_options,
    object_cube_experiment::{
        extract_cube_surface, extract_cube_surface_best_fan, extract_cube_surface_bilinear,
        extract_cube_surface_bilinear_best_fan, orient_closed_cube_mesh,
    },
    object_geometry::{GeometryValidation, validate_geometry},
};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
};

fn fixture(pattern: u8, values: Option<[f32; 8]>) -> ObjectField {
    let mut field = ObjectField {
        values: vec![-1.0; 4 * 4 * 4],
        shape: [4; 3],
        bounds: ObjectBounds {
            min: [-1.0; 3],
            max: [1.0; 3],
        },
        resolution: [2; 3],
    };
    for z in 0..2 {
        for y in 0..2 {
            for x in 0..2 {
                let bit = z * 4 + y * 2 + x;
                if pattern & (1 << bit) != 0 {
                    let index = field.index(x + 1, y + 1, z + 1);
                    field.values[index] = values.map(|v| v[bit]).unwrap_or(1.0);
                }
            }
        }
    }
    field
}
fn categories(result: &Result<GeometryValidation, String>) -> Vec<&'static str> {
    match result {
        Err(_) => vec!["extraction_error"],
        Ok(q) => {
            let mut out = Vec::new();
            if q.duplicate_faces > 0 {
                out.push("duplicate_faces");
            }
            if q.degenerate_triangles > 0 {
                out.push("degenerate_triangles");
            }
            if q.boundary_edges > 0 {
                out.push("boundary_edges");
            }
            if q.nonmanifold_edges > 0 {
                out.push("nonmanifold_edges");
            }
            if q.nonmanifold_vertices > 0 {
                out.push("nonmanifold_vertices");
            }
            if !q.consistent_winding {
                out.push("inconsistent_winding");
            }
            if !q.outward_orientation {
                out.push("non_outward_orientation");
            }
            out
        }
    }
}
fn analyze(field: &ObjectField, cube: bool) -> Result<GeometryValidation, String> {
    let limits = MeshLimits {
        max_vertices: 100_000,
        max_faces: 200_000,
    };
    let mesh = if cube {
        extract_cube_surface(field, limits, None)?
    } else {
        extract_object_surface_with_options(field, &[], limits, None)?
    };
    Ok(validate_geometry(&mesh))
}
fn analyze_oriented_cube(field: &ObjectField) -> Result<GeometryValidation, String> {
    let mut mesh = extract_cube_surface(
        field,
        MeshLimits {
            max_vertices: 100_000,
            max_faces: 200_000,
        },
        None,
    )?;
    orient_closed_cube_mesh(&mut mesh)?;
    Ok(validate_geometry(&mesh))
}
fn analyze_bilinear_cube(field: &ObjectField, orient: bool) -> Result<GeometryValidation, String> {
    let mut mesh = extract_cube_surface_bilinear(
        field,
        MeshLimits {
            max_vertices: 100_000,
            max_faces: 200_000,
        },
        None,
    )?;
    if orient {
        orient_closed_cube_mesh(&mut mesh)?;
    }
    Ok(validate_geometry(&mesh))
}
fn analyze_best_fan(field: &ObjectField, bilinear: bool) -> Result<GeometryValidation, String> {
    let limits = MeshLimits {
        max_vertices: 100_000,
        max_faces: 200_000,
    };
    let mut mesh = if bilinear {
        extract_cube_surface_bilinear_best_fan(field, limits, None)?
    } else {
        extract_cube_surface_best_fan(field, limits, None)?
    };
    orient_closed_cube_mesh(&mut mesh)?;
    Ok(validate_geometry(&mesh))
}
fn rotate_x(pattern: u8) -> u8 {
    let mut result = 0u8;
    for z in 0..2 {
        for y in 0..2 {
            for x in 0..2 {
                let old = z * 4 + y * 2 + x;
                if pattern & (1 << old) != 0 {
                    let ny = 1 - z;
                    let nz = y;
                    result |= 1 << (nz * 4 + ny * 2 + x);
                }
            }
        }
    }
    result
}
fn rotate_y(pattern: u8) -> u8 {
    let mut result = 0u8;
    for z in 0..2 {
        for y in 0..2 {
            for x in 0..2 {
                let old = z * 4 + y * 2 + x;
                if pattern & (1 << old) != 0 {
                    let nx = z;
                    let nz = 1 - x;
                    result |= 1 << (nz * 4 + y * 2 + nx);
                }
            }
        }
    }
    result
}
fn rotate_z(pattern: u8) -> u8 {
    let mut result = 0u8;
    for z in 0..2 {
        for y in 0..2 {
            for x in 0..2 {
                let old = z * 4 + y * 2 + x;
                if pattern & (1 << old) != 0 {
                    let nx = 1 - y;
                    let ny = x;
                    result |= 1 << (z * 4 + ny * 2 + nx);
                }
            }
        }
    }
    result
}
fn adjacent_fixture(pattern: u16) -> ObjectField {
    let shape = [5, 4, 4];
    let mut field = ObjectField {
        values: vec![-1.0; shape.iter().product()],
        shape,
        bounds: ObjectBounds {
            min: [-1.0; 3],
            max: [1.0; 3],
        },
        resolution: [3, 2, 2],
    };
    for z in 0..2 {
        for y in 0..2 {
            for x in 0..3 {
                let bit = (z * 2 + y) * 3 + x;
                if pattern & (1 << bit) != 0 {
                    let i = field.index(x + 1, y + 1, z + 1);
                    field.values[i] = 1.0;
                }
            }
        }
    }
    field
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() == Some("trace") {
        let pattern: u8 = std::env::args()
            .nth(2)
            .ok_or("trace requires configuration ID")?
            .parse()?;
        let field = fixture(pattern, None);
        let limits = MeshLimits {
            max_vertices: 100_000,
            max_faces: 200_000,
        };
        let cube = extract_cube_surface(&field, limits, None)?;
        let mut bilinear_best = extract_cube_surface_bilinear_best_fan(&field, limits, None)?;
        orient_closed_cube_mesh(&mut bilinear_best)?;
        let tetra = extract_object_surface_with_options(&field, &[], limits, None)?;
        let mut seen = BTreeMap::<[u32; 3], Vec<usize>>::new();
        for (i, face) in cube.faces.iter().enumerate() {
            let mut sorted = *face;
            sorted.sort_unstable();
            seen.entry(sorted).or_default().push(i);
        }
        let duplicates: Vec<_> = seen
            .iter()
            .filter(|(_, ids)| ids.len() > 1)
            .map(|(face, ids)| json!({"face":face,"face_indices":ids}))
            .collect();
        let corners:Vec<_>=(0..2).flat_map(|z|(0..2).flat_map(move |y|(0..2).map(move |x|(x,y,z))))
            .map(|(x,y,z)|json!({"coord_xyz":[x,y,z],"value":field.values[field.index(x+1,y+1,z+1)]})).collect();
        let output = json!({"pattern":pattern,"corners":corners,
            "cube_validation":validate_geometry(&cube),"tetra_validation":validate_geometry(&tetra),
            "bilinear_best_validation":validate_geometry(&bilinear_best),
            "cube_vertices":cube.vertices,"cube_faces":cube.faces,"duplicate_faces":duplicates,
            "tetra_vertices":tetra.vertices,"tetra_faces":tetra.faces,
            "bilinear_best_vertices":bilinear_best.vertices,"bilinear_best_faces":bilinear_best.faces});
        println!("{}", serde_json::to_string_pretty(&output)?);
        return Ok(());
    }
    let mut cases = Vec::new();
    let mut cube_bad = Vec::new();
    let mut tetra_bad = Vec::new();
    let mut oriented_bad = Vec::new();
    let mut component_mismatch = Vec::new();
    let mut bilinear_bad = Vec::new();
    let mut bilinear_oriented_bad = Vec::new();
    let mut bilinear_component_mismatch = Vec::new();
    let mut best_fan_bad = Vec::new();
    let mut bilinear_best_fan_bad = Vec::new();
    let mut best_fan_component_mismatch = Vec::new();
    let mut bilinear_best_fan_component_mismatch = Vec::new();
    let mut category_counts = BTreeMap::<String, usize>::new();
    for pattern in 0u16..256 {
        let p = pattern as u8;
        if p == 0 {
            cases.push(json!({"id":p,"expected_empty":true}));
            continue;
        }
        let field = fixture(p, None);
        let cube = analyze(&field, true);
        let tetra = analyze(&field, false);
        let oriented = analyze_oriented_cube(&field);
        let bilinear = analyze_bilinear_cube(&field, false);
        let bilinear_oriented = analyze_bilinear_cube(&field, true);
        let best_fan = analyze_best_fan(&field, false);
        let bilinear_best_fan = analyze_best_fan(&field, true);
        let cube_categories = categories(&cube);
        let tetra_categories = categories(&tetra);
        let cube_valid = cube.as_ref().is_ok_and(|q| q.valid);
        let tetra_valid = tetra.as_ref().is_ok_and(|q| q.valid);
        if !cube_valid {
            cube_bad.push(p);
            for category in &cube_categories {
                *category_counts.entry(category.to_string()).or_default() += 1;
            }
        }
        if !tetra_valid {
            tetra_bad.push(p);
        }
        if !oriented.as_ref().is_ok_and(|q| q.valid) {
            oriented_bad.push(p);
        }
        if !bilinear.as_ref().is_ok_and(|q| q.valid) {
            bilinear_bad.push(p);
        }
        if !bilinear_oriented.as_ref().is_ok_and(|q| q.valid) {
            bilinear_oriented_bad.push(p);
        }
        if !best_fan.as_ref().is_ok_and(|q| q.valid) {
            best_fan_bad.push(p);
        }
        if !bilinear_best_fan.as_ref().is_ok_and(|q| q.valid) {
            bilinear_best_fan_bad.push(p);
        }
        if let (Ok(c), Ok(t)) = (&cube, &tetra) {
            if c.connected_components != t.connected_components {
                component_mismatch.push(p);
            }
        }
        if let (Ok(c), Ok(t)) = (&bilinear, &tetra) {
            if c.connected_components != t.connected_components {
                bilinear_component_mismatch.push(p);
            }
        }
        if let (Ok(c), Ok(t)) = (&best_fan, &tetra) {
            if c.connected_components != t.connected_components {
                best_fan_component_mismatch.push(p);
            }
        }
        if let (Ok(c), Ok(t)) = (&bilinear_best_fan, &tetra) {
            if c.connected_components != t.connected_components {
                bilinear_best_fan_component_mismatch.push(p);
            }
        }
        cases.push(
            json!({"id":p,"cube_valid":cube_valid,"tetra_valid":tetra_valid,
            "cube_categories":cube_categories,"tetra_categories":tetra_categories,
            "cube":cube.ok(),"tetra":tetra.ok(),"oriented_cube":oriented.ok(),
            "bilinear_cube":bilinear.ok(),"bilinear_oriented_cube":bilinear_oriented.ok(),
            "best_fan_cube":best_fan.ok(),"bilinear_best_fan_cube":bilinear_best_fan.ok()}),
        );
    }
    let mut cube_only_bad = Vec::new();
    let mut both_bad = Vec::new();
    for p in &cube_bad {
        if tetra_bad.contains(p) {
            both_bad.push(*p);
        } else {
            cube_only_bad.push(*p);
        }
    }
    let cube_status: Vec<bool> = cases
        .iter()
        .map(|c| c["cube_valid"].as_bool().unwrap_or(false))
        .collect();
    let mut rotation_mismatches = Vec::new();
    let mut complement_mismatches = Vec::new();
    for p in 1u16..255 {
        let a = p as u8;
        for (axis, rotated) in [("x", rotate_x(a)), ("y", rotate_y(a)), ("z", rotate_z(a))] {
            if cube_status[a as usize] != cube_status[rotated as usize] {
                rotation_mismatches.push(json!([a, axis, rotated]));
            }
        }
        let complement = !a;
        if cube_status[a as usize] != cube_status[complement as usize] {
            complement_mismatches.push(json!([a, complement]));
        }
    }
    let mut rotation_orbits = Vec::new();
    let mut seen_orbit = BTreeSet::<u8>::new();
    for p in 1u16..255 {
        let a = p as u8;
        if seen_orbit.contains(&a) {
            continue;
        }
        let mut orbit = BTreeSet::from([a]);
        let mut frontier = vec![a];
        while let Some(current) = frontier.pop() {
            for rotated in [rotate_x(current), rotate_y(current), rotate_z(current)] {
                if orbit.insert(rotated) {
                    frontier.push(rotated);
                }
            }
        }
        seen_orbit.extend(&orbit);
        let valid = orbit.iter().filter(|p| cube_status[**p as usize]).count();
        if valid > 0 && valid < orbit.len() {
            rotation_orbits.push(json!({"representative":a,
            "members":orbit,"valid":valid,"invalid":orbit.len()-valid}));
        }
    }
    let complement_unique_pairs: Vec<[u8; 2]> = complement_mismatches
        .iter()
        .filter_map(|pair| {
            let a = pair[0].as_u64()? as u8;
            let b = pair[1].as_u64()? as u8;
            if a < b { Some([a, b]) } else { None }
        })
        .collect();
    // Vary every positive corner above zero; signs remain unchanged but the face-center decider can change.
    let mut continuous_mismatches = Vec::new();
    let mut continuous_details = Vec::new();
    let mut weighted_best_fan_bad = Vec::new();
    let mut weighted_bilinear_best_fan_bad = Vec::new();
    for p in 1u16..255 {
        let a = p as u8;
        let weighted = std::array::from_fn(|i| {
            if a & (1 << i) != 0 {
                1.0 + (i as f32) * 0.17
            } else {
                -1.0
            }
        });
        let varied = analyze(&fixture(a, Some(weighted)), true)
            .as_ref()
            .is_ok_and(|q| q.valid);
        if !analyze_best_fan(&fixture(a, Some(weighted)), false)
            .as_ref()
            .is_ok_and(|q| q.valid)
        {
            weighted_best_fan_bad.push(a);
        }
        if !analyze_best_fan(&fixture(a, Some(weighted)), true)
            .as_ref()
            .is_ok_and(|q| q.valid)
        {
            weighted_bilinear_best_fan_bad.push(a);
        }
        if varied != cube_status[a as usize] {
            continuous_mismatches.push(a);
            continuous_details.push(
                json!({"id":a,"binary_valid":cube_status[a as usize],"weighted_valid":varied}),
            );
        }
    }
    let mut adjacent_cube_bad = Vec::new();
    let mut adjacent_tetra_bad = Vec::new();
    let mut adjacent_oriented_bad = Vec::new();
    let mut adjacent_bilinear_bad = Vec::new();
    let mut adjacent_bilinear_oriented_bad = Vec::new();
    let mut adjacent_best_fan_bad = Vec::new();
    let mut adjacent_bilinear_best_fan_bad = Vec::new();
    let mut ambiguous_total = 0usize;
    let mut ambiguous_cube_bad = 0usize;
    let mut ambiguous_tetra_bad = 0usize;
    let mut adjacent_category_counts = BTreeMap::<String, usize>::new();
    for pattern in 1u16..4096 {
        let mut shared = 0u8;
        for z in 0..2 {
            for y in 0..2 {
                let bit = (z * 2 + y) * 3 + 1;
                if pattern & (1 << bit) != 0 {
                    shared |= 1 << (z * 2 + y);
                }
            }
        }
        let ambiguous = shared == 6 || shared == 9;
        if ambiguous {
            ambiguous_total += 1;
        }
        let field = adjacent_fixture(pattern);
        let cube = analyze(&field, true);
        let tetra = analyze(&field, false);
        let oriented = analyze_oriented_cube(&field);
        let bilinear = analyze_bilinear_cube(&field, false);
        let bilinear_oriented = analyze_bilinear_cube(&field, true);
        let best_fan = analyze_best_fan(&field, false);
        let bilinear_best_fan = analyze_best_fan(&field, true);
        if !cube.as_ref().is_ok_and(|q| q.valid) {
            adjacent_cube_bad.push(pattern);
            if ambiguous {
                ambiguous_cube_bad += 1;
            }
            for category in categories(&cube) {
                *adjacent_category_counts
                    .entry(category.to_string())
                    .or_default() += 1;
            }
        }
        if !tetra.as_ref().is_ok_and(|q| q.valid) {
            adjacent_tetra_bad.push(pattern);
            if ambiguous {
                ambiguous_tetra_bad += 1;
            }
        }
        if !oriented.as_ref().is_ok_and(|q| q.valid) {
            adjacent_oriented_bad.push(pattern);
        }
        if !bilinear.as_ref().is_ok_and(|q| q.valid) {
            adjacent_bilinear_bad.push(pattern);
        }
        if !bilinear_oriented.as_ref().is_ok_and(|q| q.valid) {
            adjacent_bilinear_oriented_bad.push(pattern);
        }
        if !best_fan.as_ref().is_ok_and(|q| q.valid) {
            adjacent_best_fan_bad.push(pattern);
        }
        if !bilinear_best_fan.as_ref().is_ok_and(|q| q.valid) {
            adjacent_bilinear_best_fan_bad.push(pattern);
        }
    }
    let result = json!({"method":"experimental_cube_corner_topology_diagnostic","patterns_total":256,
        "empty_pattern":0,"full_pattern":255,"cube_invalid_count":cube_bad.len(),
        "cube_invalid_ids":cube_bad,"tetra_invalid_count":tetra_bad.len(),"tetra_invalid_ids":tetra_bad,
        "oriented_cube_invalid_count":oriented_bad.len(),"oriented_cube_invalid_ids":oriented_bad,
        "bilinear_cube_invalid_count":bilinear_bad.len(),"bilinear_cube_invalid_ids":bilinear_bad,
        "bilinear_oriented_cube_invalid_count":bilinear_oriented_bad.len(),"bilinear_oriented_cube_invalid_ids":bilinear_oriented_bad,
        "best_fan_cube_invalid_count":best_fan_bad.len(),"best_fan_cube_invalid_ids":best_fan_bad,
        "bilinear_best_fan_cube_invalid_count":bilinear_best_fan_bad.len(),"bilinear_best_fan_cube_invalid_ids":bilinear_best_fan_bad,
        "cube_tetra_component_mismatch_count":component_mismatch.len(),"cube_tetra_component_mismatch_ids":component_mismatch,
        "bilinear_tetra_component_mismatch_count":bilinear_component_mismatch.len(),"bilinear_tetra_component_mismatch_ids":bilinear_component_mismatch,
        "best_fan_tetra_component_mismatch_count":best_fan_component_mismatch.len(),"best_fan_tetra_component_mismatch_ids":best_fan_component_mismatch,
        "bilinear_best_fan_tetra_component_mismatch_count":bilinear_best_fan_component_mismatch.len(),"bilinear_best_fan_tetra_component_mismatch_ids":bilinear_best_fan_component_mismatch,
        "weighted_best_fan_invalid_count":weighted_best_fan_bad.len(),"weighted_best_fan_invalid_ids":weighted_best_fan_bad,
        "weighted_bilinear_best_fan_invalid_count":weighted_bilinear_best_fan_bad.len(),"weighted_bilinear_best_fan_invalid_ids":weighted_bilinear_best_fan_bad,
        "cube_only_invalid_ids":cube_only_bad,"both_invalid_ids":both_bad,
        "cube_failure_category_counts_overlapping":category_counts,
        "rotation_status_mismatches":rotation_mismatches,"complement_status_mismatches":complement_mismatches,
        "rotation_orbits_with_mixed_validity":rotation_orbits,
        "complement_unique_mismatch_pairs":complement_unique_pairs,
        "continuous_sign_preserving_status_mismatches":continuous_mismatches,
        "continuous_sign_preserving_mismatch_details":continuous_details,
        "adjacent_two_cell_patterns_total":4096,"adjacent_empty_pattern_skipped":0,
        "adjacent_cube_invalid_count":adjacent_cube_bad.len(),"adjacent_cube_invalid_ids":adjacent_cube_bad,
        "adjacent_tetra_invalid_count":adjacent_tetra_bad.len(),"adjacent_tetra_invalid_ids":adjacent_tetra_bad,
        "adjacent_oriented_cube_invalid_count":adjacent_oriented_bad.len(),"adjacent_oriented_cube_invalid_ids":adjacent_oriented_bad,
        "adjacent_bilinear_cube_invalid_count":adjacent_bilinear_bad.len(),"adjacent_bilinear_cube_invalid_ids":adjacent_bilinear_bad,
        "adjacent_bilinear_oriented_cube_invalid_count":adjacent_bilinear_oriented_bad.len(),"adjacent_bilinear_oriented_cube_invalid_ids":adjacent_bilinear_oriented_bad,
        "adjacent_best_fan_cube_invalid_count":adjacent_best_fan_bad.len(),"adjacent_best_fan_cube_invalid_ids":adjacent_best_fan_bad,
        "adjacent_bilinear_best_fan_cube_invalid_count":adjacent_bilinear_best_fan_bad.len(),"adjacent_bilinear_best_fan_cube_invalid_ids":adjacent_bilinear_best_fan_bad,
        "adjacent_failure_category_counts_overlapping":adjacent_category_counts,
        "ambiguous_shared_face_patterns_total":ambiguous_total,
        "ambiguous_shared_face_cube_invalid":ambiguous_cube_bad,
        "ambiguous_shared_face_tetra_invalid":ambiguous_tetra_bad,
        "cases":cases,
        "limitations":["The adjacent sweep covers two cubes along X with 12 binary sample corners, not every 3D multi-cell arrangement.",
            "The scalar variation keeps corner signs but is not an exhaustive continuous field test."]});
    fs::write(
        "outputs/step-07/cube-topology-diagnostic.json",
        serde_json::to_vec_pretty(&result)?,
    )?;
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({"cube_invalid_count":result["cube_invalid_count"],
        "tetra_invalid_count":result["tetra_invalid_count"],"cube_only_invalid_count":result["cube_only_invalid_ids"].as_array().unwrap().len(),
        "failure_categories":result["cube_failure_category_counts_overlapping"],
        "rotation_mismatch_count":result["rotation_status_mismatches"].as_array().unwrap().len(),
        "complement_mismatch_count":result["complement_status_mismatches"].as_array().unwrap().len(),
        "continuous_mismatch_count":result["continuous_sign_preserving_status_mismatches"].as_array().unwrap().len(),
        "oriented_cube_invalid_count":result["oriented_cube_invalid_count"],
        "bilinear_cube_invalid_count":result["bilinear_cube_invalid_count"],
        "bilinear_oriented_cube_invalid_count":result["bilinear_oriented_cube_invalid_count"],
        "cube_tetra_component_mismatch_count":result["cube_tetra_component_mismatch_count"],
        "bilinear_tetra_component_mismatch_count":result["bilinear_tetra_component_mismatch_count"],
        "mixed_rotation_orbit_count":result["rotation_orbits_with_mixed_validity"].as_array().unwrap().len(),
        "unique_complement_mismatch_pairs":result["complement_unique_mismatch_pairs"].as_array().unwrap().len()}))?
    );
    println!(
        "{}",
        serde_json::to_string_pretty(
            &json!({"adjacent_cube_invalid_count":result["adjacent_cube_invalid_count"],
        "adjacent_tetra_invalid_count":result["adjacent_tetra_invalid_count"],
        "adjacent_oriented_cube_invalid_count":result["adjacent_oriented_cube_invalid_count"],
        "adjacent_bilinear_cube_invalid_count":result["adjacent_bilinear_cube_invalid_count"],
        "adjacent_bilinear_oriented_cube_invalid_count":result["adjacent_bilinear_oriented_cube_invalid_count"],
        "ambiguous_shared_face_patterns_total":result["ambiguous_shared_face_patterns_total"],
        "ambiguous_shared_face_cube_invalid":result["ambiguous_shared_face_cube_invalid"],
        "ambiguous_shared_face_tetra_invalid":result["ambiguous_shared_face_tetra_invalid"],
        "adjacent_failure_categories":result["adjacent_failure_category_counts_overlapping"]})
        )?
    );
    Ok(())
}
