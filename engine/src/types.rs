use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Compute SHA-256 hash of bytes for provenance tracking.
pub fn compute_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// Method used to determine the scale of the object.
/// This distinguishes metric measurements from normalized units.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScaleMethod {
    /// Scale is unknown; only relative/normalized units are available.
    Unknown,
    /// Scale determined from a known reference length in the image.
    KnownReferenceLength,
    /// Scale determined from calibrated camera parameters.
    CalibratedCamera,
    /// Scale estimated from model prediction (not verified metric).
    ModelPrediction,
}

impl Default for ScaleMethod {
    fn default() -> Self {
        Self::Unknown
    }
}

/// A known length marked in an orthographic source view. Pixel coordinates use
/// the same top-left origin as the source image.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectReferenceMeasurement {
    pub start_px: [f32; 2],
    pub end_px: [f32; 2],
    pub length_metres: f32,
    #[serde(default)]
    pub uncertainty_metres: Option<f32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectBounds {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectProjection {
    pub horizontal: [f32; 3],
    pub vertical: [f32; 3],
    /// Unit vector pointing from the object toward this image's camera.
    pub outward: [f32; 3],
    pub horizontal_range: [f32; 2],
    pub vertical_range: [f32; 2],
}

#[derive(Clone, Debug)]
pub struct ObjectView {
    pub id: String,
    pub width: usize,
    pub height: usize,
    pub alpha: Vec<u8>,
    pub png: Option<Vec<u8>>,
    pub projection: ObjectProjection,
    /// SHA-256 hash of the source image bytes for provenance tracking.
    /// Optional for backward compatibility; recommended for production.
    pub source_hash: Option<String>,
    /// Method used to determine the scale of this view.
    /// Default is Unknown (normalized units only).
    pub scale_method: ScaleMethod,
    /// Uncertainty in the scale measurement, in the same unit as the scale.
    /// Only applicable when scale_method is not Unknown.
    pub scale_uncertainty: Option<f32>,
    pub reference_measurement: Option<ObjectReferenceMeasurement>,
}

impl ObjectView {
    pub fn reference_metres_per_unit(&self) -> Option<f32> {
        let reference = self.reference_measurement.as_ref()?;
        let dx = (reference.end_px[0] - reference.start_px[0])
            * (self.projection.horizontal_range[1] - self.projection.horizontal_range[0])
            / self.width as f32;
        let dy = (reference.end_px[1] - reference.start_px[1])
            * (self.projection.vertical_range[1] - self.projection.vertical_range[0])
            / self.height as f32;
        let model_length = dx.hypot(dy);
        (model_length > 0.0).then_some(reference.length_metres / model_length)
    }
}

pub(crate) fn object_scale_metadata(request: &ObjectRequest) -> serde_json::Value {
    if let Some(view) = request
        .views
        .iter()
        .find(|view| view.reference_measurement.is_some())
    {
        let reference = view.reference_measurement.as_ref().unwrap();
        serde_json::json!({
            "coordinateUnit": "model_unit",
            "metresPerModelUnit": view.reference_metres_per_unit(),
            "scaleMethod": "known_reference_length",
            "referenceViewId": view.id,
            "referenceSourceSha256": view.source_hash,
            "referenceStartPx": reference.start_px,
            "referenceEndPx": reference.end_px,
            "referenceLengthMetres": reference.length_metres,
            "referenceUncertaintyMetres": reference.uncertainty_metres,
            "geometryEvidence": "visible silhouette constrained; unseen shape inferred",
        })
    } else {
        serde_json::json!({
            "coordinateUnit": "normalized_model_unit",
            "metresPerModelUnit": null,
            "scaleMethod": "unknown",
        })
    }
}

pub(crate) fn object_export_scale(request: &ObjectRequest) -> Option<f32> {
    request
        .views
        .iter()
        .find_map(ObjectView::reference_metres_per_unit)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectMaterial {
    pub base_color: [f32; 4],
    pub roughness: f32,
    pub metallic: f32,
}

impl Default for ObjectMaterial {
    fn default() -> Self {
        Self {
            base_color: [0.72, 0.76, 0.82, 1.0],
            roughness: 0.82,
            metallic: 0.0,
        }
    }
}
impl ObjectMaterial {
    pub fn validate(&self) -> Result<(), String> {
        if !self
            .base_color
            .iter()
            .all(|v| v.is_finite() && (0.0..=1.0).contains(v))
            || !self.roughness.is_finite()
            || !(0.0..=1.0).contains(&self.roughness)
            || !self.metallic.is_finite()
            || !(0.0..=1.0).contains(&self.metallic)
        {
            return Err("Object material values must be in [0, 1]".into());
        }
        Ok(())
    }
}

/// Only measured three-dimensional samples belong here. Image silhouettes are constraints,
/// not direct observations of depth or hidden surfaces.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectObservation {
    pub position: [f32; 3],
    pub tolerance: f32,
}

#[derive(Clone, Debug)]
pub struct ObjectRequest {
    pub bounds: ObjectBounds,
    pub resolution: [usize; 3],
    pub views: Vec<ObjectView>,
    pub material: ObjectMaterial,
    pub observations: Vec<ObjectObservation>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GeometryEvidence {
    Observed,
    Inferred,
}

#[derive(Debug)]
pub struct ObjectResult {
    pub glb: Vec<u8>,
    pub vertices: usize,
    pub faces: usize,
    pub observed_faces: usize,
    pub inferred_faces: usize,
}

/// Reprojection error metrics for validating geometry correctness.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReprojectionError {
    /// Error for front view (if available)
    pub front_error: Option<f32>,
    /// Error for side view (if available)
    pub side_error: Option<f32>,
    /// Error for back view (if available)
    pub back_error: Option<f32>,
    /// Maximum error across all views
    pub max_error: f32,
}

impl ObjectRequest {
    pub fn validate(&self) -> Result<(), String> {
        self.validate_common(768)?;
        for axis in 0..3 {
            if !(8..=128).contains(&self.resolution[axis]) {
                return Err("Object resolution must be between 8 and 128 cells per axis".into());
            }
        }
        Ok(())
    }

    /// Quality Mode uses the Step 06 volume limits; Fast Mode keeps its original grid cap.
    pub fn validate_quality(&self) -> Result<(), String> {
        self.validate_common(768)?;
        let n = self
            .resolution
            .iter()
            .try_fold(1usize, |product, axis| {
                if !(8..=512).contains(axis) {
                    return None;
                }
                product.checked_mul(*axis)
            })
            .ok_or("Quality volume dimensions overflow or exceed 512 cells per axis")?;
        if n > 8_388_608 {
            return Err("Quality volume exceeds the checked voxel limit".into());
        }
        Ok(())
    }

    fn validate_common(&self, max_view_side: usize) -> Result<(), String> {
        for axis in 0..3 {
            if !self.bounds.min[axis].is_finite()
                || !self.bounds.max[axis].is_finite()
                || self.bounds.max[axis] <= self.bounds.min[axis]
            {
                return Err("Object bounds must have finite, positive extents".into());
            }
        }
        if self.views.is_empty() || self.views.len() > 8 {
            return Err("Provide one to eight calibrated object views".into());
        }
        if self.observations.len() > 256 {
            return Err("Too many observed 3D samples".into());
        }
        for sample in &self.observations {
            if !sample.position.iter().all(|v| v.is_finite())
                || !sample.tolerance.is_finite()
                || sample.tolerance <= 0.0
            {
                return Err(
                    "Observed 3D samples need finite positions and positive tolerances".into(),
                );
            }
        }
        self.material.validate()?;
        for (index, view) in self.views.iter().enumerate() {
            if let Some(reference) = &view.reference_measurement {
                if view.scale_method != ScaleMethod::KnownReferenceLength
                    || !reference.length_metres.is_finite()
                    || reference.length_metres <= 0.0
                    || reference.uncertainty_metres.is_some_and(|value| {
                        !value.is_finite() || value < 0.0 || value >= reference.length_metres
                    })
                    || !reference
                        .start_px
                        .iter()
                        .chain(reference.end_px.iter())
                        .all(|v| v.is_finite())
                    || reference.start_px[0] < 0.0
                    || reference.end_px[0] < 0.0
                    || reference.start_px[1] < 0.0
                    || reference.end_px[1] < 0.0
                    || reference.start_px[0] >= view.width as f32
                    || reference.end_px[0] >= view.width as f32
                    || reference.start_px[1] >= view.height as f32
                    || reference.end_px[1] >= view.height as f32
                    || !view
                        .reference_metres_per_unit()
                        .is_some_and(|v| v.is_finite() && v > 0.0)
                {
                    return Err(format!(
                        "Object view {} has an invalid reference measurement",
                        view.id
                    ));
                }
            } else if view.scale_method == ScaleMethod::KnownReferenceLength {
                return Err(format!(
                    "Object view {} needs a reference measurement",
                    view.id
                ));
            }
            if view.id.is_empty()
                || view.id.len() > 48
                || !view
                    .id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                || self.views[..index]
                    .iter()
                    .any(|earlier| earlier.id == view.id)
            {
                return Err(
                    "Object view IDs must be unique and use letters, digits, '-' or '_'".into(),
                );
            }
            if !(8..=max_view_side).contains(&view.width)
                || !(8..=max_view_side).contains(&view.height)
                || view.width.checked_mul(view.height) != Some(view.alpha.len())
            {
                return Err(format!(
                    "Object view {} has invalid dimensions or alpha data",
                    view.id
                ));
            }
            let p = &view.projection;
            for axis in [&p.horizontal, &p.vertical, &p.outward] {
                let length = axis.iter().map(|v| v * v).sum::<f32>().sqrt();
                if !length.is_finite() || (length - 1.0).abs() > 0.01 {
                    return Err(format!(
                        "Object view {} needs unit projection axes",
                        view.id
                    ));
                }
            }
            let dot = |a: &[f32; 3], b: &[f32; 3]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
            if dot(&p.horizontal, &p.vertical).abs() > 0.01
                || dot(&p.horizontal, &p.outward).abs() > 0.01
                || dot(&p.vertical, &p.outward).abs() > 0.01
            {
                return Err(format!(
                    "Object view {} needs orthogonal projection axes",
                    view.id
                ));
            }
            for range in [p.horizontal_range, p.vertical_range] {
                if !range.iter().all(|v| v.is_finite()) || range[1] <= range[0] {
                    return Err(format!(
                        "Object view {} has an invalid projection range",
                        view.id
                    ));
                }
            }
        }
        if self
            .views
            .iter()
            .filter(|view| view.reference_measurement.is_some())
            .count()
            > 1
        {
            return Err("Provide one reference measurement per request".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sha256_hash_computation() {
        let data = b"hello world";
        let hash = compute_sha256(data);
        // Known SHA-256 of "hello world"
        assert_eq!(
            hash,
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        );
        assert_eq!(hash.len(), 64);
    }

    #[test]
    fn test_sha256_hash_different_inputs() {
        let data1 = b"test";
        let data2 = b"test2";
        let hash1 = compute_sha256(data1);
        let hash2 = compute_sha256(data2);
        assert_ne!(hash1, hash2);
    }

    #[test]
    fn test_sha256_hash_empty_input() {
        let data = b"";
        let hash = compute_sha256(data);
        // Known SHA-256 of empty string
        assert_eq!(
            hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(hash.len(), 64);
    }

    #[test]
    fn test_scale_method_default_is_unknown() {
        let method = ScaleMethod::default();
        assert_eq!(method, ScaleMethod::Unknown);
    }

    #[test]
    fn test_scale_method_equality() {
        assert_eq!(ScaleMethod::Unknown, ScaleMethod::Unknown);
        assert_eq!(
            ScaleMethod::KnownReferenceLength,
            ScaleMethod::KnownReferenceLength
        );
        assert_ne!(ScaleMethod::Unknown, ScaleMethod::CalibratedCamera);
    }

    #[test]
    fn test_scale_method_serialization() {
        let method = ScaleMethod::CalibratedCamera;
        let serialized = serde_json::to_string(&method).unwrap();
        assert_eq!(serialized, "\"calibrated_camera\"");

        let deserialized: ScaleMethod = serde_json::from_str(&serialized).unwrap();
        assert_eq!(deserialized, ScaleMethod::CalibratedCamera);

        // Test other variants
        let unknown = ScaleMethod::Unknown;
        assert_eq!(serde_json::to_string(&unknown).unwrap(), "\"unknown\"");

        let known_ref = ScaleMethod::KnownReferenceLength;
        assert_eq!(
            serde_json::to_string(&known_ref).unwrap(),
            "\"known_reference_length\""
        );

        let model = ScaleMethod::ModelPrediction;
        assert_eq!(
            serde_json::to_string(&model).unwrap(),
            "\"model_prediction\""
        );
    }
}
