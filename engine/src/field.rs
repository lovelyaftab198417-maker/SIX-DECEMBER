use crate::{ObjectBounds, ObjectRequest, ObjectView};

#[derive(Clone, Debug)]
pub struct ObjectField {
    pub values: Vec<f32>,
    pub shape: [usize; 3],
    pub bounds: ObjectBounds,
    pub resolution: [usize; 3],
}

impl ObjectField {
    pub fn index(&self, x: usize, y: usize, z: usize) -> usize {
        (z * self.shape[1] + y) * self.shape[0] + x
    }
    pub fn position(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        let cell = [x, y, z];
        std::array::from_fn(|axis| {
            let step =
                (self.bounds.max[axis] - self.bounds.min[axis]) / self.resolution[axis] as f32;
            self.bounds.min[axis] + (cell[axis] as f32 - 1.0) * step
        })
    }
}

pub(crate) fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub(crate) fn projected_uv(point: [f32; 3], view: &ObjectView) -> [f32; 2] {
    let projection = &view.projection;
    let horizontal = (dot(point, projection.horizontal) - projection.horizontal_range[0])
        / (projection.horizontal_range[1] - projection.horizontal_range[0]);
    let vertical = (dot(point, projection.vertical) - projection.vertical_range[0])
        / (projection.vertical_range[1] - projection.vertical_range[0]);
    [horizontal, 1.0 - vertical]
}

fn sample_alpha(view: &ObjectView, uv: [f32; 2]) -> f32 {
    if !uv[0].is_finite()
        || !uv[1].is_finite()
        || uv[0] < 0.0
        || uv[0] > 1.0
        || uv[1] < 0.0
        || uv[1] > 1.0
    {
        return 0.0;
    }
    let x = uv[0] * (view.width - 1) as f32;
    let y = uv[1] * (view.height - 1) as f32;
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min(view.width - 1);
    let y1 = (y0 + 1).min(view.height - 1);
    let tx = x - x0 as f32;
    let ty = y - y0 as f32;
    let at = |px: usize, py: usize| view.alpha[py * view.width + px] as f32 / 255.0;
    let top = at(x0, y0) * (1.0 - tx) + at(x1, y0) * tx;
    let bottom = at(x0, y1) * (1.0 - tx) + at(x1, y1) * tx;
    top * (1.0 - ty) + bottom * ty
}

pub fn build_object_field(request: &ObjectRequest) -> Result<ObjectField, String> {
    request.validate()?;
    let shape = request.resolution.map(|cells| cells + 3);
    let mut field = ObjectField {
        values: vec![-1.0; shape.iter().product()],
        shape,
        bounds: request.bounds.clone(),
        resolution: request.resolution,
    };
    for z in 1..shape[2] - 1 {
        for y in 1..shape[1] - 1 {
            for x in 1..shape[0] - 1 {
                let point = field.position(x, y, z);
                let confidence = request
                    .views
                    .iter()
                    .map(|view| sample_alpha(view, projected_uv(point, view)) - 0.5)
                    .fold(f32::INFINITY, f32::min);
                let index = field.index(x, y, z);
                field.values[index] = confidence;
            }
        }
    }
    Ok(field)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ObjectMaterial, ObjectProjection, ScaleMethod};

    #[test]
    fn orthographic_field_respects_object_bounds_and_masks() {
        let view = ObjectView {
            id: "camera_a".into(),
            width: 8,
            height: 8,
            alpha: vec![255; 64],
            png: None,
            projection: ObjectProjection {
                horizontal: [1.0, 0.0, 0.0],
                vertical: [0.0, 1.0, 0.0],
                outward: [0.0, 0.0, 1.0],
                horizontal_range: [-1.0, 1.0],
                vertical_range: [-1.0, 1.0],
            },
            source_hash: None,
            scale_method: ScaleMethod::Unknown,
            scale_uncertainty: None,
            reference_measurement: None,
        };
        let request = ObjectRequest {
            bounds: ObjectBounds {
                min: [-1.0; 3],
                max: [1.0; 3],
            },
            resolution: [8; 3],
            views: vec![
                view.clone(),
                ObjectView {
                    id: "camera_b".into(),
                    ..view
                },
            ],
            material: ObjectMaterial::default(),
            observations: vec![],
        };
        let field = build_object_field(&request).unwrap();
        assert!(field.values[field.index(5, 5, 5)] > 0.0);
        assert!(field.values[field.index(0, 5, 5)] < 0.0);
    }
}
