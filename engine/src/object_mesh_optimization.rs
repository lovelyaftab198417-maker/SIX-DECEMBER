//! Lossless indexing of expanded triangle corners. Source mesh topology is never rewritten.
use crate::object_uv::ObjectUvResult;
use crate::{GeometryEvidence, ObjectMesh, ObjectRig};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
struct CornerKey {
    source: u32,
    uv: [u32; 2],
    material: u32,
    evidence: u8,
    joints: [u16; 4],
    weights: [u32; 4],
}

#[derive(Clone, Debug)]
pub struct OptimizedObjectBuffers {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub uvs: Vec<[f32; 2]>,
    pub joints: Option<Vec<[u16; 4]>>,
    pub weights: Option<Vec<[f32; 4]>>,
    pub indices: Vec<u32>,
    pub face_materials: Vec<u32>,
    pub face_evidence: Vec<GeometryEvidence>,
    /// Original source index for each output vertex; permits exact attribute remapping.
    pub source_vertices: Vec<u32>,
}
pub trait OptimizationObserver {
    fn progress(&mut self, percent: u8) -> bool;
}

pub fn optimize_object_buffers(
    mesh: &ObjectMesh,
    uv: Option<&ObjectUvResult>,
    materials: Option<&[u32]>,
    rig: Option<&ObjectRig>,
    budget_bytes: u64,
    mut observer: Option<&mut dyn OptimizationObserver>,
) -> Result<OptimizedObjectBuffers, String> {
    mesh.validate()?;
    if let Some(uv) = uv {
        if !uv.matches_geometry(mesh) || uv.face_corner_uvs.len() != mesh.faces.len() {
            return Err("UV geometry fingerprint or face mapping mismatch".into());
        }
    }
    if let Some(ids) = materials {
        if ids.len() != mesh.faces.len() {
            return Err("Material face mapping mismatch".into());
        }
    }
    if let Some(rig) = rig {
        rig.validate(mesh)?;
    }
    let corners = mesh
        .faces
        .len()
        .checked_mul(3)
        .ok_or("Index count overflow")?;
    // Conservative lifetime bound for key map, index buffer and expanded output.
    let maximum_unique = if uv.is_none() {
        mesh.vertices.len().saturating_mul(2).min(corners)
    } else {
        corners
    };
    let estimate = (maximum_unique as u64)
        .checked_mul(if rig.is_some() { 128 } else { 96 })
        .and_then(|n| n.checked_add(corners as u64 * 4))
        .and_then(|n| n.checked_add(mesh.faces.len() as u64 * 8))
        .ok_or("Optimization memory estimate overflow")?;
    if estimate > budget_bytes {
        return Err(format!(
            "Optimization preflight requires {estimate} bytes; budget {budget_bytes} bytes"
        ));
    }
    let mut result = OptimizedObjectBuffers {
        positions: Vec::new(),
        normals: Vec::new(),
        uvs: Vec::new(),
        joints: rig.map(|_| Vec::new()),
        weights: rig.map(|_| Vec::new()),
        indices: Vec::with_capacity(corners),
        face_materials: Vec::with_capacity(mesh.faces.len()),
        face_evidence: Vec::with_capacity(mesh.faces.len()),
        source_vertices: Vec::new(),
    };
    let mut mapping = HashMap::<CornerKey, u32>::new();
    for (face_id, face) in mesh.faces.iter().enumerate() {
        if face_id % 4096 == 0 {
            if let Some(observer) = observer.as_deref_mut() {
                if !observer.progress((face_id as u64 * 100 / mesh.faces.len() as u64) as u8) {
                    return Err("Mesh optimization cancelled".into());
                }
            }
        }
        let material = materials.map_or(0, |ids| ids[face_id]);
        let evidence = mesh.evidence[face_id];
        for (corner, &source) in face.iter().enumerate() {
            let coord = uv.map_or([0.0, 0.0], |u| u.face_corner_uvs[face_id][corner]);
            if !coord
                .iter()
                .all(|v| v.is_finite() && (0.0..=1.0).contains(v))
            {
                return Err("Invalid UV coordinate".into());
            }
            let (joints, weights) =
                rig.map_or(([0; 4], [0.0; 4]), |r| r.vertex_binding(source as usize));
            let key = CornerKey {
                source,
                uv: coord.map(f32::to_bits),
                material,
                evidence: if evidence == GeometryEvidence::Observed {
                    1
                } else {
                    0
                },
                joints,
                weights: weights.map(f32::to_bits),
            };
            let index = if let Some(&index) = mapping.get(&key) {
                index
            } else {
                let index = u32::try_from(result.positions.len())
                    .map_err(|_| "Too many optimized vertices")?;
                result.positions.push(mesh.vertices[source as usize]);
                result.normals.push(mesh.normals[source as usize]);
                result.uvs.push(coord);
                result.source_vertices.push(source);
                if let Some(ids) = result.joints.as_mut() {
                    ids.push(joints);
                }
                if let Some(values) = result.weights.as_mut() {
                    values.push(weights);
                }
                mapping.insert(key, index);
                index
            };
            result.indices.push(index);
        }
        result.face_materials.push(material);
        result.face_evidence.push(evidence);
    }
    if let Some(observer) = observer.as_deref_mut() {
        if !observer.progress(100) {
            return Err("Mesh optimization cancelled".into());
        }
    }
    result.validate_against(mesh, uv, materials, rig)?;
    Ok(result)
}

impl OptimizedObjectBuffers {
    pub fn validate_against(
        &self,
        mesh: &ObjectMesh,
        uv: Option<&ObjectUvResult>,
        materials: Option<&[u32]>,
        rig: Option<&ObjectRig>,
    ) -> Result<(), String> {
        if self.indices.len() != mesh.faces.len() * 3
            || self.face_materials.len() != mesh.faces.len()
            || self.face_evidence != mesh.evidence
            || self.positions.len() != self.normals.len()
            || self.positions.len() != self.uvs.len()
            || self.positions.len() != self.source_vertices.len()
        {
            return Err("Optimized buffer lengths mismatch".into());
        }
        for (face_id, face) in mesh.faces.iter().enumerate() {
            if self.face_materials[face_id] != materials.map_or(0, |m| m[face_id]) {
                return Err("Material boundary changed".into());
            }
            for corner in 0..3 {
                let out = self.indices[face_id * 3 + corner] as usize;
                let src = face[corner] as usize;
                if out >= self.positions.len()
                    || self.source_vertices[out] as usize != src
                    || self.positions[out].map(f32::to_bits) != mesh.vertices[src].map(f32::to_bits)
                    || self.normals[out].map(f32::to_bits) != mesh.normals[src].map(f32::to_bits)
                    || self.uvs[out].map(f32::to_bits)
                        != uv
                            .map_or([0.0, 0.0], |u| u.face_corner_uvs[face_id][corner])
                            .map(f32::to_bits)
                {
                    return Err("Optimized corner differs from source".into());
                }
                if let Some(rig) = rig {
                    let (j, w) = rig.vertex_binding(src);
                    if self.joints.as_ref().and_then(|v| v.get(out)) != Some(&j)
                        || self
                            .weights
                            .as_ref()
                            .and_then(|v| v.get(out))
                            .map(|v| v.map(f32::to_bits))
                            != Some(w.map(f32::to_bits))
                    {
                        return Err("Optimized rig binding differs from source".into());
                    }
                }
            }
        }
        Ok(())
    }
    pub fn buffer_bytes(&self) -> usize {
        self.positions.len() * 12
            + self.normals.len() * 12
            + self.uvs.len() * 8
            + self.indices.len() * 4
            + self.joints.as_ref().map_or(0, |v| v.len() * 8)
            + self.weights.as_ref().map_or(0, |v| v.len() * 16)
    }
}
