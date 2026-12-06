use object_engine_core::object_boundary::{
    BoundaryConfig, BoundaryObserver, BoundaryResult, bezier_svg, extract_boundaries,
    normalized_json, preview_rgba, svg,
};
use wasm_bindgen::prelude::*;

struct CallbackObserver {
    callback: js_sys::Function,
}
impl BoundaryObserver for CallbackObserver {
    fn progress(&mut self, percent: u8) -> bool {
        self.callback
            .call1(&JsValue::NULL, &JsValue::from(percent))
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(true)
    }
}

#[wasm_bindgen]
pub struct BrowserBoundary {
    result: BoundaryResult,
}
#[wasm_bindgen]
impl BrowserBoundary {
    #[wasm_bindgen(constructor)]
    pub fn new(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        segment_map: &[u32],
        width: u32,
        height: u32,
        tolerance: f32,
        minimum_iou: f64,
        max_bytes: u32,
        progress: Option<js_sys::Function>,
    ) -> Result<BrowserBoundary, JsValue> {
        let config = BoundaryConfig {
            tolerance,
            minimum_iou,
            max_bytes: max_bytes as usize,
        };
        let mut observer = progress.map(|callback| CallbackObserver { callback });
        let result = extract_boundaries(
            rgba,
            binary,
            soft,
            segment_map,
            width,
            height,
            &config,
            observer.as_mut().map(|o| o as &mut dyn BoundaryObserver),
        )
        .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self { result })
    }
    pub fn json(&self) -> String {
        serde_json::to_string(&self.result).unwrap_or_default()
    }
    pub fn normalized_json(&self) -> Result<String, JsValue> {
        normalized_json(&self.result).map_err(|e| JsValue::from_str(&e))
    }
    pub fn svg(&self, include_segments: bool) -> String {
        svg(&self.result, include_segments)
    }
    pub fn bezier_svg(
        &self,
        binary: &[u8],
        segment_map: &[u32],
        minimum_iou: f64,
    ) -> Option<String> {
        bezier_svg(&self.result, binary, segment_map, minimum_iou)
    }
    pub fn preview_rgba(&self, mode: u8) -> Vec<u8> {
        preview_rgba(&self.result, mode)
    }
    pub fn object_iou(&self) -> f64 {
        self.result.object_iou
    }
    pub fn elapsed_ms(&self) -> f64 {
        self.result.elapsed_ms
    }
}
