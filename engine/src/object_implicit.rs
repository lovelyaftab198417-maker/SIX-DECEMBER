//! Step 06-A: on-demand continuous implicit proxy from aligned silhouette and relative depth.
//! This is not a physical signed distance field: min-combined anisotropic distances are approximate.
use crate::mesh::ScalarField;

#[derive(Clone, Debug)]
pub struct ImplicitConfig {
    pub dimensions: [u32; 3],
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub thickness: f32,
    pub front_adjust: f32,
    pub back_adjust: f32,
    pub max_bytes: usize,
}
impl Default for ImplicitConfig {
    fn default() -> Self {
        Self {
            dimensions: [256, 384, 96],
            bounds_min: [-1.0; 3],
            bounds_max: [1.0; 3],
            thickness: 0.92,
            front_adjust: 0.0,
            back_adjust: 0.0,
            max_bytes: 64 * 1024 * 1024,
        }
    }
}

pub struct ObjectImplicitField {
    shape: [usize; 3],
    dimensions: [usize; 3],
    bounds_min: [f32; 3],
    spacing: [f32; 3],
    signed_xy: Vec<f32>,
    front: Vec<f32>,
    back: Vec<f32>,
}
fn chamfer(mask: &[u8], width: usize, height: usize, target_foreground: bool) -> Vec<f32> {
    let mut out = vec![1.0e6_f32; width * height];
    for i in 0..out.len() {
        if (mask[i] != 0) == target_foreground {
            out[i] = 0.0;
        }
    }
    const DIAG: f32 = std::f32::consts::SQRT_2;
    for y in 0..height {
        for x in 0..width {
            let i = y * width + x;
            let mut value = out[i];
            if x > 0 {
                value = value.min(out[i - 1] + 1.0);
            }
            if y > 0 {
                value = value.min(out[i - width] + 1.0);
                if x > 0 {
                    value = value.min(out[i - width - 1] + DIAG);
                }
                if x + 1 < width {
                    value = value.min(out[i - width + 1] + DIAG);
                }
            }
            out[i] = value;
        }
    }
    for y in (0..height).rev() {
        for x in (0..width).rev() {
            let i = y * width + x;
            let mut value = out[i];
            if x + 1 < width {
                value = value.min(out[i + 1] + 1.0);
            }
            if y + 1 < height {
                value = value.min(out[i + width] + 1.0);
                if x > 0 {
                    value = value.min(out[i + width - 1] + DIAG);
                }
                if x + 1 < width {
                    value = value.min(out[i + width + 1] + DIAG);
                }
            }
            out[i] = value;
        }
    }
    out
}
impl ObjectImplicitField {
    pub fn new(
        mask: &[u8],
        relative_depth: &[f32],
        validity: &[u8],
        config: &ImplicitConfig,
    ) -> Result<Self, String> {
        Self::build(mask, relative_depth, validity, config, false)
    }
    /// Experimental Step 13 path: retain the original Step 06 V1 half-thickness
    /// equation while keeping fractional zero crossings for mesh extraction.
    pub fn new_v1_aligned(
        mask: &[u8],
        relative_depth: &[f32],
        validity: &[u8],
        config: &ImplicitConfig,
    ) -> Result<Self, String> {
        Self::build(mask, relative_depth, validity, config, true)
    }
    fn build(
        mask: &[u8],
        relative_depth: &[f32],
        validity: &[u8],
        config: &ImplicitConfig,
        v1_aligned: bool,
    ) -> Result<Self, String> {
        let [nx, ny, nz] = config.dimensions.map(|v| v as usize);
        let pixels = nx.checked_mul(ny).ok_or("Implicit dimensions overflow")?;
        if nx < 2
            || ny < 2
            || nz < 2
            || nz > 4096
            || pixels > 16_777_216
            || mask.len() != pixels
            || relative_depth.len() != pixels
            || validity.len() != pixels
        {
            return Err("Invalid aligned implicit input dimensions".into());
        }
        if mask.iter().all(|v| *v == 0) {
            return Err("Empty implicit silhouette".into());
        }
        if !config.thickness.is_finite()
            || !(0.0..=1.0).contains(&config.thickness)
            || !config.front_adjust.is_finite()
            || !config.back_adjust.is_finite()
            || config.front_adjust.abs() > 1.0
            || config.back_adjust.abs() > 1.0
            || relative_depth
                .iter()
                .any(|v| !v.is_finite() || !(0.0..=1.0).contains(v))
            || config
                .bounds_min
                .iter()
                .zip(config.bounds_max)
                .any(|(a, b)| !a.is_finite() || !b.is_finite() || b <= *a)
        {
            return Err("Invalid implicit scale, bounds, or relative depth".into());
        }
        let padded = (nx + 2)
            .checked_mul(ny + 2)
            .ok_or("Implicit padding overflow")?;
        let estimate = padded
            .checked_mul(12)
            .and_then(|v| v.checked_add(pixels * 9))
            .ok_or("Implicit memory estimate overflow")?;
        if estimate > config.max_bytes {
            return Err("Implicit field memory budget exceeded".into());
        }
        let mut padded_mask = vec![0u8; padded];
        for y in 0..ny {
            for x in 0..nx {
                let i = y * nx + x;
                if mask[i] != 0 && validity[i] != 0 {
                    padded_mask[(y + 1) * (nx + 2) + x + 1] = 1;
                }
            }
        }
        let inside = chamfer(&padded_mask, nx + 2, ny + 2, false);
        let outside = chamfer(&padded_mask, nx + 2, ny + 2, true);
        let spacing = std::array::from_fn(|axis| {
            (config.bounds_max[axis] - config.bounds_min[axis]) / config.dimensions[axis] as f32
        });
        let xy_scale = spacing[0].min(spacing[1]);
        let mut signed_xy = vec![0.0_f32; pixels];
        let mut front = vec![0.0_f32; pixels];
        let mut back = vec![0.0_f32; pixels];
        let extent = config.bounds_max[2] - config.bounds_min[2];
        let center = (config.bounds_max[2] + config.bounds_min[2]) * 0.5;
        for y in 0..ny {
            for x in 0..nx {
                let i = y * nx + x;
                let p = (y + 1) * (nx + 2) + x + 1;
                signed_xy[i] = if padded_mask[p] != 0 {
                    (inside[p] - 0.5) * xy_scale
                } else {
                    -(outside[p] - 0.5) * xy_scale
                };
                let half = 0.5 * spacing[2]
                    + relative_depth[i]
                        * config.thickness
                        * (if v1_aligned {
                            (nz as f32 / 2.0 - 0.5) * spacing[2]
                        } else {
                            0.5 * extent
                        });
                front[i] = center + half + config.front_adjust * extent * 0.5;
                back[i] = center - half - config.back_adjust * extent * 0.5;
            }
        }
        Ok(Self {
            shape: [nx + 2, ny + 2, nz + 2],
            dimensions: [nx, ny, nz],
            bounds_min: config.bounds_min,
            spacing,
            signed_xy,
            front,
            back,
        })
    }
    pub fn estimated_storage_bytes(&self) -> usize {
        self.signed_xy.len() * 12
    }
    pub fn occupancy_at(&self, x: usize, y: usize, z: usize) -> bool {
        self.value(self.index(x + 1, self.dimensions[1] - y, z + 1)) >= 0.0
    }
}
impl ScalarField for ObjectImplicitField {
    fn min_normal_squared(&self) -> f32 {
        1e-24
    }
    fn shape(&self) -> [usize; 3] {
        self.shape
    }
    fn index(&self, x: usize, y: usize, z: usize) -> usize {
        (z * self.shape[1] + y) * self.shape[0] + x
    }
    fn position(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        let cell = [x, y, z];
        std::array::from_fn(|axis| {
            self.bounds_min[axis] + (cell[axis] as f32 - 0.5) * self.spacing[axis]
        })
    }
    fn value(&self, index: usize) -> f32 {
        let x = index % self.shape[0];
        let y = (index / self.shape[0]) % self.shape[1];
        let z = index / (self.shape[0] * self.shape[1]);
        if x == 0
            || y == 0
            || z == 0
            || x > self.dimensions[0]
            || y > self.dimensions[1]
            || z > self.dimensions[2]
        {
            return -1.0;
        }
        let i = (self.dimensions[1] - y) * self.dimensions[0] + x - 1;
        let world_z = self.position(x, y, z)[2];
        let scalar = self.signed_xy[i]
            .min(self.front[i] - world_z)
            .min(world_z - self.back[i]);
        // Exact zero on a grid vertex creates coincident edge intersections and cracks.
        let epsilon = self.spacing.iter().copied().fold(f32::INFINITY, f32::min) * 0.05;
        if scalar >= 0.0 {
            scalar.max(epsilon)
        } else {
            scalar.min(-epsilon)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::{MeshLimits, extract_object_surface_with_options};
    use crate::object_geometry::validate_geometry_with_threshold;
    fn sample(mask: Vec<u8>, depth_layers: u32) -> ObjectImplicitField {
        let config = ImplicitConfig {
            dimensions: [20, 20, depth_layers],
            bounds_min: [-1.0; 3],
            bounds_max: [1.0; 3],
            ..ImplicitConfig::default()
        };
        ObjectImplicitField::new(&mask, &vec![0.8; 400], &vec![255; 400], &config).unwrap()
    }
    #[test]
    fn cube_hole_and_separate_component_keep_topology() {
        let mut mask = vec![0; 400];
        for y in 3..16 {
            for x in 3..16 {
                mask[y * 20 + x] = 255;
            }
        }
        for y in 7..11 {
            for x in 7..11 {
                mask[y * 20 + x] = 0;
            }
        }
        mask[18 * 20 + 18] = 255;
        for depth in [16, 32] {
            let field = sample(mask.clone(), depth);
            assert!(field.occupancy_at(4, 4, depth as usize / 2));
            assert!(!field.occupancy_at(8, 8, depth as usize / 2));
            let mesh = extract_object_surface_with_options(
                &field,
                &[],
                MeshLimits {
                    max_vertices: 100_000,
                    max_faces: 200_000,
                },
                None,
            )
            .unwrap();
            assert!(!mesh.faces.is_empty());
            mesh.validate().unwrap();
            let quality = validate_geometry_with_threshold(&mesh, 1e-24);
            assert!(quality.valid, "{quality:?}");
            assert_eq!(quality.connected_components, 2);
        }
    }
    #[test]
    fn rejects_invalid_empty_and_budget() {
        let config = ImplicitConfig {
            dimensions: [20, 20, 16],
            ..ImplicitConfig::default()
        };
        assert!(
            ObjectImplicitField::new(&vec![0; 400], &vec![0.5; 400], &vec![255; 400], &config)
                .is_err()
        );
        let mut mask = vec![0; 400];
        mask[210] = 255;
        let low = ImplicitConfig {
            max_bytes: 1,
            ..config.clone()
        };
        assert!(ObjectImplicitField::new(&mask, &vec![0.5; 400], &vec![255; 400], &low).is_err());
        assert!(
            ObjectImplicitField::new(&mask, &vec![f32::NAN; 400], &vec![255; 400], &config)
                .is_err()
        );
    }
    #[test]
    fn v1_aligned_fractional_field_preserves_binary_column_samples() {
        let config = ImplicitConfig {
            dimensions: [20, 20, 16],
            bounds_min: [-1.0; 3],
            bounds_max: [1.0; 3],
            ..ImplicitConfig::default()
        };
        let mut mask = vec![0u8; 400];
        let mut depth = vec![0.0f32; 400];
        for y in 3..17 {
            for x in 3..17 {
                let i = y * 20 + x;
                mask[i] = 255;
                depth[i] = ((x + y) % 13) as f32 / 12.0;
            }
        }
        let field = ObjectImplicitField::new_v1_aligned(&mask, &depth, &mask, &config).unwrap();
        for y in 0..20 {
            for x in 0..20 {
                for z in 0..16 {
                    let half = 0.5 + depth[y * 20 + x] * (16.0 / 2.0 - 0.5) * config.thickness;
                    let expected = mask[y * 20 + x] != 0 && ((z as f32 - 7.5).abs() <= half);
                    assert_eq!(field.occupancy_at(x, y, z), expected, "column {x},{y},{z}");
                }
            }
        }
    }
    #[test]
    fn tiny_valid_fractional_mesh_can_enter_production_uv_baseline() {
        use crate::object_geometry::{validate_geometry, validate_geometry_scale_aware};
        use crate::object_uv::{ObjectUvConfig, generate_object_uv};
        let mut mask = vec![0u8; 400];
        for y in 3..17 {
            for x in 3..17 {
                mask[y * 20 + x] = 255;
            }
        }
        let field = sample(mask, 16);
        let mut mesh = extract_object_surface_with_options(
            &field,
            &[],
            MeshLimits {
                max_vertices: 100_000,
                max_faces: 200_000,
            },
            None,
        )
        .unwrap();
        for p in &mut mesh.vertices {
            for axis in p {
                *axis *= 0.001;
            }
        }
        mesh.recompute_normals();
        assert!(!validate_geometry(&mesh).valid);
        assert!(validate_geometry_scale_aware(&mesh).valid);
        let uv = generate_object_uv(
            &mesh,
            &[],
            ObjectUvConfig {
                tile_size: 4,
                max_atlas_bytes: 16 * 1048576,
            },
        )
        .unwrap();
        assert!(uv.matches_geometry(&mesh));
        let face = mesh.faces[0];
        mesh.vertices[face[0] as usize] = mesh.vertices[face[1] as usize];
        mesh.recompute_normals();
        assert!(!validate_geometry_scale_aware(&mesh).valid);
        assert!(
            generate_object_uv(
                &mesh,
                &[],
                ObjectUvConfig {
                    tile_size: 4,
                    max_atlas_bytes: 16 * 1048576
                }
            )
            .is_err()
        );
    }
}
