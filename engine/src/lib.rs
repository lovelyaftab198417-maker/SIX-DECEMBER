//! Object reconstruction from calibrated image silhouettes.
//! No object category, Blender runtime, cloud service, rig, or animation is required.

mod field;
mod glb;
mod glb_indexed;
mod mesh;
pub mod object_boundary;
pub mod object_core_profile;
pub mod object_cube_experiment;
pub mod object_depth;
pub mod object_geometry;
pub mod object_implicit;
pub mod object_mask;
pub mod object_mesh_optimization;
pub mod object_quality;
pub mod object_rig;
pub mod object_segmentation;
pub mod object_uv;
pub mod object_uv_charts;
pub mod object_uv_seams;
pub mod object_volume;
mod types;

pub use field::{ObjectField, build_object_field};
pub use glb::{export_object_glb, export_object_glb_with_skin, export_object_glb_with_uv};
pub use glb_indexed::{
    export_object_glb_indexed, validate_object_glb_structure, write_object_glb_atomic,
    write_object_glb_streaming, write_object_glb_streaming_with_options,
};
pub use mesh::{
    MeshLimits, MeshObserver, ObjectMesh, ScalarField, extract_object_surface,
    extract_object_surface_with_options,
};
pub use object_rig::{ObjectBinding, ObjectJoint, ObjectRig};
pub use types::{
    GeometryEvidence, ObjectBounds, ObjectMaterial, ObjectObservation, ObjectProjection,
    ObjectReferenceMeasurement, ObjectRequest, ObjectResult, ObjectView, compute_sha256, ScaleMethod, ReprojectionError,
};
pub use object_geometry::validate_reprojection_simple;

/// Independent category modules can implement these hooks without changing the core.
pub trait ObjectExtension {
    fn adjust_field(
        &self,
        _request: &ObjectRequest,
        _field: &mut ObjectField,
    ) -> Result<(), String> {
        Ok(())
    }
    fn adjust_mesh(&self, _request: &ObjectRequest, _mesh: &mut ObjectMesh) -> Result<(), String> {
        Ok(())
    }
}

pub fn reconstruct_object(
    request: &ObjectRequest,
    extension: Option<&dyn ObjectExtension>,
) -> Result<ObjectResult, String> {
    request.validate()?;
    let mut field = build_object_field(request)?;
    if let Some(extension) = extension {
        extension.adjust_field(request, &mut field)?;
    }
    let mut mesh = extract_object_surface(&field, &request.observations)?;
    if let Some(extension) = extension {
        extension.adjust_mesh(request, &mut mesh)?;
    }
    if mesh.faces.is_empty() {
        return Err("No object surface was reconstructed from these views".into());
    }
    let observed_faces = mesh
        .evidence
        .iter()
        .filter(|source| **source == GeometryEvidence::Observed)
        .count();
    let inferred_faces = mesh.faces.len() - observed_faces;
    // Fast pipeline: ensure base color is opaque to prevent blank spots
    // when no UV atlas is present (unobserved faces would otherwise be transparent)
    let mut opaque_request = request.clone();
    if opaque_request.material.base_color[3] < 1.0 {
        opaque_request.material.base_color[3] = 1.0;
    }
    // The legacy exporter intentionally expands every face corner so that
    // per-face UV/material seams remain lossless. When no source PNG/UV data
    // is present, there are no such seams to preserve, so use the indexed
    // exporter and retain the source mesh adjacency in the GLB.
    let glb = if opaque_request.views.iter().all(|view| view.png.is_none()) {
        export_object_glb_indexed(&opaque_request, &mesh, None, None, None)?
    } else {
        export_object_glb(&opaque_request, &mesh)?
    };
    Ok(ObjectResult {
        glb,
        vertices: mesh.vertices.len(),
        faces: mesh.faces.len(),
        observed_faces,
        inferred_faces,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use crate::ScaleMethod;

    fn fixture() -> ObjectRequest {
        let alpha: Vec<u8> = (0..32)
            .flat_map(|y| {
                (0..32).map(move |x| {
                    if (x as f32 - 15.5).powi(2) + (y as f32 - 15.5).powi(2) < 12.0_f32.powi(2) {
                        255
                    } else {
                        0
                    }
                })
            })
            .collect();
        let make_view = |id: &str, horizontal, vertical, outward| ObjectView {
            id: id.into(),
            width: 32,
            height: 32,
            alpha: alpha.clone(),
            png: None,
            projection: ObjectProjection {
                horizontal,
                vertical,
                outward,
                horizontal_range: [-1.0, 1.0],
                vertical_range: [-1.0, 1.0],
            },
            source_hash: None,
            scale_method: ScaleMethod::Unknown,
            scale_uncertainty: None,
            reference_measurement: None,
        };
        ObjectRequest {
            bounds: ObjectBounds {
                min: [-1.0; 3],
                max: [1.0; 3],
            },
            resolution: [20; 3],
            views: vec![
                make_view(
                    "camera_z",
                    [1.0, 0.0, 0.0],
                    [0.0, 1.0, 0.0],
                    [0.0, 0.0, 1.0],
                ),
                make_view(
                    "camera_x",
                    [0.0, 0.0, -1.0],
                    [0.0, 1.0, 0.0],
                    [1.0, 0.0, 0.0],
                ),
            ],
            material: ObjectMaterial::default(),
            observations: vec![],
        }
    }

    #[test]
    fn one_calibrated_view_exports_inferred_glb() {
        let mut request = fixture();
        request.views.truncate(1);
        let result = reconstruct_object(&request, None).unwrap();
        assert!(result.faces > 0);
        assert_eq!(result.observed_faces, 0);
        assert_eq!(result.inferred_faces, result.faces);
        assert_eq!(&result.glb[0..4], b"glTF");
    }

    #[test]
    fn no_texture_reconstruction_uses_indexed_glb_output() {
        let result = reconstruct_object(&fixture(), None).unwrap();
        validate_object_glb_structure(&result.glb).unwrap();
        let json_len = u32::from_le_bytes(result.glb[12..16].try_into().unwrap()) as usize;
        let document: serde_json::Value =
            serde_json::from_slice(&result.glb[20..20 + json_len]).unwrap();
        let primitives = document["meshes"][0]["primitives"].as_array().unwrap();
        assert!(!primitives.is_empty());
        for primitive in primitives {
            let index_count = document["accessors"][primitive["indices"].as_u64().unwrap() as usize]
                ["count"]
                .as_u64()
                .unwrap();
            let position_count = document["accessors"]
                [primitive["attributes"]["POSITION"].as_u64().unwrap() as usize]["count"]
                .as_u64()
                .unwrap();
            assert_eq!(index_count % 3, 0);
            assert!(position_count < index_count);
        }
    }

    fn identity_matrix() -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ]
    }
    fn rig_fixture(mesh: &ObjectMesh, weighted: bool) -> ObjectRig {
        let joints = vec![
            ObjectJoint {
                name: "base".into(),
                parent: None,
                local_matrix: identity_matrix(),
                inverse_bind_matrix: identity_matrix(),
            },
            ObjectJoint {
                name: "part".into(),
                parent: Some(0),
                local_matrix: identity_matrix(),
                inverse_bind_matrix: identity_matrix(),
            },
        ];
        let binding = if weighted {
            ObjectBinding::Weighted {
                joints: vec![[0, 1, 0, 0]; mesh.vertices.len()],
                weights: vec![[0.25, 0.75, 0.0, 0.0]; mesh.vertices.len()],
            }
        } else {
            ObjectBinding::Rigid(vec![1; mesh.vertices.len()])
        };
        ObjectRig { joints, binding }
    }
    #[test]
    fn optional_rigid_and_weighted_skin_glb_contract() {
        let request = fixture();
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let plain = export_object_glb(&request, &mesh).unwrap();
        assert_eq!(
            plain,
            export_object_glb_with_skin(&request, &mesh, None, None).unwrap()
        );
        for weighted in [false, true] {
            let rig = rig_fixture(&mesh, weighted);
            rig.validate(&mesh).unwrap();
            let glb = export_object_glb_with_skin(&request, &mesh, None, Some(&rig)).unwrap();
            let len = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
            let doc: serde_json::Value = serde_json::from_slice(&glb[20..20 + len]).unwrap();
            assert_eq!(doc["nodes"][0]["skin"], 0);
            assert_eq!(doc["skins"][0]["joints"], serde_json::json!([1, 2]));
            let accessor = doc["skins"][0]["inverseBindMatrices"].as_u64().unwrap() as usize;
            assert_eq!(doc["accessors"][accessor]["count"], 2);
            for primitive in doc["meshes"][0]["primitives"].as_array().unwrap() {
                assert!(primitive["attributes"]["JOINTS_0"].is_number());
                assert!(primitive["attributes"]["WEIGHTS_0"].is_number());
            }
        }
    }
    #[test]
    fn invalid_skin_bindings_and_cycles_are_rejected() {
        let request = fixture();
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let mut rig = rig_fixture(&mesh, true);
        rig.joints[0].parent = Some(1);
        assert!(rig.validate(&mesh).is_err());
        rig.joints[0].parent = None;
        if let ObjectBinding::Weighted { weights, .. } = &mut rig.binding {
            weights[0] = [0.2, 0.2, 0.0, 0.0];
        }
        assert!(rig.validate(&mesh).is_err());
        rig = rig_fixture(&mesh, false);
        if let ObjectBinding::Rigid(ids) = &mut rig.binding {
            ids[0] = 9;
        }
        assert!(rig.validate(&mesh).is_err());
    }
    #[test]
    fn lossless_indexing_preserves_faces_uv_material_and_rig() {
        use object_mesh_optimization::optimize_object_buffers;
        let mesh = ObjectMesh {
            vertices: vec![[0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 1., 0.]],
            normals: vec![[0., 0., 1.]; 4],
            faces: vec![[0, 1, 2], [0, 2, 3]],
            evidence: vec![GeometryEvidence::Observed, GeometryEvidence::Observed],
        };
        let rig = rig_fixture(&mesh, true);
        let indexed =
            optimize_object_buffers(&mesh, None, None, Some(&rig), 256 * 1024 * 1024, None)
                .unwrap();
        assert_eq!(indexed.positions.len(), 4);
        assert_eq!(indexed.indices, vec![0, 1, 2, 0, 2, 3]);
        indexed
            .validate_against(&mesh, None, None, Some(&rig))
            .unwrap();
        let separated =
            optimize_object_buffers(&mesh, None, Some(&[0, 1]), None, 256 * 1024 * 1024, None)
                .unwrap();
        assert_eq!(separated.positions.len(), 6);
        assert_eq!(separated.indices.len(), 6);
        let request = fixture();
        let closed = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let uv = object_uv::generate_object_uv(&closed, &[], object_uv::ObjectUvConfig::default())
            .unwrap();
        let closed_rig = rig_fixture(&closed, true);
        let uv_indexed = optimize_object_buffers(
            &closed,
            Some(&uv),
            None,
            Some(&closed_rig),
            256 * 1024 * 1024,
            None,
        )
        .unwrap();
        uv_indexed
            .validate_against(&closed, Some(&uv), None, Some(&closed_rig))
            .unwrap();
        assert_eq!(
            uv_indexed.positions.len(),
            closed.faces.len() * 3,
            "Per-face UV seams must remain distinct"
        );
    }
    #[test]
    fn optimization_budget_and_cancellation_preserve_input() {
        use object_mesh_optimization::{OptimizationObserver, optimize_object_buffers};
        struct Cancel;
        impl OptimizationObserver for Cancel {
            fn progress(&mut self, _: u8) -> bool {
                false
            }
        }
        let mesh = ObjectMesh {
            vertices: vec![[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]],
            normals: vec![[0., 0., 1.]; 3],
            faces: vec![[0, 1, 2]],
            evidence: vec![GeometryEvidence::Inferred],
        };
        assert!(optimize_object_buffers(&mesh, None, None, None, 1, None).is_err());
        assert!(
            optimize_object_buffers(
                &mesh,
                None,
                None,
                None,
                256 * 1024 * 1024,
                Some(&mut Cancel)
            )
            .is_err()
        );
        assert_eq!(mesh.faces, vec![[0, 1, 2]]);
    }
    #[test]
    fn indexed_glb_integrates_uv_material_and_optional_rig() {
        let mut request = fixture();
        request.material.roughness = 0.35;
        request.material.base_color[3] = 0.8;
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let uv = object_uv::generate_object_uv(&mesh, &[], object_uv::ObjectUvConfig::default())
            .unwrap();
        for with_rig in [false, true] {
            let rig = rig_fixture(&mesh, true);
            let glb = export_object_glb_indexed(
                &request,
                &mesh,
                Some(&uv),
                with_rig.then_some(&rig),
                None,
            )
            .unwrap();
            validate_object_glb_structure(&glb).unwrap();
            let len = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
            let doc: serde_json::Value = serde_json::from_slice(&glb[20..20 + len]).unwrap();
            assert!(
                (doc["materials"][0]["pbrMetallicRoughness"]["roughnessFactor"]
                    .as_f64()
                    .unwrap()
                    - 0.35)
                    .abs()
                    < 1e-6
            );
            assert_eq!(doc["materials"][0]["alphaMode"], "BLEND");
            assert_eq!(doc["images"][0]["mimeType"], "image/png");
            let primitive = &doc["meshes"][0]["primitives"][0];
            assert!(primitive["indices"].is_number());
            assert_eq!(primitive["attributes"]["JOINTS_0"].is_number(), with_rig);
            assert_eq!(
                doc["skins"].as_array().unwrap().len(),
                usize::from(with_rig)
            );
            let mut broken = glb.clone();
            broken[0] = 0;
            assert!(validate_object_glb_structure(&broken).is_err());
        }
    }
    #[test]
    fn indexed_glb_atomic_output_rejects_corruption() {
        let request = fixture();
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let bytes = export_object_glb_indexed(&request, &mesh, None, None, None).unwrap();
        let folder = std::env::temp_dir().join(format!("object-glb-step12-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("object.glb");
        write_object_glb_atomic(&path, &bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let mut bad = bytes.clone();
        bad[0] = 0;
        assert!(write_object_glb_atomic(&path, &bad).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(&folder).unwrap();
    }
    #[test]
    fn streaming_uv_glb_preserves_corner_mapping() {
        let request = fixture();
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let uv = object_uv::generate_object_uv(&mesh, &[], object_uv::ObjectUvConfig::default())
            .unwrap();
        let folder =
            std::env::temp_dir().join(format!("object-glb-stream-test-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("texture.glb");
        write_object_glb_streaming(&path, &request, &mesh, &uv, None, None).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        validate_object_glb_structure(&bytes).unwrap();
        let len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
        let doc: serde_json::Value = serde_json::from_slice(&bytes[20..20 + len]).unwrap();
        let primitive = &doc["meshes"][0]["primitives"][0];
        let uv_id = primitive["attributes"]["TEXCOORD_0"].as_u64().unwrap() as usize;
        assert_eq!(doc["accessors"][uv_id]["count"], mesh.faces.len() * 3);
        assert_eq!(
            doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"],
            0
        );
        // Check the bytes consumed by real glTF viewers, not just accessor counts.
        for exported in [bytes, export_object_glb_with_uv(&request, &mesh, Some(&uv)).unwrap(),
            export_object_glb_indexed(&request, &mesh, Some(&uv), None, None).unwrap()] {
            let json_len = u32::from_le_bytes(exported[12..16].try_into().unwrap()) as usize;
            let document: serde_json::Value = serde_json::from_slice(&exported[20..20+json_len]).unwrap();
            let primitive = &document["meshes"][0]["primitives"][0];
            let accessor = &document["accessors"][primitive["attributes"]["TEXCOORD_0"].as_u64().unwrap() as usize];
            let view = &document["bufferViews"][accessor["bufferView"].as_u64().unwrap() as usize];
            let offset = 28 + json_len + view["byteOffset"].as_u64().unwrap_or(0) as usize
                + accessor["byteOffset"].as_u64().unwrap_or(0) as usize;
            let u = f32::from_le_bytes(exported[offset..offset+4].try_into().unwrap());
            let v = f32::from_le_bytes(exported[offset+4..offset+8].try_into().unwrap());
            let [width, height] = uv.report.atlas_size;
            assert!((u * width as f32 - 1.5).abs() < 0.001);
            assert!((v * height as f32 - 1.5).abs() < 0.001,
                "glTF must address the first chart at the top of its PNG");
        }
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(&folder).unwrap();
    }
    #[test]
    fn cancelled_streaming_glb_leaves_no_partial_file() {
        struct Cancel;
        impl object_mesh_optimization::OptimizationObserver for Cancel {
            fn progress(&mut self, _: u8) -> bool {
                false
            }
        }
        let request = fixture();
        let mesh = extract_object_surface(&build_object_field(&request).unwrap(), &[]).unwrap();
        let uv = object_uv::generate_object_uv(&mesh, &[], object_uv::ObjectUvConfig::default())
            .unwrap();
        let folder =
            std::env::temp_dir().join(format!("object-glb-cancel-test-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("texture.glb");
        assert!(
            write_object_glb_streaming(&path, &request, &mesh, &uv, None, Some(&mut Cancel))
                .is_err()
        );
        assert!(!path.exists());
        std::fs::remove_dir(&folder).unwrap();
    }

    #[test]
    fn arbitrary_views_produce_closed_inferred_surface_and_glb() {
        let request = fixture();
        let field = build_object_field(&request).unwrap();
        let mesh = extract_object_surface(&field, &[]).unwrap();
        let mut edges = HashMap::new();
        for face in &mesh.faces {
            for (a, b) in [(face[0], face[1]), (face[1], face[2]), (face[2], face[0])] {
                *edges.entry((a.min(b), a.max(b))).or_insert(0usize) += 1;
            }
        }
        assert!(
            edges.values().all(|count| *count == 2),
            "surface must be closed"
        );
        let result = reconstruct_object(&request, None).unwrap();
        assert_eq!(result.observed_faces, 0);
        assert_eq!(result.inferred_faces, result.faces);
        assert!(result.faces > 100);
        assert_eq!(&result.glb[0..4], b"glTF");
        assert_eq!(
            u32::from_le_bytes(result.glb[8..12].try_into().unwrap()) as usize,
            result.glb.len()
        );
        let json_len = u32::from_le_bytes(result.glb[12..16].try_into().unwrap()) as usize;
        let document: serde_json::Value =
            serde_json::from_slice(&result.glb[20..20 + json_len]).unwrap();
        assert_eq!(document["asset"]["version"], "2.0");
        assert_eq!(
            document["meshes"][0]["extras"]["geometryEvidence"]["inferredFaces"],
            result.faces
        );
    }

    #[test]
    fn baseline_uv_exports_valid_glb_texture_and_face_uv_count() {
        let request = fixture();
        let field = build_object_field(&request).unwrap();
        let mesh = extract_object_surface(&field, &[]).unwrap();
        let uv = object_uv::generate_object_uv(&mesh, &[], object_uv::ObjectUvConfig::default())
            .unwrap();
        let bytes = export_object_glb_with_uv(&request, &mesh, Some(&uv)).unwrap();
        let json_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
        let document: serde_json::Value =
            serde_json::from_slice(&bytes[20..20 + json_len]).unwrap();
        assert_eq!(document["images"][0]["mimeType"], "image/png");
        assert_eq!(
            document["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"],
            0
        );
        assert_eq!(
            document["materials"][0]["pbrMetallicRoughness"]["baseColorFactor"],
            serde_json::json!([1.0, 1.0, 1.0, 1.0])
        );
        assert_eq!(document["materials"][0]["alphaMode"], "BLEND");
        let count: usize = document["meshes"][0]["primitives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|primitive| {
                let accessor = primitive["attributes"]["TEXCOORD_0"].as_u64().unwrap() as usize;
                document["accessors"][accessor]["count"].as_u64().unwrap() as usize
            })
            .sum();
        assert_eq!(count, mesh.faces.len() * 3);
        let mut changed = mesh.clone();
        changed.vertices[0][0] += 0.01;
        assert!(export_object_glb_with_uv(&request, &changed, Some(&uv)).is_err());
    }
    #[test]
    fn object_material_rejects_nonfinite_and_preserves_transparency() {
        let mut request = fixture();
        request.material.base_color[3] = 0.4;
        let field = build_object_field(&request).unwrap();
        let mesh = extract_object_surface(&field, &[]).unwrap();
        let glb = export_object_glb(&request, &mesh).unwrap();
        let len = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let doc: serde_json::Value = serde_json::from_slice(&glb[20..20 + len]).unwrap();
        assert_eq!(doc["materials"][0]["alphaMode"], "BLEND");
        request.material.roughness = f32::NAN;
        assert!(request.validate().is_err());
        assert!(export_object_glb(&request, &mesh).is_err());
    }

    struct EmptyExtension;
    impl ObjectExtension for EmptyExtension {
        fn adjust_field(
            &self,
            _request: &ObjectRequest,
            field: &mut ObjectField,
        ) -> Result<(), String> {
            field.values.fill(-1.0);
            Ok(())
        }
    }

    #[test]
    fn category_extension_is_optional_and_cannot_relabel_image_only_geometry_as_observed() {
        let request = fixture();
        assert!(reconstruct_object(&request, None).is_ok());
        assert!(reconstruct_object(&request, Some(&EmptyExtension)).is_err());
    }

    #[test]
    fn measured_3d_samples_are_tracked_separately_from_silhouettes() {
        let mut request = fixture();
        request.observations.push(ObjectObservation {
            position: [0.0; 3],
            tolerance: 2.0,
        });
        let result = reconstruct_object(&request, None).unwrap();
        assert_eq!(result.observed_faces, result.faces);
        assert_eq!(result.inferred_faces, 0);
    }
}
