//! Universal configuration contract shared by independent product adapters.
//! A stage ID reserves a pipeline position; it does not claim implementation.
use crate::{
    ObjectMesh,
    object_uv::{
        ObjectPerspectiveTextureView, ObjectTextureView, ObjectUvConfig, ObjectUvIsland,
        ObjectUvResult, generate_object_uv, generate_object_uv_cancellable,
        generate_object_uv_perspective, generate_object_uv_perspective_cancellable,
    },
    object_uv_charts::ObjectChartConfig,
    object_uv_seams::ObjectSeamMode,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::AtomicBool;

pub const MAX_ENGINE_MEMORY_BYTES: u64 = 256 * 1024 * 1024;
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectMemoryEstimate {
    pub mesh_bytes: u64,
    pub source_bytes: u64,
    pub atlas_bytes: u64,
    pub visibility_bytes: u64,
    pub uv_metadata_bytes: u64,
    pub png_staging_bytes: u64,
    pub safety_margin_bytes: u64,
    pub total_bytes: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectBudgetDiagnostic {
    pub code: String,
    pub quality: ObjectQuality,
    pub requested_bytes: u64,
    pub budget_bytes: u64,
    pub suggestion: String,
}
impl std::fmt::Display for ObjectBudgetDiagnostic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}: requested {} bytes exceeds or invalidates {} byte budget; {}",
            self.code, self.requested_bytes, self.budget_bytes, self.suggestion
        )
    }
}
impl std::error::Error for ObjectBudgetDiagnostic {}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", content = "detail", rename_all = "snake_case")]
pub enum ObjectProfileError {
    Budget(ObjectBudgetDiagnostic),
    Processing(String),
}
impl std::fmt::Display for ObjectProfileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Budget(error) => write!(f, "{error}"),
            Self::Processing(error) => write!(f, "{error}"),
        }
    }
}
impl std::error::Error for ObjectProfileError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u8", into = "u8")]
pub struct ObjectStageId(u8);
impl ObjectStageId {
    pub fn new(number: u8) -> Result<Self, String> {
        if (1..=13).contains(&number) {
            Ok(Self(number))
        } else {
            Err("Object pipeline stage ID must be in 1..=13".into())
        }
    }
    pub fn number(self) -> u8 {
        self.0
    }
}
impl TryFrom<u8> for ObjectStageId {
    type Error = String;
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}
impl From<ObjectStageId> for u8 {
    fn from(value: ObjectStageId) -> Self {
        value.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectQuality {
    Original,
    Balanced,
    HighQuality,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectDepthStorage {
    Uint8,
    Uint16,
    Float32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectScalarStorage {
    Float32,
    Float64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectPrecisionProfile {
    pub depth: ObjectDepthStorage,
    pub geometry: ObjectScalarStorage,
    pub uv: ObjectScalarStorage,
}
impl Default for ObjectPrecisionProfile {
    fn default() -> Self {
        Self {
            depth: ObjectDepthStorage::Float32,
            geometry: ObjectScalarStorage::Float32,
            uv: ObjectScalarStorage::Float32,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ObjectCoreProfile {
    pub quality: ObjectQuality,
    pub precision: ObjectPrecisionProfile,
    /// Upper limit for the stage; this is not a measured process peak.
    pub memory_budget_bytes: u64,
    /// Raw UV atlas and visibility-buffer allocation bound.
    pub uv_buffer_budget_bytes: u64,
    pub uv_tile_size: u32,
    pub chart_padding: u32,
    pub chart_max_shape_stretch: f32,
    pub chart_overlap_pair_limit: u64,
}
impl Default for ObjectCoreProfile {
    fn default() -> Self {
        Self::for_quality(ObjectQuality::HighQuality)
    }
}
impl ObjectCoreProfile {
    pub fn for_quality(quality: ObjectQuality) -> Self {
        let (memory, uv) = match quality {
            ObjectQuality::Original => (128, 96),
            ObjectQuality::Balanced => (192, 160),
            ObjectQuality::HighQuality => (256, 224),
        };
        Self {
            quality,
            precision: ObjectPrecisionProfile::default(),
            memory_budget_bytes: memory * 1024 * 1024,
            uv_buffer_budget_bytes: uv * 1024 * 1024,
            uv_tile_size: 8,
            chart_padding: 1,
            chart_max_shape_stretch: 12.0,
            chart_overlap_pair_limit: 2_000_000,
        }
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.precision.geometry != ObjectScalarStorage::Float32
            || self.precision.uv != ObjectScalarStorage::Float32
        {
            return Err(
                "Float64 geometry or UV storage is not implemented in the shared core".into(),
            );
        }
        if !(4..=256).contains(&self.uv_tile_size) || self.chart_padding == 0 {
            return Err("Invalid UV tile size or chart padding".into());
        }
        if self.memory_budget_bytes == 0
            || self.uv_buffer_budget_bytes == 0
            || self.uv_buffer_budget_bytes > self.memory_budget_bytes
            || self.memory_budget_bytes > MAX_ENGINE_MEMORY_BYTES
        {
            return Err(
                "UV buffer budget must be positive and within total stage memory budget".into(),
            );
        }
        if !self.chart_max_shape_stretch.is_finite()
            || self.chart_max_shape_stretch < 1.0
            || self.chart_overlap_pair_limit == 0
        {
            return Err("Invalid chart distortion or overlap work limit".into());
        }
        Ok(())
    }
    pub fn seam_mode(&self) -> ObjectSeamMode {
        match self.quality {
            ObjectQuality::Original => ObjectSeamMode::Original,
            ObjectQuality::Balanced => ObjectSeamMode::Balanced,
            ObjectQuality::HighQuality => ObjectSeamMode::HighQuality,
        }
    }
    pub fn uv_config(&self) -> Result<ObjectUvConfig, String> {
        self.validate()?;
        if self.uv_tile_size > 128 {
            return Err("Current per-face UV baker supports tiles up to 128 pixels".into());
        }
        Ok(ObjectUvConfig {
            tile_size: self.uv_tile_size,
            max_atlas_bytes: self.uv_buffer_budget_bytes,
        })
    }
    pub fn chart_config(&self) -> Result<ObjectChartConfig, String> {
        self.validate()?;
        if self.uv_tile_size < 8 || self.chart_padding * 2 + 2 >= self.uv_tile_size {
            return Err("Chart tile needs space for padding and UV data".into());
        }
        Ok(ObjectChartConfig {
            tile_size: self.uv_tile_size,
            padding: self.chart_padding,
            max_atlas_bytes: self.uv_buffer_budget_bytes,
            max_overlap_pairs: self.chart_overlap_pair_limit,
            max_shape_stretch: self.chart_max_shape_stretch,
        })
    }
    /// Conservative preflight for the existing one-face-per-tile UV path.
    /// The estimate is separate from measured native, WASM and GPU memory.
    pub fn preflight_uv(
        &self,
        mesh: &ObjectMesh,
        source_bytes: u64,
        view_dimensions: &[[u32; 2]],
    ) -> Result<ObjectMemoryEstimate, ObjectBudgetDiagnostic> {
        let reject = |code: &str, requested: u64, suggestion: &str| ObjectBudgetDiagnostic {
            code: code.into(),
            quality: self.quality,
            requested_bytes: requested,
            budget_bytes: self.memory_budget_bytes,
            suggestion: suggestion.into(),
        };
        if let Err(error) = self.validate() {
            return Err(reject("invalid_profile", 0, &error));
        }
        if self.uv_tile_size > 128 {
            return Err(reject(
                "unsupported_tile_size",
                0,
                "Use a supported tile size up to 128; quality will not be reduced automatically.",
            ));
        }
        let count = mesh.faces.len() as u64;
        let columns = (count as f64).sqrt().ceil() as u64;
        let rows = count.div_ceil(columns.max(1));
        let atlas_bytes = columns
            .checked_mul(rows)
            .and_then(|n| n.checked_mul(self.uv_tile_size as u64))
            .and_then(|n| n.checked_mul(self.uv_tile_size as u64))
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| {
                reject(
                    "allocation_overflow",
                    u64::MAX,
                    "Reduce requested atlas dimensions.",
                )
            })?;
        let visibility_bytes = view_dimensions
            .iter()
            .try_fold(0u64, |sum, size| {
                let bytes = (size[0] as u64)
                    .checked_mul(size[1] as u64)?
                    .checked_mul(16)?;
                sum.checked_add(bytes)
            })
            .ok_or_else(|| {
                reject(
                    "allocation_overflow",
                    u64::MAX,
                    "Reduce view dimensions or count.",
                )
            })?;
        let size = |capacity: usize, item: usize| (capacity as u64).checked_mul(item as u64);
        let mesh_bytes = size(mesh.vertices.capacity(), std::mem::size_of::<[f32; 3]>())
            .and_then(|n| {
                n.checked_add(size(
                    mesh.faces.capacity(),
                    std::mem::size_of::<[u32; 3]>(),
                )?)
            })
            .and_then(|n| {
                n.checked_add(size(
                    mesh.normals.capacity(),
                    std::mem::size_of::<[f32; 3]>(),
                )?)
            })
            .and_then(|n| {
                n.checked_add(size(
                    mesh.evidence.capacity(),
                    std::mem::size_of::<crate::GeometryEvidence>(),
                )?)
            })
            .ok_or_else(|| reject("allocation_overflow", u64::MAX, "Reduce mesh size."))?;
        let uv_metadata_bytes = count
            .checked_mul(
                (std::mem::size_of::<[[f32; 2]; 3]>() + std::mem::size_of::<ObjectUvIsland>())
                    as u64,
            )
            .ok_or_else(|| reject("allocation_overflow", u64::MAX, "Reduce mesh face count."))?;
        let png_staging_bytes = atlas_bytes
            .checked_add(atlas_bytes / 100)
            .and_then(|n| n.checked_add(1024))
            .ok_or_else(|| reject("allocation_overflow", u64::MAX, "Reduce atlas size."))?;
        let safety_margin_bytes = 16 * 1024 * 1024;
        let total_bytes = [
            mesh_bytes,
            source_bytes,
            atlas_bytes,
            visibility_bytes,
            uv_metadata_bytes,
            png_staging_bytes,
            safety_margin_bytes,
        ]
        .into_iter()
        .try_fold(0u64, |sum, item| sum.checked_add(item))
        .ok_or_else(|| reject("allocation_overflow", u64::MAX, "Reduce input sizes."))?;
        if atlas_bytes
            .checked_add(visibility_bytes)
            .is_none_or(|raw| raw > self.uv_buffer_budget_bytes)
        {
            return Err(reject(
                "uv_buffer_budget_exceeded",
                atlas_bytes.saturating_add(visibility_bytes),
                "Select a larger explicit profile or reduce atlas resolution; no automatic downgrade occurs.",
            ));
        }
        if total_bytes > self.memory_budget_bytes {
            return Err(reject(
                "engine_budget_exceeded",
                total_bytes,
                "Select a larger explicit profile, reduce atlas resolution, or process a smaller mesh.",
            ));
        }
        Ok(ObjectMemoryEstimate {
            mesh_bytes,
            source_bytes,
            atlas_bytes,
            visibility_bytes,
            uv_metadata_bytes,
            png_staging_bytes,
            safety_margin_bytes,
            total_bytes,
        })
    }
    pub fn generate_uv(
        &self,
        mesh: &ObjectMesh,
        views: &[ObjectTextureView<'_>],
    ) -> Result<(ObjectUvResult, ObjectMemoryEstimate), ObjectProfileError> {
        let source_bytes = views
            .iter()
            .try_fold(0u64, |sum, view| sum.checked_add(view.rgba.len() as u64))
            .ok_or_else(|| ObjectProfileError::Processing("Source byte count overflow".into()))?;
        let dimensions: Vec<_> = views.iter().map(|view| [view.width, view.height]).collect();
        let estimate = self
            .preflight_uv(mesh, source_bytes, &dimensions)
            .map_err(ObjectProfileError::Budget)?;
        let config = self.uv_config().map_err(ObjectProfileError::Processing)?;
        let result =
            generate_object_uv(mesh, views, config).map_err(ObjectProfileError::Processing)?;
        Ok((result, estimate))
    }
    pub fn generate_uv_perspective(
        &self,
        mesh: &ObjectMesh,
        view: &ObjectPerspectiveTextureView<'_>,
    ) -> Result<(ObjectUvResult, ObjectMemoryEstimate), ObjectProfileError> {
        let estimate = self
            .preflight_uv(mesh, view.rgba.len() as u64, &[[view.width, view.height]])
            .map_err(ObjectProfileError::Budget)?;
        let config = self.uv_config().map_err(ObjectProfileError::Processing)?;
        let result = generate_object_uv_perspective(mesh, view, config)
            .map_err(ObjectProfileError::Processing)?;
        Ok((result, estimate))
    }
    pub fn generate_uv_cancellable(
        &self,
        mesh: &ObjectMesh,
        views: &[ObjectTextureView<'_>],
        cancel: &AtomicBool,
    ) -> Result<(ObjectUvResult, ObjectMemoryEstimate), ObjectProfileError> {
        let source_bytes = views
            .iter()
            .try_fold(0u64, |sum, view| sum.checked_add(view.rgba.len() as u64))
            .ok_or_else(|| ObjectProfileError::Processing("Source byte count overflow".into()))?;
        let dimensions: Vec<_> = views.iter().map(|view| [view.width, view.height]).collect();
        let estimate = self
            .preflight_uv(mesh, source_bytes, &dimensions)
            .map_err(ObjectProfileError::Budget)?;
        let config = self.uv_config().map_err(ObjectProfileError::Processing)?;
        let result = generate_object_uv_cancellable(mesh, views, config, cancel)
            .map_err(ObjectProfileError::Processing)?;
        Ok((result, estimate))
    }
    pub fn generate_uv_perspective_cancellable(
        &self,
        mesh: &ObjectMesh,
        view: &ObjectPerspectiveTextureView<'_>,
        cancel: &AtomicBool,
    ) -> Result<(ObjectUvResult, ObjectMemoryEstimate), ObjectProfileError> {
        let estimate = self
            .preflight_uv(mesh, view.rgba.len() as u64, &[[view.width, view.height]])
            .map_err(ObjectProfileError::Budget)?;
        let config = self.uv_config().map_err(ObjectProfileError::Processing)?;
        let result = generate_object_uv_perspective_cancellable(mesh, view, config, cancel)
            .map_err(ObjectProfileError::Processing)?;
        Ok((result, estimate))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stage_ids_reserve_exactly_thirteen_positions() {
        for id in 1..=13 {
            assert_eq!(ObjectStageId::new(id).unwrap().number(), id);
        }
        assert!(ObjectStageId::new(0).is_err());
        assert!(ObjectStageId::new(14).is_err());
        assert!(serde_json::from_str::<ObjectStageId>("0").is_err());
        assert!(serde_json::from_str::<ObjectStageId>("14").is_err());
        assert_eq!(
            serde_json::to_string(&ObjectStageId::new(8).unwrap()).unwrap(),
            "8"
        );
    }
    #[test]
    fn profiles_reject_unsupported_precision_and_memory() {
        let mut profile = ObjectCoreProfile::default();
        profile.precision.geometry = ObjectScalarStorage::Float64;
        assert!(profile.validate().is_err());
        profile.precision.geometry = ObjectScalarStorage::Float32;
        profile.uv_buffer_budget_bytes = profile.memory_budget_bytes + 1;
        assert!(profile.validate().is_err());
        profile.uv_buffer_budget_bytes = 16 * 1024 * 1024;
        profile.quality = ObjectQuality::Balanced;
        assert_eq!(profile.seam_mode(), ObjectSeamMode::Balanced);
        assert_eq!(
            profile.uv_config().unwrap().max_atlas_bytes,
            16 * 1024 * 1024
        );
        assert_eq!(
            profile.chart_config().unwrap().max_atlas_bytes,
            16 * 1024 * 1024
        );
    }
    #[test]
    fn explicit_quality_budgets_and_structured_preflight() {
        let original = ObjectCoreProfile::for_quality(ObjectQuality::Original);
        let balanced = ObjectCoreProfile::for_quality(ObjectQuality::Balanced);
        let high = ObjectCoreProfile::for_quality(ObjectQuality::HighQuality);
        assert_eq!(original.memory_budget_bytes, 128 * 1024 * 1024);
        assert_eq!(balanced.memory_budget_bytes, 192 * 1024 * 1024);
        assert_eq!(high.memory_budget_bytes, 256 * 1024 * 1024);
        assert_eq!(
            ObjectCoreProfile::default().memory_budget_bytes,
            256 * 1024 * 1024
        );
        assert_eq!(
            ObjectCoreProfile::default().quality,
            ObjectQuality::HighQuality
        );
        let mesh = ObjectMesh {
            vertices: vec![[0., 0., 0.]],
            faces: vec![[0, 0, 0]; 1024],
            normals: vec![],
            evidence: vec![],
        };
        let mut requested = original;
        requested.uv_tile_size = 128;
        let diagnostic = requested.preflight_uv(&mesh, 0, &[]).unwrap_err();
        assert_eq!(diagnostic.code, "engine_budget_exceeded");
        assert_eq!(diagnostic.quality, ObjectQuality::Original);
        assert_eq!(requested.quality, ObjectQuality::Original);
        let mut requested = balanced;
        requested.uv_tile_size = 128;
        let estimate = requested.preflight_uv(&mesh, 0, &[]).unwrap();
        assert_eq!(estimate.atlas_bytes, 64 * 1024 * 1024);
        assert!(estimate.total_bytes <= balanced.memory_budget_bytes);
        let mut invalid = high;
        invalid.memory_budget_bytes += 1;
        assert!(invalid.validate().is_err());
    }
    #[test]
    fn profiled_uv_entry_point_reports_estimate_and_preserves_quality() {
        let mut mesh = ObjectMesh {
            vertices: vec![[0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [0., 0., 1.]],
            faces: vec![[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
            normals: vec![],
            evidence: vec![crate::GeometryEvidence::Inferred; 4],
        };
        mesh.recompute_normals();
        let profile = ObjectCoreProfile::for_quality(ObjectQuality::Original);
        let (uv, estimate) = profile.generate_uv(&mesh, &[]).unwrap();
        assert_eq!(uv.report.face_count, 4);
        assert!(estimate.atlas_bytes > 0);
        assert_eq!(profile.quality, ObjectQuality::Original);
        let cancelled = AtomicBool::new(true);
        let error = profile
            .generate_uv_cancellable(&mesh, &[], &cancelled)
            .err()
            .unwrap();
        assert!(
            matches!(error,ObjectProfileError::Processing(message) if message.contains("cancelled"))
        );
    }
}
