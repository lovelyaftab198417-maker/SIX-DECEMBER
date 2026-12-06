use object_engine_core::object_segmentation::{
    SegmentationConfig, SegmentationMode, SegmentationObserver, SegmentationResult, merge_segments,
    paint_segment, preview_rgba, segment_map_png, segment_object, split_segment, validate_result,
};
use std::collections::BTreeSet;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct BrowserSegmentation {
    rgba: Vec<u8>,
    binary: Vec<u8>,
    result: SegmentationResult,
    locked: BTreeSet<u32>,
}
struct CallbackObserver {
    callback: js_sys::Function,
}
impl SegmentationObserver for CallbackObserver {
    fn progress(&mut self, percent: u8) -> bool {
        self.callback
            .call1(&JsValue::NULL, &JsValue::from(percent))
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(true)
    }
}
#[wasm_bindgen]
impl BrowserSegmentation {
    #[wasm_bindgen(constructor)]
    pub fn new(
        rgba: &[u8],
        binary: &[u8],
        soft: &[u8],
        width: u32,
        height: u32,
        advanced: bool,
        connectivity: u8,
        color_clusters: u8,
        superpixel_size: u16,
        edge_aware: bool,
        minimum_region_area: u32,
        seed: u64,
        max_bytes: u32,
        progress: Option<js_sys::Function>,
    ) -> Result<BrowserSegmentation, JsValue> {
        let config = SegmentationConfig {
            mode: if advanced {
                SegmentationMode::Advanced
            } else {
                SegmentationMode::Basic
            },
            connectivity,
            color_clusters,
            superpixel_size,
            edge_aware,
            minimum_region_area,
            seed,
            max_bytes: max_bytes as usize,
        };
        let mut observer = progress.map(|callback| CallbackObserver { callback });
        let result = segment_object(
            rgba,
            binary,
            soft,
            width,
            height,
            &config,
            observer
                .as_mut()
                .map(|o| o as &mut dyn SegmentationObserver),
        )
        .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self {
            rgba: rgba.to_vec(),
            binary: binary.to_vec(),
            result,
            locked: BTreeSet::new(),
        })
    }
    pub fn width(&self) -> u32 {
        self.result.width
    }
    pub fn height(&self) -> u32 {
        self.result.height
    }
    pub fn segment_count(&self) -> u32 {
        self.result.segments.len() as u32
    }
    pub fn metadata_json(&self) -> String {
        serde_json::to_string(&self.result.segments).unwrap_or_default()
    }
    pub fn segment_map_u32(&self) -> Vec<u32> {
        self.result.segment_map.clone()
    }
    pub fn segment_map_u16(&self) -> Result<Vec<u16>, JsValue> {
        if self
            .result
            .segments
            .iter()
            .any(|s| s.segment_id > u16::MAX as u32)
        {
            return Err(JsValue::from_str("Segment IDs exceed u16"));
        }
        Ok(self
            .result
            .segment_map
            .iter()
            .map(|id| *id as u16)
            .collect())
    }
    pub fn segment_map_u8(&self) -> Result<Vec<u8>, JsValue> {
        if self
            .result
            .segments
            .iter()
            .any(|s| s.segment_id > u8::MAX as u32)
        {
            return Err(JsValue::from_str("Segment IDs exceed u8"));
        }
        Ok(self.result.segment_map.iter().map(|id| *id as u8).collect())
    }
    pub fn preview_rgba(&self) -> Vec<u8> {
        preview_rgba(&self.result)
    }
    pub fn segment_map_png(&self) -> Result<Vec<u8>, JsValue> {
        segment_map_png(&self.result).map_err(|e| JsValue::from_str(&e))
    }
    pub fn lock(&mut self, id: u32) -> Result<(), JsValue> {
        if !self.result.segments.iter().any(|s| s.segment_id == id) {
            return Err(JsValue::from_str("Unknown segment"));
        }
        self.locked.insert(id);
        Ok(())
    }
    pub fn unlock(&mut self, id: u32) {
        self.locked.remove(&id);
    }
    pub fn merge(&mut self, from: u32, into: u32) -> Result<(), JsValue> {
        merge_segments(
            &mut self.result,
            &self.rgba,
            &self.binary,
            from,
            into,
            &self.locked,
        )
        .map_err(|e| JsValue::from_str(&e))
    }
    pub fn split(&mut self, id: u32, selection: &[u8]) -> Result<u32, JsValue> {
        split_segment(
            &mut self.result,
            &self.rgba,
            &self.binary,
            id,
            selection,
            &self.locked,
        )
        .map_err(|e| JsValue::from_str(&e))
    }
    pub fn paint(&mut self, indices: &[u32], id: u32) -> Result<(), JsValue> {
        let positions: Vec<usize> = indices.iter().map(|i| *i as usize).collect();
        paint_segment(
            &mut self.result,
            &self.rgba,
            &self.binary,
            &positions,
            id,
            &self.locked,
        )
        .map_err(|e| JsValue::from_str(&e))
    }
    pub fn validate(&self) -> Result<(), JsValue> {
        validate_result(&self.result, &self.binary).map_err(|e| JsValue::from_str(&e))
    }
}
