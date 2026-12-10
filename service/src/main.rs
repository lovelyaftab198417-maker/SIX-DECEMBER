use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Multipart, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use object_engine_core::object_mask::{MaskOptions, MaskStatus, process_rgba};
use object_engine_core::object_quality::{QualityView, reconstruct_quality_to_path};
use object_engine_core::{
    ObjectBinding, ObjectJoint, ObjectRig, ScaleMethod, compute_sha256,
    validate_object_glb_structure,
};
use object_engine_core::{
    ObjectBounds, ObjectMaterial, ObjectObservation, ObjectProjection, ObjectRequest, ObjectView,
    reconstruct_object,
};
use opentelemetry::{
    Context, KeyValue, global,
    propagation::Extractor,
    trace::{FutureExt, SpanKind, TraceContextExt, Tracer},
};
use opentelemetry_otlp::SpanExporter;
use opentelemetry_sdk::{Resource, propagation::TraceContextPropagator, trace::SdkTracerProvider};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Semaphore;

type ApiError = (StatusCode, Json<Value>);

struct HeaderExtractor<'a>(&'a HeaderMap);

impl Extractor for HeaderExtractor<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|value| value.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        self.0.keys().map(|key| key.as_str()).collect()
    }
}

fn extract_parent_context(headers: &HeaderMap) -> Context {
    global::get_text_map_propagator(|propagator| propagator.extract(&HeaderExtractor(headers)))
}

async fn trace_http_request(request: Request, next: Next) -> Response {
    let parent = extract_parent_context(request.headers());
    let method = request.method().to_string();
    let path = request.uri().path().to_owned();
    let tracer = global::tracer("object-engine-service");
    let span = tracer
        .span_builder(format!("{method} {path}"))
        .with_kind(SpanKind::Server)
        .with_attributes(vec![
            KeyValue::new("http.request.method", method),
            KeyValue::new("url.path", path),
        ])
        .start_with_context(&tracer, &parent);
    let context = parent.with_span(span);
    let response = next.run(request).with_context(context.clone()).await;
    context.span().set_attribute(KeyValue::new(
        "http.response.status_code",
        response.status().as_u16() as i64,
    ));
    context.span().end();
    response
}

fn setup_tracing() -> Result<Option<SdkTracerProvider>, Box<dyn std::error::Error>> {
    global::set_text_map_propagator(TraceContextPropagator::new());
    let disabled = std::env::var("OTEL_SDK_DISABLED")
        .is_ok_and(|value| value.eq_ignore_ascii_case("true"))
        || std::env::var("OTEL_TRACES_EXPORTER")
            .is_ok_and(|value| value.eq_ignore_ascii_case("none"));
    if disabled {
        return Ok(None);
    }
    let exporter = SpanExporter::builder().with_http().build()?;
    let service_name =
        std::env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| "object-engine-service".into());
    let resource = Resource::builder()
        .with_attributes(vec![
            KeyValue::new("service.name", service_name),
            KeyValue::new("service.namespace", "object-lab"),
        ])
        .build();
    let provider = SdkTracerProvider::builder()
        .with_batch_exporter(exporter)
        .with_resource(resource)
        .build();
    global::set_tracer_provider(provider.clone());
    Ok(Some(provider))
}

struct QualityCancellation(Arc<AtomicBool>);
impl Drop for QualityCancellation {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

fn bad_request(message: impl Into<String>) -> ApiError {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"error": message.into()})),
    )
}

fn uses_quality_pipeline(mode: &str) -> bool {
    matches!(mode, "quality" | "enhanced")
}

#[derive(Deserialize)]
struct ManifestView {
    id: String,
    projection: ObjectProjection,
    #[serde(default)]
    reference_measurement: Option<object_engine_core::ObjectReferenceMeasurement>,
}

#[derive(Deserialize)]
struct ObjectManifest {
    #[serde(default)]
    mode: Option<String>,
    bounds: ObjectBounds,
    resolution: [usize; 3],
    views: Vec<ManifestView>,
    #[serde(default)]
    material: Option<ObjectMaterial>,
    #[serde(default)]
    observations: Vec<ObjectObservation>,
    #[serde(default)]
    rig: Option<QualityRig>,
}

#[derive(Deserialize)]
struct QualityRig {
    joints: Vec<QualityJoint>,
    binding: QualityBinding,
}
#[derive(Deserialize)]
struct QualityJoint {
    name: String,
    parent: Option<u16>,
    local_matrix: [f32; 16],
    inverse_bind_matrix: [f32; 16],
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum QualityBinding {
    Rigid {
        joints: Vec<u16>,
    },
    Weighted {
        joints: Vec<[u16; 4]>,
        weights: Vec<[f32; 4]>,
    },
}
impl From<QualityRig> for ObjectRig {
    fn from(value: QualityRig) -> Self {
        Self {
            joints: value
                .joints
                .into_iter()
                .map(|j| ObjectJoint {
                    name: j.name,
                    parent: j.parent,
                    local_matrix: j.local_matrix,
                    inverse_bind_matrix: j.inverse_bind_matrix,
                })
                .collect(),
            binding: match value.binding {
                QualityBinding::Rigid { joints } => ObjectBinding::Rigid(joints),
                QualityBinding::Weighted { joints, weights } => {
                    ObjectBinding::Weighted { joints, weights }
                }
            },
        }
    }
}

fn decode_quality_png(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>, String), String> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("Quality source PNG exceeds 8 MiB".into());
    }
    // Compute SHA-256 hash for provenance tracking
    let hash = compute_sha256(bytes);
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("Invalid source PNG: {e}"))?;
    let (width, height) = (reader.info().width as usize, reader.info().height as usize);
    if !(8..=2048).contains(&width) || !(8..=2048).contains(&height) {
        return Err("Source PNG must be 8..2048 pixels per side".into());
    }
    let size = reader
        .output_buffer_size()
        .ok_or("PNG output size overflow")?;
    if size > 40 * 1024 * 1024 {
        return Err("PNG decoded size exceeds 40 MiB input limit".into());
    }
    let mut decoded = vec![0u8; size];
    let info = reader
        .next_frame(&mut decoded)
        .map_err(|e| format!("Source PNG decode failed: {e}"))?;
    let channels = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        _ => return Err("Unsupported source PNG color format".into()),
    };
    if info.buffer_size() != width * height * channels {
        return Err("Source PNG frame is incomplete".into());
    }
    if channels == 4 {
        decoded.truncate(info.buffer_size());
        return Ok((width, height, decoded, hash));
    }
    let mut rgba = Vec::with_capacity(width * height * 4);
    for pixel in decoded[..info.buffer_size()].chunks_exact(channels) {
        match channels {
            4 => rgba.extend_from_slice(pixel),
            3 => rgba.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 255]),
            2 => rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]),
            _ => rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], 255]),
        }
    }
    Ok((width, height, rgba, hash))
}

fn decode_quality_mask(bytes: &[u8], width: usize, height: usize) -> Result<Vec<u8>, String> {
    let (w, h, rgba, _hash) = decode_quality_png(bytes)?;
    if w != width || h != height {
        return Err("Mask dimensions must match source PNG exactly".into());
    }
    let alpha_varies = rgba.as_chunks::<4>().0.iter().any(|p| p[3] != 255);
    let mask: Vec<u8> = rgba
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| if alpha_varies { p[3] } else { p[0] })
        .collect();
    if !mask.iter().any(|v| *v >= 128) {
        return Err("Supplied object mask is empty".into());
    }
    Ok(mask)
}

fn decode_object_png(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>, String), String> {
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("Object view PNG exceeds 4 MB".into());
    }
    // Compute SHA-256 hash for provenance tracking
    let hash = compute_sha256(bytes);
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|error| format!("Invalid object PNG: {error}"))?;
    let width = reader.info().width as usize;
    let height = reader.info().height as usize;
    if !(8..=2048).contains(&width) || !(8..=2048).contains(&height) {
        return Err("Object view PNG must be 8 to 2048 pixels per side".into());
    }
    let size = reader
        .output_buffer_size()
        .ok_or("Object PNG output size overflow")?;
    if size > 40 * 1024 * 1024 {
        return Err("Object PNG decoded size exceeds the memory budget".into());
    }
    let mut pixels = vec![0; size];
    let info = reader
        .next_frame(&mut pixels)
        .map_err(|error| format!("Object PNG decode failed: {error}"))?;
    let channel_count = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::GrayscaleAlpha => 2,
        _ => return Err("Object view PNG needs transparency (alpha channel)".into()),
    };
    let decoded = &pixels[..info.buffer_size()];
    if decoded.len() != width * height * channel_count {
        return Err("Object PNG frame is incomplete".into());
    }
    let rgba: Vec<u8> = if channel_count == 4 {
        decoded.to_vec()
    } else {
        decoded
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|pixel| [pixel[0], pixel[0], pixel[0], pixel[1]])
            .collect()
    };
    let mask = process_rgba(&rgba, width, height, MaskOptions::default())?;
    if mask.status == MaskStatus::SegmentationRequired {
        return Err("Fully opaque image requires an explicit object mask or independent background segmentation; no object was inferred from the entire frame".into());
    }
    if mask.status == MaskStatus::Empty {
        return Err("Object mask is empty".into());
    }
    let alpha = mask.soft;
    Ok((width, height, alpha, hash))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgba_png(alpha: u8) -> Vec<u8> {
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, 8, 8);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        let mut pixels = vec![0u8; 8 * 8 * 4];
        for pixel in pixels.chunks_exact_mut(4) {
            pixel.copy_from_slice(&[80, 120, 200, alpha]);
        }
        writer.write_image_data(&pixels).unwrap();
        writer.finish().unwrap();
        out
    }

    #[test]
    fn opaque_image_requires_segmentation() {
        assert!(
            decode_object_png(&rgba_png(255))
                .unwrap_err()
                .contains("segmentation")
        );
    }

    #[test]
    fn empty_mask_is_rejected() {
        assert!(
            decode_object_png(&rgba_png(0))
                .unwrap_err()
                .contains("empty")
        );
    }

    #[test]
    fn hash_is_computed_for_png() {
        let (width, height, alpha, hash) = decode_object_png(&rgba_png(128)).unwrap();
        assert_eq!((width, height), (8, 8));
        assert_eq!(alpha.len(), 8 * 8);
        assert!(!hash.is_empty());
        assert_eq!(hash.len(), 64); // SHA-256 produces 64 hex characters
    }

    #[test]
    fn quality_rgba_decode_preserves_partial_alpha() {
        let (width, height, rgba, hash) = decode_quality_png(&rgba_png(128)).unwrap();
        assert_eq!((width, height), (8, 8));
        assert_eq!(rgba.len(), 8 * 8 * 4);
        assert!(
            rgba.chunks_exact(4)
                .all(|pixel| pixel == [80, 120, 200, 128])
        );
        assert!(!hash.is_empty());
        assert_eq!(hash.len(), 64);
    }

    #[test]
    fn enhanced_mode_uses_quality_pipeline() {
        assert!(uses_quality_pipeline("quality"));
        assert!(uses_quality_pipeline("enhanced"));
        assert!(!uses_quality_pipeline("fast"));
    }

    #[test]
    fn manifest_accepts_optional_known_length_reference() {
        let manifest: ObjectManifest = serde_json::from_value(json!({
            "mode": "quality",
            "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
            "resolution": [16, 16, 16],
            "views": [{
                "id": "front",
                "projection": {
                    "horizontal": [1, 0, 0], "vertical": [0, 1, 0], "outward": [0, 0, 1],
                    "horizontal_range": [-1, 1], "vertical_range": [-1, 1]
                },
                "reference_measurement": {
                    "start_px": [8, 16], "end_px": [24, 16],
                    "length_metres": 0.5, "uncertainty_metres": 0.01
                }
            }]
        }))
        .unwrap();
        let reference = manifest.views[0].reference_measurement.as_ref().unwrap();
        assert_eq!(reference.length_metres, 0.5);
    }

    #[test]
    fn traceparent_is_extracted_as_parent_context() {
        global::set_text_map_propagator(TraceContextPropagator::new());
        let mut headers = HeaderMap::new();
        headers.insert(
            "traceparent",
            "00-0102030405060708090a0b0c0d0e0f10-0102030405060708-01"
                .parse()
                .unwrap(),
        );
        let context = extract_parent_context(&headers);
        let span = context.span();
        let span_context = span.span_context();
        assert!(span_context.is_valid());
        assert_eq!(
            span_context.trace_id().to_string(),
            "0102030405060708090a0b0c0d0e0f10"
        );
        assert_eq!(span_context.span_id().to_string(), "0102030405060708");
    }
}

async fn reconstruct(
    State(gate): State<Arc<Semaphore>>,
    mut multipart: Multipart,
) -> Result<Response, ApiError> {
    let _permit = gate.try_acquire_owned().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"Object engine is busy"})),
        )
    })?;
    let mut manifest: Option<ObjectManifest> = None;
    let mut files: HashMap<String, Bytes> = HashMap::new();
    let mut masks: HashMap<String, Bytes> = HashMap::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| bad_request("Invalid multipart object request"))?
    {
        let name = field
            .name()
            .ok_or_else(|| bad_request("Object request field needs a name"))?
            .to_owned();
        let bytes = field
            .bytes()
            .await
            .map_err(|_| bad_request("Could not read object request field"))?;
        if name == "manifest" {
            if manifest.is_some() || bytes.len() > 64 * 1024 {
                return Err(bad_request("Object manifest is duplicated or too large"));
            }
            manifest = Some(
                serde_json::from_slice(&bytes)
                    .map_err(|_| bad_request("Invalid object manifest JSON"))?,
            );
        } else if let Some(id) = name.strip_prefix("view:") {
            if files.insert(id.to_owned(), bytes).is_some() {
                return Err(bad_request("Duplicate object view PNG"));
            }
        } else if let Some(id) = name.strip_prefix("mask:") {
            if masks.insert(id.to_owned(), bytes).is_some() {
                return Err(bad_request("Duplicate object mask PNG"));
            }
        } else {
            return Err(bad_request("Unknown object request field"));
        }
    }
    let manifest = manifest.ok_or_else(|| bad_request("Object manifest is required"))?;
    if manifest.views.is_empty() || manifest.views.len() > 8 || files.len() != manifest.views.len()
    {
        return Err(bad_request(
            "Provide one to eight matching object PNG views",
        ));
    }
    let mode = manifest.mode.as_deref().unwrap_or("fast").to_string();
    if mode != "fast" && mode != "quality" && mode != "enhanced" {
        return Err(bad_request("Unknown reconstruction mode"));
    }
    if mode == "fast" && !masks.is_empty() {
        return Err(bad_request("Object masks require Quality Mode"));
    }
    if uses_quality_pipeline(&mode) {
        let mut source = Vec::with_capacity(manifest.views.len());
        let mut views = Vec::with_capacity(manifest.views.len());
        for item in manifest.views {
            let bytes = files
                .remove(&item.id)
                .ok_or_else(|| bad_request(format!("Missing object view {}", item.id)))?;
            let (width, height, mut rgba, hash) =
                decode_quality_png(&bytes).map_err(bad_request)?;
            let supplied_mask = masks
                .remove(&item.id)
                .map(|mask| decode_quality_mask(&mask, width, height))
                .transpose()
                .map_err(bad_request)?;
            if let Some(mask) = &supplied_mask {
                for (pixel, coverage) in rgba.as_chunks_mut::<4>().0.iter_mut().zip(mask) {
                    pixel[3] = pixel[3].min(*coverage);
                }
            }
            let alpha = supplied_mask
                .clone()
                .unwrap_or_else(|| rgba.as_chunks::<4>().0.iter().map(|p| p[3]).collect());
            views.push(ObjectView {
                id: item.id,
                width,
                height,
                alpha,
                png: None,
                projection: item.projection,
                source_hash: Some(hash),
                scale_method: if item.reference_measurement.is_some() {
                    ScaleMethod::KnownReferenceLength
                } else {
                    ScaleMethod::Unknown
                },
                scale_uncertainty: None,
                reference_measurement: item.reference_measurement,
            });
            source.push(QualityView {
                rgba,
                supplied_mask,
            });
        }
        if !masks.is_empty() {
            return Err(bad_request("Mask ID does not match a source view"));
        }
        let request = ObjectRequest {
            bounds: manifest.bounds,
            resolution: manifest.resolution,
            views,
            material: manifest.material.unwrap_or_default(),
            observations: manifest.observations,
        };
        request.validate_quality().map_err(bad_request)?;
        let rig = manifest.rig.map(ObjectRig::from);
        let cancellation = QualityCancellation(Arc::new(AtomicBool::new(false)));
        let worker_cancel = cancellation.0.clone();
        let result = tokio::task::spawn_blocking(move || {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "object-quality-{}-{unique}.glb",
                std::process::id()
            ));
            let outcome = reconstruct_quality_to_path(
                &request,
                source,
                rig.as_ref(),
                &path,
                &worker_cancel,
                &mode,
            );
            let response = outcome.and_then(|summary| {
                let glb = std::fs::read(&path).map_err(|e| format!("GLB response: {e}"))?;
                validate_object_glb_structure(&glb).map_err(|e| format!("GLB validation: {e}"))?;
                Ok((summary, glb))
            });
            let _ = std::fs::remove_file(&path);
            response
        })
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"stage":"quality","error":"Quality task failed"})),
            )
        })?
        .map_err(|message| {
            let (stage, detail) = message.split_once(':').unwrap_or(("quality", &message));
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"stage":stage,"error":detail.trim()})),
            )
        })?;
        let (summary, glb) = result;
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, "model/gltf-binary".parse().unwrap());
        headers.insert(
            header::CONTENT_DISPOSITION,
            "attachment; filename=object-quality.glb".parse().unwrap(),
        );
        headers.insert("x-object-pipeline", "quality".parse().unwrap());
        headers.insert(
            "x-object-vertices",
            summary.vertices.to_string().parse().unwrap(),
        );
        headers.insert("x-object-faces", summary.faces.to_string().parse().unwrap());
        headers.insert(
            "x-object-observed-faces",
            summary.observed_faces.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-inferred-faces",
            summary.inferred_faces.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-projected-faces",
            summary.projected_faces.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-unobserved-faces",
            summary.unobserved_faces.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-visible-texels",
            summary.visible_texels.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-occluded-texels",
            summary.occluded_texels.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-geometry-fingerprint",
            summary.geometry_fingerprint.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-indexing-method",
            summary.indexing_method.parse().unwrap(),
        );
        let stage_metrics: Vec<_> = summary.metrics.iter().map(|m| json!({"stage":m.stage,"ms":m.elapsed_ms,
            "live_owned_bytes_estimate":m.live_owned_bytes,"working_set_bytes":m.working_set_bytes,
            "process_peak_working_set_bytes":m.process_peak_working_set_bytes,"private_commit_bytes":m.private_commit_bytes})).collect();
        headers.insert(
            "x-object-stage-metrics",
            serde_json::to_string(&stage_metrics)
                .unwrap()
                .parse()
                .unwrap(),
        );
        Ok((headers, glb).into_response())
    } else {
        let views = manifest
            .views
            .into_iter()
            .map(|item| {
                let bytes = files
                    .remove(&item.id)
                    .ok_or_else(|| format!("Missing object view {}", item.id))?;
                let (width, height, alpha, hash) = decode_object_png(&bytes)?;
                Ok(ObjectView {
                    id: item.id,
                    width,
                    height,
                    alpha,
                    png: Some(bytes.to_vec()),
                    projection: item.projection,
                    source_hash: Some(hash),
                    scale_method: if item.reference_measurement.is_some() {
                        ScaleMethod::KnownReferenceLength
                    } else {
                        ScaleMethod::Unknown
                    },
                    scale_uncertainty: None,
                    reference_measurement: item.reference_measurement,
                })
            })
            .collect::<Result<Vec<_>, String>>()
            .map_err(bad_request)?;
        let request = ObjectRequest {
            bounds: manifest.bounds,
            resolution: manifest.resolution,
            views,
            material: manifest.material.unwrap_or_default(),
            observations: manifest.observations,
        };
        request.validate().map_err(bad_request)?;
        let result = tokio::task::spawn_blocking(move || reconstruct_object(&request, None))
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"Object reconstruction task failed"})),
                )
            })?
            .map_err(bad_request)?;
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, "model/gltf-binary".parse().unwrap());
        headers.insert(
            header::CONTENT_DISPOSITION,
            "attachment; filename=object-reconstruction.glb"
                .parse()
                .unwrap(),
        );
        headers.insert(
            "x-object-vertices",
            result.vertices.to_string().parse().unwrap(),
        );
        headers.insert("x-object-faces", result.faces.to_string().parse().unwrap());
        headers.insert(
            "x-object-observed-faces",
            result.observed_faces.to_string().parse().unwrap(),
        );
        headers.insert(
            "x-object-inferred-faces",
            result.inferred_faces.to_string().parse().unwrap(),
        );
        Ok((headers, result.glb).into_response())
    }
}

#[tokio::main]
async fn main() {
    let tracing_provider = setup_tracing().expect("OpenTelemetry initialization failed");
    let gate = Arc::new(Semaphore::new(1));
    let app = Router::new()
        .route(
            "/api/health",
            get(|| async {
                Json(json!({"status":"ok","engine":"object-reconstruction","local":true}))
            }),
        )
        .route("/api/objects/reconstruct", post(reconstruct))
        .layer(DefaultBodyLimit::max(20 * 1024 * 1024))
        .layer(middleware::from_fn(trace_http_request))
        .with_state(gate);
    let bind = std::env::var("OBJECT_ENGINE_BIND").unwrap_or_else(|_| "127.0.0.1:8789".into());
    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .expect("Object engine bind failed");
    println!("Object engine listening at http://{bind}");
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await;
    if let Some(provider) = tracing_provider {
        provider.shutdown().expect("OpenTelemetry shutdown failed");
    }
    result.expect("Object engine stopped");
}
