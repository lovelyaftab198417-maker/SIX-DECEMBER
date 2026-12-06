use crate::ObjectMesh;

/// Column-major glTF matrices. Rigging is supplied explicitly; reconstruction never invents joints.
#[derive(Clone, Debug)]
pub struct ObjectJoint {
    pub name: String,
    pub parent: Option<u16>,
    pub local_matrix: [f32; 16],
    pub inverse_bind_matrix: [f32; 16],
}

#[derive(Clone, Debug)]
pub enum ObjectBinding {
    Rigid(Vec<u16>),
    Weighted {
        joints: Vec<[u16; 4]>,
        weights: Vec<[f32; 4]>,
    },
}

#[derive(Clone, Debug)]
pub struct ObjectRig {
    pub joints: Vec<ObjectJoint>,
    pub binding: ObjectBinding,
}

impl ObjectRig {
    pub fn validate(&self, mesh: &ObjectMesh) -> Result<(), String> {
        mesh.validate()?;
        if self.joints.is_empty() || self.joints.len() > u16::MAX as usize {
            return Err("Rig needs 1..65535 joints".into());
        }
        for (index, joint) in self.joints.iter().enumerate() {
            if joint.name.is_empty()
                || joint.name.len() > 128
                || !joint
                    .local_matrix
                    .iter()
                    .chain(joint.inverse_bind_matrix.iter())
                    .all(|v| v.is_finite())
            {
                return Err("Rig contains an invalid joint name or matrix".into());
            }
            if joint
                .parent
                .is_some_and(|p| p as usize >= self.joints.len() || p as usize == index)
            {
                return Err("Rig contains an invalid parent index".into());
            }
            for matrix in [&joint.local_matrix, &joint.inverse_bind_matrix] {
                if matrix[3].abs() > 1e-5
                    || matrix[7].abs() > 1e-5
                    || matrix[11].abs() > 1e-5
                    || (matrix[15] - 1.0).abs() > 1e-5
                {
                    return Err("Rig requires finite affine matrices".into());
                }
            }
        }
        for start in 0..self.joints.len() {
            let mut current = Some(start);
            let mut steps = 0;
            while let Some(index) = current {
                steps += 1;
                if steps > self.joints.len() {
                    return Err("Rig joint hierarchy contains a cycle".into());
                }
                current = self.joints[index].parent.map(usize::from);
            }
        }
        match &self.binding {
            ObjectBinding::Rigid(joints) => {
                if joints.len() != mesh.vertices.len()
                    || joints.iter().any(|j| *j as usize >= self.joints.len())
                {
                    return Err("Invalid rigid vertex binding".into());
                }
            }
            ObjectBinding::Weighted { joints, weights } => {
                if joints.len() != mesh.vertices.len() || weights.len() != mesh.vertices.len() {
                    return Err("Invalid weighted vertex count".into());
                }
                for (ids, values) in joints.iter().zip(weights) {
                    let sum: f32 = values.iter().sum();
                    if !values
                        .iter()
                        .all(|v| v.is_finite() && (0.0..=1.0).contains(v))
                        || (sum - 1.0).abs() > 1e-4
                        || ids
                            .iter()
                            .zip(values)
                            .any(|(id, weight)| *weight > 0.0 && *id as usize >= self.joints.len())
                    {
                        return Err("Invalid or unnormalized vertex skin weights".into());
                    }
                }
            }
        }
        Ok(())
    }

    pub(crate) fn vertex_binding(&self, index: usize) -> ([u16; 4], [f32; 4]) {
        match &self.binding {
            ObjectBinding::Rigid(joints) => ([joints[index], 0, 0, 0], [1.0, 0.0, 0.0, 0.0]),
            ObjectBinding::Weighted { joints, weights } => (joints[index], weights[index]),
        }
    }
}
