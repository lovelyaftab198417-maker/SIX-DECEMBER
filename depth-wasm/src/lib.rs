use object_engine_core::object_boundary::BoundaryResult;
use object_engine_core::object_depth::{
    DecodedHeightPng, DepthConfig, DepthInput, DepthNormalization, DepthObserver, HeightSamples,
    ObjectDepth, adjust_segment, correct_depth, decode_height_png, height_map_depth_with_validity,
    mathematical_depth, png8, png16, preview_color_rgba, preview_u8, scaled_f32, validity_png,
};
use wasm_bindgen::prelude::*;

struct CallbackObserver {
    callback: js_sys::Function,
}
impl DepthObserver for CallbackObserver {
    fn progress(&mut self, percent: u8) -> bool {
        self.callback
            .call1(&JsValue::NULL, &JsValue::from(percent))
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(true)
    }
}
fn normalization(kind: u8, fixed: f32) -> Result<DepthNormalization, JsValue> {
    match kind {
        0 => Ok(DepthNormalization::GlobalMaximum),
        1 => Ok(DepthNormalization::FixedMaximum(fixed)),
        2 => Ok(DepthNormalization::PerComponentMaximum),
        _ => Err(JsValue::from_str("Unknown depth normalization")),
    }
}
fn config(
    width: u32,
    height: u32,
    scale: f32,
    gamma: f32,
    kind: u8,
    fixed: f32,
    smooth: bool,
    max_bytes: u32,
) -> Result<DepthConfig, JsValue> {
    Ok(DepthConfig {
        width,
        height,
        depth_scale: scale,
        gamma,
        normalization: normalization(kind, fixed)?,
        edge_aware_smoothing: smooth,
        max_bytes: max_bytes as usize,
    })
}
fn boundary(json: Option<String>) -> Result<Option<BoundaryResult>, JsValue> {
    json.map(|value| serde_json::from_str(&value).map_err(|e| JsValue::from_str(&e.to_string())))
        .transpose()
}

#[wasm_bindgen]
pub struct BrowserDepth {
    result: ObjectDepth,
    segments: Vec<u32>,
    source_width: u32,
    source_height: u32,
}
#[wasm_bindgen]
impl BrowserDepth {
    #[wasm_bindgen(constructor)]
    pub fn new(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        gamma: f32,
        normalization_kind: u8,
        fixed_maximum: f32,
        smooth: bool,
        max_bytes: u32,
        boundary_json: Option<String>,
        progress: Option<js_sys::Function>,
    ) -> Result<BrowserDepth, JsValue> {
        let boundaries = boundary(boundary_json)?;
        let cfg = config(
            width,
            height,
            scale,
            gamma,
            normalization_kind,
            fixed_maximum,
            smooth,
            max_bytes,
        )?;
        let mut observer = progress.map(|callback| CallbackObserver { callback });
        let result = mathematical_depth(
            DepthInput {
                rgba,
                binary,
                soft,
                segment_map: segments,
                width: source_width,
                height: source_height,
                boundaries: boundaries.as_ref(),
            },
            &cfg,
            observer.as_mut().map(|o| o as &mut dyn DepthObserver),
        )
        .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self {
            result,
            segments: segments.to_vec(),
            source_width,
            source_height,
        })
    }
    #[wasm_bindgen(js_name=fromHeightU8)]
    pub fn from_height_u8(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        samples: &[u8],
        sample_validity: Option<Vec<u8>>,
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        smooth: bool,
        max_bytes: u32,
    ) -> Result<BrowserDepth, JsValue> {
        Self::from_samples(
            rgba,
            binary,
            soft,
            segments,
            HeightSamples::U8(samples),
            sample_validity.as_deref(),
            source_width,
            source_height,
            width,
            height,
            scale,
            smooth,
            max_bytes,
        )
    }
    #[wasm_bindgen(js_name=fromHeightU16)]
    pub fn from_height_u16(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        samples: &[u16],
        sample_validity: Option<Vec<u8>>,
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        smooth: bool,
        max_bytes: u32,
    ) -> Result<BrowserDepth, JsValue> {
        Self::from_samples(
            rgba,
            binary,
            soft,
            segments,
            HeightSamples::U16(samples),
            sample_validity.as_deref(),
            source_width,
            source_height,
            width,
            height,
            scale,
            smooth,
            max_bytes,
        )
    }
    #[wasm_bindgen(js_name=fromHeightF32)]
    pub fn from_height_f32(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        samples: &[f32],
        sample_validity: Option<Vec<u8>>,
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        smooth: bool,
        max_bytes: u32,
    ) -> Result<BrowserDepth, JsValue> {
        Self::from_samples(
            rgba,
            binary,
            soft,
            segments,
            HeightSamples::F32(samples),
            sample_validity.as_deref(),
            source_width,
            source_height,
            width,
            height,
            scale,
            smooth,
            max_bytes,
        )
    }
    #[wasm_bindgen(js_name=fromHeightPng)]
    pub fn from_height_png(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        png_bytes: &[u8],
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        smooth: bool,
        max_bytes: u32,
    ) -> Result<BrowserDepth, JsValue> {
        match decode_height_png(png_bytes).map_err(|e| JsValue::from_str(&e))? {
            DecodedHeightPng::U8 {
                width: pw,
                height: ph,
                samples,
            } => {
                if pw != source_width || ph != source_height {
                    return Err(JsValue::from_str("Height PNG dimensions differ from image"));
                }
                Self::from_samples(
                    rgba,
                    binary,
                    soft,
                    segments,
                    HeightSamples::U8(&samples),
                    None,
                    source_width,
                    source_height,
                    width,
                    height,
                    scale,
                    smooth,
                    max_bytes,
                )
            }
            DecodedHeightPng::U16 {
                width: pw,
                height: ph,
                samples,
            } => {
                if pw != source_width || ph != source_height {
                    return Err(JsValue::from_str("Height PNG dimensions differ from image"));
                }
                Self::from_samples(
                    rgba,
                    binary,
                    soft,
                    segments,
                    HeightSamples::U16(&samples),
                    None,
                    source_width,
                    source_height,
                    width,
                    height,
                    scale,
                    smooth,
                    max_bytes,
                )
            }
        }
    }
    fn from_samples(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segments: &[u32],
        samples: HeightSamples,
        valid: Option<&[u8]>,
        source_width: u32,
        source_height: u32,
        width: u32,
        height: u32,
        scale: f32,
        smooth: bool,
        max_bytes: u32,
    ) -> Result<BrowserDepth, JsValue> {
        let cfg = config(width, height, scale, 1.0, 0, 1.0, smooth, max_bytes)?;
        let result = height_map_depth_with_validity(
            DepthInput {
                rgba,
                binary,
                soft,
                segment_map: segments,
                width: source_width,
                height: source_height,
                boundaries: None,
            },
            samples,
            valid,
            &cfg,
            None,
        )
        .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self {
            result,
            segments: segments.to_vec(),
            source_width,
            source_height,
        })
    }
    pub fn width(&self) -> u32 {
        self.result.width
    }
    pub fn height(&self) -> u32 {
        self.result.height
    }
    pub fn metadata_json(&self) -> String {
        serde_json::to_string(&self.result.metadata).unwrap_or_default()
    }
    pub fn validity_u8(&self) -> Vec<u8> {
        self.result.validity.clone()
    }
    pub fn normalized_f32(&self) -> Vec<f32> {
        self.result.normalized.clone()
    }
    pub fn scaled_f32(&self) -> Vec<f32> {
        scaled_f32(&self.result)
    }
    pub fn scaled_f32_le_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.result.normalized.len() * 4);
        for v in scaled_f32(&self.result) {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        bytes
    }
    pub fn preview_u8(&self) -> Vec<u8> {
        preview_u8(&self.result)
    }
    pub fn preview_color_rgba(&self) -> Vec<u8> {
        preview_color_rgba(&self.result)
    }
    pub fn png8(&self) -> Result<Vec<u8>, JsValue> {
        png8(&self.result).map_err(|e| JsValue::from_str(&e))
    }
    pub fn png16(&self) -> Result<Vec<u8>, JsValue> {
        png16(&self.result).map_err(|e| JsValue::from_str(&e))
    }
    pub fn validity_png(&self) -> Result<Vec<u8>, JsValue> {
        validity_png(&self.result).map_err(|e| JsValue::from_str(&e))
    }
    pub fn correct(&mut self, x: u32, y: u32, value: f32) -> Result<(), JsValue> {
        correct_depth(&mut self.result, x, y, value).map_err(|e| JsValue::from_str(&e))
    }
    pub fn adjust_segment(
        &mut self,
        id: u32,
        offset: f32,
        blend_radius: u32,
    ) -> Result<(), JsValue> {
        adjust_segment(
            &mut self.result,
            &self.segments,
            self.source_width,
            self.source_height,
            id,
            offset,
            blend_radius,
        )
        .map_err(|e| JsValue::from_str(&e))
    }
}
