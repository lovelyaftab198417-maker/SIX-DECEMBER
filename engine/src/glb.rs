use crate::field::{dot, projected_uv};
use crate::object_rig::ObjectRig;
use crate::object_uv::ObjectUvResult;
use crate::object_uv_seams::validate_object_uv_result;
use crate::{ObjectMesh, ObjectRequest};
use serde_json::{Value, json};

/// Internal atlas UVs use a bottom-left origin; embedded PNG/glTF uses top-left.
pub(crate) fn atlas_uv_to_gltf(uv: [f32; 2]) -> [f32; 2] {
    [uv[0], 1.0 - uv[1]]
}

fn pad4(bytes: &mut Vec<u8>, value: u8) {
    while bytes.len() % 4 != 0 {
        bytes.push(value);
    }
}

fn append_floats(binary: &mut Vec<u8>, values: &[f32]) -> (usize, usize) {
    pad4(binary, 0);
    let offset = binary.len();
    for value in values {
        binary.extend_from_slice(&value.to_le_bytes());
    }
    (offset, binary.len() - offset)
}

pub fn export_object_glb(request: &ObjectRequest, mesh: &ObjectMesh) -> Result<Vec<u8>, String> {
    export_object_glb_with_uv(request, mesh, None)
}

/// Opt-in export of the validated per-face UV baseline. Experimental adaptive
/// charts are intentionally excluded until texture acceptance gates pass.
pub fn export_object_glb_with_uv(
    request: &ObjectRequest,
    mesh: &ObjectMesh,
    uv: Option<&ObjectUvResult>,
) -> Result<Vec<u8>, String> {
    export_object_glb_with_skin(request, mesh, uv, None)
}

/// Optional glTF skin. The unrigged export delegates here with `None` and keeps its contract.
pub fn export_object_glb_with_skin(
    request: &ObjectRequest,
    mesh: &ObjectMesh,
    uv: Option<&ObjectUvResult>,
    rig: Option<&ObjectRig>,
) -> Result<Vec<u8>, String> {
    mesh.validate()?;
    request.material.validate()?;
    if let Some(rig) = rig {
        rig.validate(mesh)?;
    }
    if let Some(rig) = rig {
        // The current writer holds per-group arrays, BIN and final GLB together.
        // Bound that lifetime conservatively before any skin-specific allocation.
        let estimated = (mesh.faces.len() as u64)
            .checked_mul(504)
            .and_then(|v| v.checked_add(rig.joints.len() as u64 * 128))
            .and_then(|v| v.checked_add(uv.map_or(0, |u| u.atlas_rgba.len() as u64 * 3)))
            .and_then(|v| v.checked_add(8 * 1024 * 1024))
            .ok_or("Skin export memory estimate overflow")?;
        if estimated > 256 * 1024 * 1024 {
            return Err(format!(
                "Skin GLB preflight requires {estimated} bytes; engine budget 268435456 bytes"
            ));
        }
    }
    if let Some(uv) = uv {
        validate_object_uv_result(mesh, uv)?;
        if !uv.matches_geometry(mesh) || uv.face_corner_uvs.len() != mesh.faces.len() {
            return Err("UV atlas geometry fingerprint or face mapping mismatch".into());
        }
        let [width, height] = uv.report.atlas_size;
        let atlas_bytes = (width as u64)
            .checked_mul(height as u64)
            .and_then(|n| n.checked_mul(4))
            .ok_or("UV atlas size overflow")?;
        if width == 0 || height == 0 || atlas_bytes != uv.atlas_rgba.len() as u64 {
            return Err("Invalid UV atlas RGBA buffer".into());
        }
        let vertex_bytes = (mesh.faces.len() as u64)
            .checked_mul(96)
            .ok_or("UV GLB vertex size overflow")?;
        let estimated = vertex_bytes
            .checked_mul(3)
            .and_then(|n| n.checked_add(atlas_bytes.checked_mul(3)?))
            .and_then(|n| n.checked_add(8 * 1024 * 1024))
            .ok_or("UV GLB memory estimate overflow")?;
        if estimated > 256 * 1024 * 1024 {
            return Err(format!(
                "UV GLB preflight requires {estimated} bytes; engine budget 268435456 bytes"
            ));
        }
    }
    let mut binary = Vec::new();
    let mut buffer_views: Vec<Value> = Vec::new();
    let mut accessors: Vec<Value> = Vec::new();
    let mut images: Vec<Value> = Vec::new();
    let mut textures: Vec<Value> = Vec::new();
    let mut materials = vec![json!({
        "name": "Object base material",
        "pbrMetallicRoughness": {
            "baseColorFactor": request.material.base_color,
            "metallicFactor": request.material.metallic,
            "roughnessFactor": request.material.roughness
        },
        "doubleSided": true
    })];
    if request.material.base_color[3] < 1.0 || uv.is_some() {
        materials[0]["alphaMode"] = json!("BLEND");
    }
    let mut material_for_view = vec![0usize; request.views.len()];
    if let Some(uv) = uv {
        let png = uv.png()?;
        let view_index = buffer_views.len();
        buffer_views.push(json!({"buffer":0,"byteOffset":binary.len(),"byteLength":png.len()}));
        binary.extend_from_slice(&png);
        images.push(json!({"bufferView":view_index,"mimeType":"image/png","name":"Object UV baseline atlas"}));
        textures.push(json!({"source":0,"sampler":0}));
        // glTF multiplies texture RGB by baseColorFactor. Keep projected color
        // unchanged while retaining the requested material opacity.
        materials[0]["pbrMetallicRoughness"]["baseColorFactor"] =
            json!([1.0, 1.0, 1.0, request.material.base_color[3]]);
        materials[0]["pbrMetallicRoughness"]["baseColorTexture"] = json!({"index":0});
    }
    for (index, view) in request.views.iter().enumerate() {
        if uv.is_some() {
            break;
        }
        if let Some(png) = &view.png {
            if png.len() < 8 || &png[..8] != b"\x89PNG\r\n\x1a\n" {
                return Err(format!(
                    "Object view {} has invalid PNG texture bytes",
                    view.id
                ));
            }
            pad4(&mut binary, 0);
            let view_index = buffer_views.len();
            buffer_views
                .push(json!({"buffer": 0, "byteOffset": binary.len(), "byteLength": png.len()}));
            binary.extend_from_slice(png);
            let image_index = images.len();
            images
                .push(json!({"bufferView": view_index, "mimeType": "image/png", "name": view.id}));
            let texture_index = textures.len();
            textures.push(json!({"source": image_index, "sampler": 0}));
            material_for_view[index] = materials.len();
            materials.push(json!({
                "name": format!("Object view {}", view.id),
                "pbrMetallicRoughness": {
                    "baseColorFactor": request.material.base_color,
                    "baseColorTexture": {"index": texture_index},
                    "metallicFactor": request.material.metallic,
                    "roughnessFactor": request.material.roughness
                },
                "doubleSided": true,
                "alphaMode": "BLEND"
            }));
        }
    }

    // Separate observed and inferred geometry into primitives so provenance survives export.
    let mut groups = vec![Vec::<usize>::new(); materials.len() * 2];
    for (face_index, face) in mesh.faces.iter().enumerate() {
        let a = mesh.vertices[face[0] as usize];
        let b = mesh.vertices[face[1] as usize];
        let c = mesh.vertices[face[2] as usize];
        let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let normal = [
            ab[1] * ac[2] - ab[2] * ac[1],
            ab[2] * ac[0] - ab[0] * ac[2],
            ab[0] * ac[1] - ab[1] * ac[0],
        ];
        let normal_length = dot(normal, normal).sqrt();
        let mut selected = 0;
        let mut score = 0.05;
        for (index, view) in request.views.iter().enumerate() {
            if uv.is_some() {
                break;
            }
            if view.png.is_none() {
                continue;
            }
            let candidate = if normal_length > 0.0 {
                dot(normal, view.projection.outward) / normal_length
            } else {
                0.0
            };
            if candidate > score {
                score = candidate;
                selected = material_for_view[index];
            }
        }
        let evidence_index = if mesh.evidence[face_index] == crate::GeometryEvidence::Observed {
            0
        } else {
            1
        };
        groups[selected * 2 + evidence_index].push(face_index);
    }

    let mut primitives = Vec::new();
    for (group_index, group) in groups.iter().enumerate() {
        if group.is_empty() {
            continue;
        }
        let material_index = group_index / 2;
        let evidence_name = if group_index % 2 == 0 {
            "observed"
        } else {
            "inferred"
        };
        let view = request
            .views
            .iter()
            .enumerate()
            .find(|(index, _)| material_for_view[*index] == material_index && material_index != 0)
            .map(|(_, view)| view);
        let mut positions = Vec::with_capacity(group.len() * 9);
        let mut normals = Vec::with_capacity(group.len() * 9);
        let mut uvs = Vec::with_capacity(group.len() * 6);
        let mut skin_joints = if rig.is_some() {
            Some(Vec::<u16>::with_capacity(group.len() * 12))
        } else {
            None
        };
        let mut skin_weights = if rig.is_some() {
            Some(Vec::<f32>::with_capacity(group.len() * 12))
        } else {
            None
        };
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        for face_index in group {
            for (corner, index) in mesh.faces[*face_index].into_iter().enumerate() {
                let position = mesh.vertices[index as usize];
                let normal = mesh.normals[index as usize];
                for axis in 0..3 {
                    min[axis] = min[axis].min(position[axis]);
                    max[axis] = max[axis].max(position[axis]);
                }
                positions.extend_from_slice(&position);
                normals.extend_from_slice(&normal);
                let coordinate = if let Some(atlas) = uv {
                    atlas_uv_to_gltf(atlas.face_corner_uvs[*face_index][corner])
                } else {
                    view.map(|view| projected_uv(position, view))
                        .unwrap_or([0.0, 0.0])
                };
                if !coordinate
                    .iter()
                    .all(|v| v.is_finite() && (0.0..=1.0).contains(v))
                {
                    return Err("UV coordinate outside atlas bounds".into());
                }
                uvs.extend_from_slice(&coordinate);
                if let Some(rig) = rig {
                    let (ids, weights) = rig.vertex_binding(index as usize);
                    skin_joints.as_mut().unwrap().extend_from_slice(&ids);
                    skin_weights.as_mut().unwrap().extend_from_slice(&weights);
                }
            }
        }
        let mut attributes = serde_json::Map::new();
        for (name, values, kind) in [
            ("POSITION", &positions, "VEC3"),
            ("NORMAL", &normals, "VEC3"),
            ("TEXCOORD_0", &uvs, "VEC2"),
        ] {
            let (offset, length) = append_floats(&mut binary, values);
            let buffer_index = buffer_views.len();
            buffer_views.push(
                json!({"buffer": 0, "byteOffset": offset, "byteLength": length, "target": 34962}),
            );
            let accessor_index = accessors.len();
            let mut accessor = json!({"bufferView": buffer_index, "componentType": 5126, "count": values.len() / if kind == "VEC3" { 3 } else { 2 }, "type": kind});
            if name == "POSITION" {
                accessor["min"] = json!(min);
                accessor["max"] = json!(max);
            }
            accessors.push(accessor);
            attributes.insert(name.into(), json!(accessor_index));
        }
        if let (Some(joints), Some(weights)) = (skin_joints, skin_weights) {
            pad4(&mut binary, 0);
            let offset = binary.len();
            for id in &joints {
                binary.extend_from_slice(&id.to_le_bytes());
            }
            let view_index = buffer_views.len();
            buffer_views.push(json!({"buffer":0,"byteOffset":offset,"byteLength":binary.len()-offset,"target":34962}));
            let accessor_index = accessors.len();
            accessors.push(json!({"bufferView":view_index,"componentType":5123,"count":joints.len()/4,"type":"VEC4"}));
            attributes.insert("JOINTS_0".into(), json!(accessor_index));
            let (offset, length) = append_floats(&mut binary, &weights);
            let view_index = buffer_views.len();
            buffer_views
                .push(json!({"buffer":0,"byteOffset":offset,"byteLength":length,"target":34962}));
            let accessor_index = accessors.len();
            accessors.push(json!({"bufferView":view_index,"componentType":5126,"count":weights.len()/4,"type":"VEC4"}));
            attributes.insert("WEIGHTS_0".into(), json!(accessor_index));
        }
        primitives.push(
            json!({"attributes": attributes, "material": material_index, "mode": 4,
            "extras": {"geometryEvidence": evidence_name, "faceCount": group.len()}}),
        );
    }
    if primitives.is_empty() {
        return Err("Object GLB has no renderable triangles".into());
    }
    pad4(&mut binary, 0);
    let observed = mesh
        .evidence
        .iter()
        .filter(|source| **source == crate::GeometryEvidence::Observed)
        .count();
    let mut nodes = vec![json!({"mesh":0,"name":"Reconstructed Object"})];
    if let Some(scale) = crate::types::object_export_scale(request) {
        if rig.is_some() {
            return Err("Metric reference export with a rig needs a shared scene transform".into());
        }
        nodes[0]["scale"] = json!([scale, scale, scale]);
    }
    let mut skins = Vec::<Value>::new();
    if let Some(rig) = rig {
        let mut matrices = Vec::with_capacity(rig.joints.len() * 16);
        for joint in &rig.joints {
            matrices.extend_from_slice(&joint.inverse_bind_matrix);
        }
        let (offset, length) = append_floats(&mut binary, &matrices);
        let view_index = buffer_views.len();
        buffer_views.push(json!({"buffer":0,"byteOffset":offset,"byteLength":length}));
        let accessor_index = accessors.len();
        accessors.push(json!({"bufferView":view_index,"componentType":5126,"count":rig.joints.len(),"type":"MAT4"}));
        for joint in &rig.joints {
            nodes.push(json!({"name":joint.name,"matrix":joint.local_matrix}));
        }
        for (index, joint) in rig.joints.iter().enumerate() {
            let node_index = index + 1;
            if let Some(parent) = joint.parent {
                let parent_node = &mut nodes[parent as usize + 1];
                if parent_node.get("children").is_none() {
                    parent_node["children"] = json!([]);
                }
                parent_node["children"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!(node_index));
            }
        }
        nodes[0]["skin"] = json!(0);
        skins.push(json!({"joints":(1..=rig.joints.len()).collect::<Vec<_>>(),"inverseBindMatrices":accessor_index}));
    }
    pad4(&mut binary, 0);
    let scene_nodes = if rig.is_some() {
        let mut roots = vec![0usize];
        for (index, joint) in rig.unwrap().joints.iter().enumerate() {
            if joint.parent.is_none() {
                roots.push(index + 1);
            }
        }
        roots
    } else {
        vec![0usize]
    };
    let document = json!({
        "asset": {"version": "2.0", "generator": "Object Reconstruction Engine",
            "extras": {"objectScale": crate::types::object_scale_metadata(request)}},
        "scene": 0,
        "scenes": [{"nodes": scene_nodes}],
        "nodes": nodes,
        "skins": skins,
        "meshes": [{"primitives": primitives, "extras": {
            "geometryEvidence": {"observedFaces": observed, "inferredFaces": mesh.faces.len() - observed},
            "sourceViewIds": request.views.iter().map(|view| view.id.as_str()).collect::<Vec<_>>()
        }}],
        "buffers": [{"byteLength": binary.len()}],
        "bufferViews": buffer_views,
        "accessors": accessors,
        "materials": materials,
        "images": images,
        "textures": textures,
        "samplers": [{"magFilter": 9729, "minFilter": 9729, "wrapS": 33071, "wrapT": 33071}]
    });
    let mut json_bytes = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
    pad4(&mut json_bytes, b' ');
    let total_length = 12usize + 8 + json_bytes.len() + 8 + binary.len();
    let total_length = u32::try_from(total_length).map_err(|_| "Object GLB exceeds 4 GiB")?;
    let mut glb = Vec::with_capacity(total_length as usize);
    glb.extend_from_slice(b"glTF");
    glb.extend_from_slice(&2u32.to_le_bytes());
    glb.extend_from_slice(&total_length.to_le_bytes());
    glb.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    glb.extend_from_slice(b"JSON");
    glb.extend_from_slice(&json_bytes);
    glb.extend_from_slice(&(binary.len() as u32).to_le_bytes());
    glb.extend_from_slice(b"BIN\0");
    glb.extend_from_slice(&binary);
    Ok(glb)
}
