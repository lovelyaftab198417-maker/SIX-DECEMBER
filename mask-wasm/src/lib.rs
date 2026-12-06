use object_engine_core::object_mask::{
    MaskOptions, MaskStatus, ObjectMask, correct_mask, grayscale_png, process_rgba,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct BrowserObjectMask {
    inner: ObjectMask,
}

#[wasm_bindgen]
impl BrowserObjectMask {
    #[wasm_bindgen(constructor)]
    pub fn new(
        rgba: &[u8],
        width: u32,
        height: u32,
        threshold: Option<u8>,
        noise_area: Option<u32>,
        erode: bool,
        dilate: bool,
        open: bool,
        close: bool,
    ) -> Result<BrowserObjectMask, JsValue> {
        let options = MaskOptions {
            alpha_threshold: threshold,
            noise_area: noise_area.map(|n| n as usize),
            erode,
            dilate,
            open,
            close,
        };
        process_rgba(rgba, width as usize, height as usize, options)
            .map(|inner| Self { inner })
            .map_err(|e| JsValue::from_str(&e))
    }
    pub fn width(&self) -> u32 {
        self.inner.width as u32
    }
    pub fn height(&self) -> u32 {
        self.inner.height as u32
    }
    pub fn status(&self) -> String {
        match self.inner.status {
            MaskStatus::Ready => "ready",
            MaskStatus::Empty => "empty",
            MaskStatus::SegmentationRequired => "segmentation_required",
        }
        .into()
    }
    pub fn foreground(&self) -> u32 {
        self.inner.foreground as u32
    }
    pub fn background(&self) -> u32 {
        self.inner.background as u32
    }
    pub fn regions(&self) -> u32 {
        self.inner.regions as u32
    }
    pub fn coverage(&self) -> f64 {
        100.0 * self.inner.foreground as f64 / (self.inner.width * self.inner.height) as f64
    }
    pub fn bounds_json(&self) -> String {
        match self.inner.bounds {
            Some(b) => format!(
                "{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}",
                b.x, b.y, b.width, b.height
            ),
            None => "null".into(),
        }
    }
    pub fn soft(&self) -> Vec<u8> {
        self.inner.soft.clone()
    }
    pub fn binary(&self) -> Vec<u8> {
        self.inner.binary.clone()
    }
    pub fn soft_png(&self) -> Result<Vec<u8>, JsValue> {
        grayscale_png(&self.inner.soft, self.inner.width, self.inner.height)
            .map_err(|e| JsValue::from_str(&e))
    }
    pub fn binary_png(&self) -> Result<Vec<u8>, JsValue> {
        grayscale_png(&self.inner.binary, self.inner.width, self.inner.height)
            .map_err(|e| JsValue::from_str(&e))
    }
    pub fn correct(
        &mut self,
        x: u32,
        y: u32,
        radius: u32,
        foreground: bool,
    ) -> Result<(), JsValue> {
        correct_mask(
            &mut self.inner,
            x as usize,
            y as usize,
            radius as usize,
            foreground,
        )
        .map_err(|e| JsValue::from_str(&e))
    }
}
