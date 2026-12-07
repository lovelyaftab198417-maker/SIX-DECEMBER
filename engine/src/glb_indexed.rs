//! Opt-in indexed glTF 2.0 export. The legacy exporter remains unchanged.
use crate::object_mesh_optimization::{OptimizationObserver, optimize_object_buffers};
use crate::object_uv::{ObjectUvResult, TextureEvidence};
use crate::object_uv_seams::validate_object_uv_result;
use crate::{GeometryEvidence, ObjectMesh, ObjectRequest, ObjectRig};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufWriter, Write},
    path::Path,
};

fn pad4(bytes: &mut Vec<u8>, value: u8) {
    while bytes.len() % 4 != 0 {
        bytes.push(value);
    }
}
fn push_view(bin: &mut Vec<u8>, views: &mut Vec<Value>, data: &[u8], target: Option<u32>) -> usize {
    pad4(bin, 0);
    let offset = bin.len();
    bin.extend_from_slice(data);
    let mut view = json!({"buffer":0,"byteOffset":offset,"byteLength":data.len()});
    if let Some(target) = target {
        view["target"] = json!(target);
    }
    views.push(view);
    views.len() - 1
}
fn floats3(values: &[[f32; 3]]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 12);
    for item in values {
        for value in item {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    bytes
}
fn floats2(values: &[[f32; 2]]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 8);
    for item in values {
        for value in item {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    bytes
}

pub fn export_object_glb_indexed(
    request: &ObjectRequest,
    mesh: &ObjectMesh,
    uv: Option<&ObjectUvResult>,
    rig: Option<&ObjectRig>,
    observer: Option<&mut dyn OptimizationObserver>,
) -> Result<Vec<u8>, String> {
    mesh.validate()?;
    request.material.validate()?;
    if let Some(rig) = rig {
        rig.validate(mesh)?;
    }
    if uv.is_none() && request.views.iter().any(|v| v.png.is_some()) {
        return Err("Indexed export requires UV baseline when view textures are present".into());
    }
    if let Some(uv) = uv {
        validate_object_uv_result(mesh, uv)?;
        if !uv.matches_geometry(mesh) {
            return Err("UV geometry fingerprint mismatch".into());
        }
    }
    let atlas_bytes = uv.map_or(0, |u| u.atlas_rgba.len() as u64);
    let face_count = mesh.faces.len() as u64;
    let mesh_bytes = (mesh.vertices.len() as u64)
        .checked_mul(24)
        .and_then(|v| v.checked_add(face_count * 13))
        .ok_or("Mesh size overflow")?;
    // Worst case: source + UV atlas + optimizer key/storage + BIN + returned GLB.
    // The estimate is intentionally conservative and reports failure explicitly.
    let maximum_unique = if uv.is_none() {
        mesh.vertices
            .len()
            .saturating_mul(2)
            .min(mesh.faces.len() * 3)
    } else {
        mesh.faces.len() * 3
    };
    let estimate = (maximum_unique as u64)
        .checked_mul(if rig.is_some() { 128 } else { 96 })
        .and_then(|v| v.checked_add(face_count * 12))
        .and_then(|v| v.checked_add(mesh_bytes))
        .and_then(|v| v.checked_add(atlas_bytes.checked_mul(3)?))
        .and_then(|v| v.checked_add(16 * 1024 * 1024))
        .ok_or("Indexed GLB estimate overflow")?;
    let budget = 256 * 1024 * 1024u64;
    if estimate > budget {
        return Err(format!(
            "Indexed GLB preflight requires {estimate} bytes; engine budget {budget} bytes"
        ));
    }
    let optimized = optimize_object_buffers(mesh, uv, None, rig, budget, observer)?;
    let mut bin = Vec::new();
    let mut views = Vec::<Value>::new();
    let mut accessors = Vec::<Value>::new();
    let mut images = Vec::<Value>::new();
    let mut textures = Vec::<Value>::new();
    if let Some(uv) = uv {
        let png = uv.png()?;
        let view = push_view(&mut bin, &mut views, &png, None);
        images.push(json!({"bufferView":view,"mimeType":"image/png"}));
        textures.push(json!({"source":0,"sampler":0}));
    }
    // Two provenance partitions. The local index maps preserve triangle order
    // within each partition and prevent material/evidence boundary sharing.
    let mut primitives = Vec::<Value>::new();
    for evidence in [GeometryEvidence::Observed, GeometryEvidence::Inferred] {
        let mut local = std::collections::HashMap::<u32, u32>::new();
        let mut source_indices = Vec::<usize>::new();
        let mut triangle_indices = Vec::<u32>::new();
        for face in 0..mesh.faces.len() {
            if optimized.face_evidence[face] != evidence {
                continue;
            }
            for corner in 0..3 {
                let global = optimized.indices[face * 3 + corner];
                let index = *local.entry(global).or_insert_with(|| {
                    let next = source_indices.len() as u32;
                    source_indices.push(global as usize);
                    next
                });
                triangle_indices.push(index);
            }
        }
        if triangle_indices.is_empty() {
            continue;
        }
        let positions: Vec<_> = source_indices
            .iter()
            .map(|&i| optimized.positions[i])
            .collect();
        let normals: Vec<_> = source_indices
            .iter()
            .map(|&i| optimized.normals[i])
            .collect();
        let texcoords: Vec<_> = source_indices.iter().map(|&i| {
            if uv.is_some() { crate::glb::atlas_uv_to_gltf(optimized.uvs[i]) } else { optimized.uvs[i] }
        }).collect();
        let mut attributes = serde_json::Map::new();
        for (name, bytes, kind) in [
            ("POSITION", floats3(&positions), "VEC3"),
            ("NORMAL", floats3(&normals), "VEC3"),
            ("TEXCOORD_0", floats2(&texcoords), "VEC2"),
        ] {
            let view = push_view(&mut bin, &mut views, &bytes, Some(34962));
            let count = if kind == "VEC2" {
                texcoords.len()
            } else {
                positions.len()
            };
            let mut accessor =
                json!({"bufferView":view,"componentType":5126,"count":count,"type":kind});
            if name == "POSITION" {
                let mut min = [f32::INFINITY; 3];
                let mut max = [f32::NEG_INFINITY; 3];
                for p in &positions {
                    for axis in 0..3 {
                        min[axis] = min[axis].min(p[axis]);
                        max[axis] = max[axis].max(p[axis]);
                    }
                }
                accessor["min"] = json!(min);
                accessor["max"] = json!(max);
            }
            accessors.push(accessor);
            attributes.insert(name.into(), json!(accessors.len() - 1));
        }
        if rig.is_some() {
            let ids = optimized.joints.as_ref().unwrap();
            let weights = optimized.weights.as_ref().unwrap();
            let mut id_bytes = Vec::with_capacity(source_indices.len() * 8);
            let mut weight_bytes = Vec::with_capacity(source_indices.len() * 16);
            for &i in &source_indices {
                for id in ids[i] {
                    id_bytes.extend_from_slice(&id.to_le_bytes());
                }
                for weight in weights[i] {
                    weight_bytes.extend_from_slice(&weight.to_le_bytes());
                }
            }
            let view = push_view(&mut bin, &mut views, &id_bytes, Some(34962));
            accessors.push(json!({"bufferView":view,"componentType":5123,"count":source_indices.len(),"type":"VEC4"}));
            attributes.insert("JOINTS_0".into(), json!(accessors.len() - 1));
            let view = push_view(&mut bin, &mut views, &weight_bytes, Some(34962));
            accessors.push(json!({"bufferView":view,"componentType":5126,"count":source_indices.len(),"type":"VEC4"}));
            attributes.insert("WEIGHTS_0".into(), json!(accessors.len() - 1));
        }
        let mut index_bytes = Vec::with_capacity(triangle_indices.len() * 4);
        for index in &triangle_indices {
            index_bytes.extend_from_slice(&index.to_le_bytes());
        }
        let view = push_view(&mut bin, &mut views, &index_bytes, Some(34963));
        accessors.push(json!({"bufferView":view,"componentType":5125,"count":triangle_indices.len(),"type":"SCALAR"}));
        primitives.push(json!({"attributes":attributes,"indices":accessors.len()-1,"material":0,"mode":4,
            "extras":{"geometryEvidence":if evidence==GeometryEvidence::Observed{"observed"}else{"inferred"},
                "faceCount":triangle_indices.len()/3}}));
    }
    if primitives.is_empty() {
        return Err("No indexed GLB primitives".into());
    }
    let mut material = json!({"pbrMetallicRoughness":{"baseColorFactor":request.material.base_color,
        "metallicFactor":request.material.metallic,"roughnessFactor":request.material.roughness},"doubleSided":true});
    if uv.is_some() {
        material["pbrMetallicRoughness"]["baseColorTexture"] = json!({"index":0});
        material["pbrMetallicRoughness"]["baseColorFactor"] =
            json!([1., 1., 1., request.material.base_color[3]]);
    }
    if uv.is_some() || request.material.base_color[3] < 1.0 {
        material["alphaMode"] = json!("BLEND");
    }
    let mut nodes = vec![json!({"mesh":0,"name":"Reconstructed Object"})];
    if let Some(scale) = crate::types::object_export_scale(request) {
        if rig.is_some() {
            return Err("Metric reference export with a rig needs a shared scene transform".into());
        }
        nodes[0]["scale"] = json!([scale, scale, scale]);
    }
    let mut skins = Vec::<Value>::new();
    let mut scene_nodes = vec![0usize];
    if let Some(rig) = rig {
        let mut bytes = Vec::with_capacity(rig.joints.len() * 64);
        for joint in &rig.joints {
            for value in joint.inverse_bind_matrix {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        let view = push_view(&mut bin, &mut views, &bytes, None);
        accessors.push(
            json!({"bufferView":view,"componentType":5126,"count":rig.joints.len(),"type":"MAT4"}),
        );
        for joint in &rig.joints {
            nodes.push(json!({"name":joint.name,"matrix":joint.local_matrix}));
        }
        for (i, joint) in rig.joints.iter().enumerate() {
            if let Some(parent) = joint.parent {
                let node = &mut nodes[parent as usize + 1];
                if node.get("children").is_none() {
                    node["children"] = json!([]);
                }
                node["children"].as_array_mut().unwrap().push(json!(i + 1));
            } else {
                scene_nodes.push(i + 1);
            }
        }
        nodes[0]["skin"] = json!(0);
        skins.push(json!({"joints":(1..=rig.joints.len()).collect::<Vec<_>>(),"inverseBindMatrices":accessors.len()-1}));
    }
    pad4(&mut bin, 0);
    let doc = json!({"asset":{"version":"2.0","generator":"Object Reconstruction Engine",
        "extras":{"objectScale":crate::types::object_scale_metadata(request)}},
        "scene":0,"scenes":[{"nodes":scene_nodes}],"nodes":nodes,"skins":skins,
        "meshes":[{"primitives":primitives,"extras":{"geometryEvidence":{
            "observedFaces":mesh.evidence.iter().filter(|e|**e==GeometryEvidence::Observed).count(),
            "inferredFaces":mesh.evidence.iter().filter(|e|**e==GeometryEvidence::Inferred).count()},
            "geometryFingerprint":crate::object_uv::object_geometry_fingerprint(mesh)}}],
        "buffers":[{"byteLength":bin.len()}],"bufferViews":views,"accessors":accessors,
        "materials":[material],"images":images,"textures":textures,
        "samplers":[{"magFilter":9729,"minFilter":9729,"wrapS":33071,"wrapT":33071}]});
    let mut json_bytes = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
    pad4(&mut json_bytes, b' ');
    let total = 12usize
        .checked_add(8 + json_bytes.len())
        .and_then(|v| v.checked_add(8 + bin.len()))
        .ok_or("GLB size overflow")?;
    let total_u32 = u32::try_from(total).map_err(|_| "GLB exceeds 4 GiB")?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&total_u32.to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(b"JSON");
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(b"BIN\0");
    out.extend_from_slice(&bin);
    validate_object_glb_structure(&out)?;
    Ok(out)
}

/// Validates the structural glTF contract emitted by the local exporter.
pub fn validate_object_glb_structure(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 28
        || &bytes[0..4] != b"glTF"
        || u32::from_le_bytes(bytes[4..8].try_into().unwrap()) != 2
        || u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize != bytes.len()
    {
        return Err("Invalid GLB header".into());
    }
    let json_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    if &bytes[16..20] != b"JSON" || json_len % 4 != 0 || 20 + json_len + 8 > bytes.len() {
        return Err("Invalid GLB JSON chunk".into());
    }
    let bin_at = 20 + json_len;
    let bin_len = u32::from_le_bytes(bytes[bin_at..bin_at + 4].try_into().unwrap()) as usize;
    if &bytes[bin_at + 4..bin_at + 8] != b"BIN\0"
        || bin_len % 4 != 0
        || bin_at + 8 + bin_len != bytes.len()
    {
        return Err("Invalid GLB BIN chunk".into());
    }
    let doc: Value = serde_json::from_slice(&bytes[20..bin_at]).map_err(|e| e.to_string())?;
    if doc["asset"]["version"] != "2.0"
        || doc["buffers"][0]["byteLength"].as_u64() != Some(bin_len as u64)
    {
        return Err("Invalid glTF asset or buffer length".into());
    }
    let views = doc["bufferViews"]
        .as_array()
        .ok_or("Missing buffer views")?;
    for view in views {
        let offset = view["byteOffset"].as_u64().ok_or("Invalid buffer offset")? as usize;
        let len = view["byteLength"]
            .as_u64()
            .ok_or("Invalid buffer view length")? as usize;
        if offset % 4 != 0 || offset.checked_add(len).is_none_or(|end| end > bin_len) {
            return Err("Misaligned or out-of-bounds buffer view".into());
        }
    }
    let accessors = doc["accessors"].as_array().ok_or("Missing accessors")?;
    for accessor in accessors {
        let view = accessor["bufferView"]
            .as_u64()
            .ok_or("Invalid accessor view")? as usize;
        let item = views.get(view).ok_or("Accessor view out of range")?;
        let component = match accessor["componentType"].as_u64() {
            Some(5123) => 2usize,
            Some(5125 | 5126) => 4,
            _ => return Err("Unsupported accessor component type".into()),
        };
        let width = match accessor["type"].as_str() {
            Some("SCALAR") => 1,
            Some("VEC2") => 2,
            Some("VEC3") => 3,
            Some("VEC4") => 4,
            Some("MAT4") => 16,
            _ => return Err("Unsupported accessor type".into()),
        };
        let count = accessor["count"].as_u64().ok_or("Invalid accessor count")? as usize;
        if count
            .checked_mul(component * width)
            .is_none_or(|needed| needed > item["byteLength"].as_u64().unwrap_or(0) as usize)
        {
            return Err("Accessor exceeds view".into());
        }
    }
    for primitive in doc["meshes"][0]["primitives"]
        .as_array()
        .ok_or("Missing primitives")?
    {
        let ids = primitive["indices"]
            .as_u64()
            .ok_or("Missing primitive indices")? as usize;
        if accessors.get(ids).is_none()
            || accessors[ids]["componentType"] != 5125
            || accessors[ids]["type"] != "SCALAR"
            || accessors[ids]["count"].as_u64().unwrap_or(0) % 3 != 0
        {
            return Err("Invalid triangle indices".into());
        }
        let position_id = primitive["attributes"]["POSITION"]
            .as_u64()
            .ok_or("Missing POSITION")? as usize;
        let vertex_count = accessors
            .get(position_id)
            .and_then(|a| a["count"].as_u64())
            .ok_or("Invalid POSITION accessor")? as usize;
        for name in ["POSITION", "NORMAL", "TEXCOORD_0"] {
            let id = primitive["attributes"][name]
                .as_u64()
                .ok_or("Missing vertex attribute")? as usize;
            if accessors.get(id).and_then(|a| a["count"].as_u64()) != Some(vertex_count as u64) {
                return Err("Vertex attribute count mismatch".into());
            }
        }
        let index_view = accessors[ids]["bufferView"].as_u64().unwrap() as usize;
        let offset = views[index_view]["byteOffset"].as_u64().unwrap() as usize;
        let count = accessors[ids]["count"].as_u64().unwrap() as usize;
        for chunk in bytes[bin_at + 8 + offset..bin_at + 8 + offset + count * 4].chunks_exact(4) {
            if u32::from_le_bytes(chunk.try_into().unwrap()) as usize >= vertex_count {
                return Err("Triangle index out of range".into());
            }
        }
        let joint_id = primitive["attributes"]["JOINTS_0"].as_u64();
        let weight_id = primitive["attributes"]["WEIGHTS_0"].as_u64();
        if joint_id.is_some() != weight_id.is_some() {
            return Err("Incomplete skin attributes".into());
        }
        for id in [joint_id, weight_id].into_iter().flatten() {
            if accessors.get(id as usize).and_then(|a| a["count"].as_u64())
                != Some(vertex_count as u64)
            {
                return Err("Skin attribute count mismatch".into());
            }
        }
        if primitive["material"]
            .as_u64()
            .is_none_or(|m| m as usize >= doc["materials"].as_array().map_or(0, Vec::len))
        {
            return Err("Invalid material reference".into());
        }
    }
    for image in doc["images"].as_array().ok_or("Invalid images")? {
        let view = image["bufferView"].as_u64().ok_or("Invalid image view")? as usize;
        let item = views.get(view).ok_or("Image view out of range")?;
        let offset = item["byteOffset"].as_u64().unwrap() as usize;
        let len = item["byteLength"].as_u64().unwrap() as usize;
        if image["mimeType"] != "image/png"
            || len < 8
            || &bytes[bin_at + 8 + offset..bin_at + 8 + offset + 8] != b"\x89PNG\r\n\x1a\n"
        {
            return Err("Invalid embedded PNG".into());
        }
    }
    for skin in doc["skins"].as_array().ok_or("Invalid skins")? {
        let joints = skin["joints"].as_array().ok_or("Missing skin joints")?;
        let node_count = doc["nodes"].as_array().ok_or("Missing nodes")?.len();
        if joints.is_empty()
            || joints
                .iter()
                .any(|j| j.as_u64().is_none_or(|n| n as usize >= node_count))
        {
            return Err("Invalid skin joint node".into());
        }
        let accessor_id = skin["inverseBindMatrices"]
            .as_u64()
            .ok_or("Missing inverse bind matrices")? as usize;
        if accessors.get(accessor_id).is_none_or(|a| {
            a["type"] != "MAT4"
                || a["componentType"] != 5126
                || a["count"].as_u64() != Some(joints.len() as u64)
        }) {
            return Err("Invalid inverse bind matrix accessor".into());
        }
    }
    Ok(())
}

pub fn write_object_glb_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    validate_object_glb_structure(bytes)?;
    let parent = path.parent().ok_or("GLB output needs parent directory")?;
    let name = path.file_name().ok_or("GLB output needs file name")?;
    let temp = parent.join(format!(
        ".{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let result = (|| -> Result<(), String> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temp, path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Writes the validated per-face UV baseline without face-expanded temporary arrays.
/// Each UV corner stays distinct. This is an opt-in file path for large atlases.
pub fn write_object_glb_streaming(
    path: &Path,
    request: &ObjectRequest,
    mesh: &ObjectMesh,
    uv: &ObjectUvResult,
    rig: Option<&ObjectRig>,
    observer: Option<&mut dyn OptimizationObserver>,
) -> Result<(), String> {
    write_object_glb_streaming_with_options(
        path,
        request,
        mesh,
        uv,
        rig,
        256 * 1024 * 1024,
        false,
        observer,
    )
}

/// Explicit Quality Mode export. The atlas remains transparent where texture is unobserved;
/// a separate user-material primitive renders those faces without inventing source colors.
pub fn write_object_glb_streaming_with_options(
    path: &Path,
    request: &ObjectRequest,
    mesh: &ObjectMesh,
    uv: &ObjectUvResult,
    rig: Option<&ObjectRig>,
    budget_bytes: u64,
    solid_unobserved: bool,
    mut observer: Option<&mut dyn OptimizationObserver>,
) -> Result<(), String> {
    mesh.validate()?;
    request.material.validate()?;
    if let Some(rig) = rig {
        rig.validate(mesh)?;
    }
    validate_object_uv_result(mesh, uv)?;
    if !uv.matches_geometry(mesh) {
        return Err("UV geometry fingerprint mismatch".into());
    }
    let png = uv.png()?;
    // Account for existing owned buffers and staging. The file itself is not held in RAM.
    let resident = (mesh.vertices.capacity() as u64)
        .checked_mul(24)
        .and_then(|n| n.checked_add(mesh.faces.capacity() as u64 * 12))
        .and_then(|n| n.checked_add(mesh.evidence.capacity() as u64))
        .and_then(|n| n.checked_add(uv.atlas_rgba.capacity() as u64))
        .and_then(|n| n.checked_add(uv.face_corner_uvs.capacity() as u64 * 24))
        .and_then(|n| {
            n.checked_add(
                uv.islands.capacity() as u64
                    * std::mem::size_of::<crate::object_uv::ObjectUvIsland>() as u64,
            )
        })
        .and_then(|n| n.checked_add(png.capacity() as u64))
        .and_then(|n| {
            n.checked_add(rig.map_or(0, |r| match &r.binding {
                crate::ObjectBinding::Rigid(ids) => ids.capacity() as u64 * 2,
                crate::ObjectBinding::Weighted { joints, weights } => {
                    (joints.capacity() as u64 * 8) + (weights.capacity() as u64 * 16)
                }
            }))
        })
        .and_then(|n| n.checked_add(16 * 1024 * 1024))
        .ok_or("Streaming export allocation estimate overflow")?;
    if budget_bytes == 0 || budget_bytes > 1024 * 1024 * 1024 {
        return Err("Streaming GLB budget must be within 1 GiB".into());
    }
    if resident > budget_bytes {
        return Err(format!(
            "Streaming GLB resident estimate {resident} exceeds configured {budget_bytes} byte budget"
        ));
    }
    let counts = [GeometryEvidence::Observed, GeometryEvidence::Inferred]
        .map(|kind| mesh.evidence.iter().filter(|e| **e == kind).count());
    let groups: Vec<(GeometryEvidence, bool, usize)> =
        [GeometryEvidence::Observed, GeometryEvidence::Inferred]
            .into_iter()
            .flat_map(|kind| {
                let variants = if solid_unobserved {
                    vec![true, false]
                } else {
                    vec![true]
                };
                variants.into_iter().map(move |projected| {
                    let count = mesh
                        .faces
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| {
                            mesh.evidence[*i] == kind
                                && (!solid_unobserved
                                    || (uv.islands[*i].texture_evidence
                                        == TextureEvidence::Projected)
                                        == projected)
                        })
                        .count();
                    (kind, projected, count)
                })
            })
            .filter(|(_, _, count)| *count > 0)
            .collect();
    let mut bin_len = 0usize;
    let mut views = Vec::<Value>::new();
    let mut accessors = Vec::<Value>::new();
    let mut add_view = |length: usize, target: Option<u32>| -> Result<usize, String> {
        bin_len = bin_len
            .checked_add((4 - bin_len % 4) % 4)
            .ok_or("BIN offset overflow")?;
        let offset = bin_len;
        bin_len = bin_len.checked_add(length).ok_or("BIN length overflow")?;
        let mut value = json!({"buffer":0,"byteOffset":offset,"byteLength":length});
        if let Some(target) = target {
            value["target"] = json!(target);
        }
        views.push(value);
        Ok(views.len() - 1)
    };
    add_view(png.len(), None)?;
    let mut primitives = Vec::<Value>::new();
    for &(kind, projected, faces) in &groups {
        let vertices = faces.checked_mul(3).ok_or("Vertex count overflow")?;
        let mut attributes = serde_json::Map::new();
        for (name, stride, attribute_type) in [
            ("POSITION", 12, "VEC3"),
            ("NORMAL", 12, "VEC3"),
            ("TEXCOORD_0", 8, "VEC2"),
        ] {
            let view = add_view(
                vertices
                    .checked_mul(stride)
                    .ok_or("Attribute size overflow")?,
                Some(34962),
            )?;
            let mut accessor = json!({"bufferView":view,"componentType":5126,"count":vertices,"type":attribute_type});
            if name == "POSITION" {
                let mut min = [f32::INFINITY; 3];
                let mut max = [f32::NEG_INFINITY; 3];
                for (face_id, face) in mesh.faces.iter().enumerate() {
                    if mesh.evidence[face_id] != kind
                        || solid_unobserved
                            && (uv.islands[face_id].texture_evidence == TextureEvidence::Projected)
                                != projected
                    {
                        continue;
                    }
                    for &id in face {
                        let point = mesh.vertices[id as usize];
                        for axis in 0..3 {
                            min[axis] = min[axis].min(point[axis]);
                            max[axis] = max[axis].max(point[axis]);
                        }
                    }
                }
                accessor["min"] = json!(min);
                accessor["max"] = json!(max);
            }
            accessors.push(accessor);
            attributes.insert(name.into(), json!(accessors.len() - 1));
        }
        if rig.is_some() {
            let view = add_view(
                vertices.checked_mul(8).ok_or("Joint size overflow")?,
                Some(34962),
            )?;
            accessors.push(
                json!({"bufferView":view,"componentType":5123,"count":vertices,"type":"VEC4"}),
            );
            attributes.insert("JOINTS_0".into(), json!(accessors.len() - 1));
            let view = add_view(
                vertices.checked_mul(16).ok_or("Weight size overflow")?,
                Some(34962),
            )?;
            accessors.push(
                json!({"bufferView":view,"componentType":5126,"count":vertices,"type":"VEC4"}),
            );
            attributes.insert("WEIGHTS_0".into(), json!(accessors.len() - 1));
        }
        let view = add_view(
            vertices.checked_mul(4).ok_or("Index size overflow")?,
            Some(34963),
        )?;
        accessors
            .push(json!({"bufferView":view,"componentType":5125,"count":vertices,"type":"SCALAR"}));
        primitives.push(json!({"attributes":attributes,"indices":accessors.len()-1,
            "material":if projected{0}else{1},"mode":4,
            "extras":{"geometryEvidence":if kind==GeometryEvidence::Observed{"observed"}else{"inferred"},
                "textureEvidence":if projected{"projected"}else{"unobserved"},"faceCount":faces}}));
    }
    let mut nodes = vec![json!({"mesh":0,"name":"Reconstructed Object"})];
    if let Some(scale) = crate::types::object_export_scale(request) {
        if rig.is_some() {
            return Err("Metric reference export with a rig needs a shared scene transform".into());
        }
        nodes[0]["scale"] = json!([scale, scale, scale]);
    }
    let mut scene_nodes = vec![0usize];
    let mut skins = Vec::<Value>::new();
    if let Some(rig) = rig {
        let view = add_view(
            rig.joints
                .len()
                .checked_mul(64)
                .ok_or("Skin size overflow")?,
            None,
        )?;
        accessors.push(
            json!({"bufferView":view,"componentType":5126,"count":rig.joints.len(),"type":"MAT4"}),
        );
        for joint in &rig.joints {
            nodes.push(json!({"name":joint.name,"matrix":joint.local_matrix}));
        }
        for (i, joint) in rig.joints.iter().enumerate() {
            if let Some(parent) = joint.parent {
                let node = &mut nodes[parent as usize + 1];
                if node.get("children").is_none() {
                    node["children"] = json!([]);
                }
                node["children"].as_array_mut().unwrap().push(json!(i + 1));
            } else {
                scene_nodes.push(i + 1);
            }
        }
        nodes[0]["skin"] = json!(0);
        skins.push(json!({"joints":(1..=rig.joints.len()).collect::<Vec<_>>(),"inverseBindMatrices":accessors.len()-1}));
    }
    bin_len = bin_len
        .checked_add((4 - bin_len % 4) % 4)
        .ok_or("BIN padding overflow")?;
    let mut material = json!({"pbrMetallicRoughness":{"baseColorFactor":[1.,1.,1.,request.material.base_color[3]],
        "baseColorTexture":{"index":0},"metallicFactor":request.material.metallic,
        "roughnessFactor":request.material.roughness},"doubleSided":true,"alphaMode":"BLEND"});
    if request.material.base_color[3] == 1.0 && uv.atlas_rgba.chunks_exact(4).all(|p| p[3] == 255) {
        material["alphaMode"] = json!("OPAQUE");
    }
    let materials = if solid_unobserved {
        vec![
            material,
            json!({"pbrMetallicRoughness":{"baseColorFactor":request.material.base_color,
            "metallicFactor":request.material.metallic,"roughnessFactor":request.material.roughness},
            "doubleSided":true,"alphaMode":if request.material.base_color[3]<1.0{"BLEND"}else{"OPAQUE"},
            "extras":{"textureEvidence":"unobserved","colorSource":"user_material_not_source_image"}}),
        ]
    } else {
        vec![material]
    };
    let doc = json!({"asset":{"version":"2.0","generator":"Object Reconstruction Engine",
        "extras":{"objectScale":crate::types::object_scale_metadata(request)}},
        "scene":0,"scenes":[{"nodes":scene_nodes}],"nodes":nodes,"skins":skins,
        "meshes":[{"primitives":primitives,"extras":{"geometryEvidence":{
            "observedFaces":counts[0],"inferredFaces":counts[1]},
            "geometryFingerprint":crate::object_uv::object_geometry_fingerprint(mesh)}}],
        "buffers":[{"byteLength":bin_len}],"bufferViews":views,"accessors":accessors,
        "materials":materials,"images":[{"bufferView":0,"mimeType":"image/png"}],
        "textures":[{"source":0,"sampler":0}],
        "samplers":[{"magFilter":9729,"minFilter":9729,"wrapS":33071,"wrapT":33071}]});
    let mut json_bytes = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
    pad4(&mut json_bytes, b' ');
    let total = 12usize
        .checked_add(8 + json_bytes.len())
        .and_then(|v| v.checked_add(8 + bin_len))
        .ok_or("GLB total size overflow")?;
    let total = u32::try_from(total).map_err(|_| "GLB exceeds 4 GiB")?;
    let parent = path.parent().ok_or("GLB output needs parent directory")?;
    let name = path.file_name().ok_or("GLB output needs file name")?;
    let temp = parent.join(format!(
        ".{}.{}.stream.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let result = (|| -> Result<(), String> {
        let file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        let mut writer = BufWriter::with_capacity(1024 * 1024, file);
        writer.write_all(b"glTF").map_err(|e| e.to_string())?;
        writer
            .write_all(&2u32.to_le_bytes())
            .map_err(|e| e.to_string())?;
        writer
            .write_all(&total.to_le_bytes())
            .map_err(|e| e.to_string())?;
        writer
            .write_all(&(json_bytes.len() as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        writer.write_all(b"JSON").map_err(|e| e.to_string())?;
        writer.write_all(&json_bytes).map_err(|e| e.to_string())?;
        writer
            .write_all(&(bin_len as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        writer.write_all(b"BIN\0").map_err(|e| e.to_string())?;
        let mut written = 0usize;
        let align = |writer: &mut BufWriter<fs::File>, written: &mut usize| -> Result<(), String> {
            while *written % 4 != 0 {
                writer.write_all(&[0]).map_err(|e| e.to_string())?;
                *written += 1;
            }
            Ok(())
        };
        align(&mut writer, &mut written)?;
        writer.write_all(&png).map_err(|e| e.to_string())?;
        written += png.len();
        for &(kind, projected, faces) in &groups {
            for attribute in 0..(if rig.is_some() { 6 } else { 4 }) {
                align(&mut writer, &mut written)?;
                let start = written;
                let mut local = 0u32;
                for (face_id, face) in mesh.faces.iter().enumerate() {
                    if mesh.evidence[face_id] != kind
                        || solid_unobserved
                            && (uv.islands[face_id].texture_evidence == TextureEvidence::Projected)
                                != projected
                    {
                        continue;
                    }
                    if face_id % 4096 == 0 && attribute == 0 {
                        if let Some(observer) = observer.as_deref_mut() {
                            if !observer
                                .progress((face_id as u64 * 100 / mesh.faces.len() as u64) as u8)
                            {
                                return Err("GLB export cancelled".into());
                            }
                        }
                    }
                    for (corner, &id) in face.iter().enumerate() {
                        let source = id as usize;
                        match attribute {
                            0 | 1 => {
                                for value in if attribute == 0 {
                                    mesh.vertices[source]
                                } else {
                                    mesh.normals[source]
                                } {
                                    writer
                                        .write_all(&value.to_le_bytes())
                                        .map_err(|e| e.to_string())?;
                                    written += 4;
                                }
                            }
                            2 => {
                                for value in crate::glb::atlas_uv_to_gltf(uv.face_corner_uvs[face_id][corner]) {
                                    writer
                                        .write_all(&value.to_le_bytes())
                                        .map_err(|e| e.to_string())?;
                                    written += 4;
                                }
                            }
                            3 if rig.is_some() => {
                                for id in rig.unwrap().vertex_binding(source).0 {
                                    writer
                                        .write_all(&id.to_le_bytes())
                                        .map_err(|e| e.to_string())?;
                                    written += 2;
                                }
                            }
                            4 if rig.is_some() => {
                                for value in rig.unwrap().vertex_binding(source).1 {
                                    writer
                                        .write_all(&value.to_le_bytes())
                                        .map_err(|e| e.to_string())?;
                                    written += 4;
                                }
                            }
                            _ => {
                                writer
                                    .write_all(&local.to_le_bytes())
                                    .map_err(|e| e.to_string())?;
                                written += 4;
                                local += 1;
                            }
                        }
                    }
                }
                let expected = match attribute {
                    0 | 1 => faces * 36,
                    2 => faces * 24,
                    3 if rig.is_some() => faces * 24,
                    4 if rig.is_some() => faces * 48,
                    _ => faces * 12,
                };
                if written - start != expected {
                    return Err("Streaming attribute byte count mismatch".into());
                }
            }
        }
        if let Some(rig) = rig {
            align(&mut writer, &mut written)?;
            for joint in &rig.joints {
                for value in joint.inverse_bind_matrix {
                    writer
                        .write_all(&value.to_le_bytes())
                        .map_err(|e| e.to_string())?;
                    written += 4;
                }
            }
        }
        align(&mut writer, &mut written)?;
        if written != bin_len {
            return Err("Streaming BIN length mismatch".into());
        }
        writer.flush().map_err(|e| e.to_string())?;
        writer
            .into_inner()
            .map_err(|e| e.to_string())?
            .sync_all()
            .map_err(|e| e.to_string())?;
        fs::rename(&temp, path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
