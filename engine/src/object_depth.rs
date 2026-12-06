//! Object-agnostic, local depth fields. Silhouette output is a proxy, never measured depth.
use crate::object_boundary::BoundaryResult;
use crate::object_mask::MAX_PIXELS;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DepthMethod {
    DistanceTransform,
    HeightMapU8,
    HeightMapU16,
    HeightMapF32,
    MonocularRelative,
    MonocularMetric,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DepthNormalization {
    GlobalMaximum,
    FixedMaximum(f32),
    PerComponentMaximum,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DepthMetadata {
    pub method: DepthMethod,
    pub normalization: DepthNormalization,
    pub units: String,
    pub depth_scale: f32,
    pub gamma: f32,
    pub source_width: u32,
    pub source_height: u32,
    pub width: u32,
    pub height: u32,
    pub valid_pixels: u64,
    pub limitations: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectDepth {
    pub width: u32,
    pub height: u32,
    /// Finite values in [0,1]; background and missing pixels are zero.
    pub normalized: Vec<f32>,
    /// One byte per pixel; 0 means background or missing, 255 means valid.
    pub validity: Vec<u8>,
    pub metadata: DepthMetadata,
}
#[derive(Clone, Debug)]
pub struct DepthConfig {
    pub width: u32,
    pub height: u32,
    pub depth_scale: f32,
    pub gamma: f32,
    pub normalization: DepthNormalization,
    pub edge_aware_smoothing: bool,
    pub max_bytes: usize,
}
impl Default for DepthConfig {
    fn default() -> Self {
        Self {
            width: 1024,
            height: 1536,
            depth_scale: 0.5,
            gamma: 0.8,
            normalization: DepthNormalization::GlobalMaximum,
            edge_aware_smoothing: false,
            max_bytes: 256 * 1024 * 1024,
        }
    }
}
pub trait DepthObserver {
    fn progress(&mut self, percent: u8) -> bool;
}
pub struct DepthInput<'a> {
    pub rgba: &'a [u8],
    pub binary: &'a [u8],
    pub soft: &'a [u8],
    pub segment_map: &'a [u32],
    pub width: u32,
    pub height: u32,
    pub boundaries: Option<&'a BoundaryResult>,
}
fn check_input(
    input: &DepthInput,
    config: &DepthConfig,
) -> Result<(usize, usize, usize, usize), String> {
    let sw = input.width as usize;
    let sh = input.height as usize;
    let w = config.width as usize;
    let h = config.height as usize;
    let n = sw.checked_mul(sh).ok_or("Input dimensions overflow")?;
    let out = w.checked_mul(h).ok_or("Output dimensions overflow")?;
    if n == 0
        || n > MAX_PIXELS
        || out == 0
        || out > MAX_PIXELS
        || input.binary.len() != n
        || input.soft.len() != n
        || input.segment_map.len() != n
        || input.rgba.len() != n.checked_mul(4).ok_or("RGBA size overflow")?
    {
        return Err("Invalid depth input buffers".into());
    }
    if let Some(boundaries) = input.boundaries {
        if boundaries.width != input.width || boundaries.height != input.height {
            return Err("Boundary dimensions differ from input".into());
        }
    }
    if !config.depth_scale.is_finite()
        || config.depth_scale <= 0.0
        || !config.gamma.is_finite()
        || config.gamma <= 0.0
        || config.gamma > 16.0
    {
        return Err("Invalid depth scale or gamma".into());
    }
    if let DepthNormalization::FixedMaximum(v) = config.normalization {
        if !v.is_finite() || v <= 0.0 {
            return Err("Invalid fixed maximum".into());
        }
    }
    // EDT uses one f64 field, one f32 result, validity and bounded line scratch. Other modes use less.
    let estimate = out
        .checked_mul(40)
        .and_then(|v| v.checked_add(n.checked_mul(8)?))
        .ok_or("Memory estimate overflow")?;
    if estimate > config.max_bytes {
        return Err("Depth memory budget exceeded".into());
    }
    for i in 0..n {
        if (input.binary[i] != 0) != (input.segment_map[i] != 0) {
            return Err("Segment map differs from mask".into());
        }
    }
    Ok((sw, sh, w, h))
}
fn placement(sw: usize, sh: usize, w: usize, h: usize) -> (usize, usize, usize, usize) {
    let scale = (w as f64 / sw as f64).min(h as f64 / sh as f64);
    let rw = ((sw as f64 * scale).round() as usize).clamp(1, w);
    let rh = ((sh as f64 * scale).round() as usize).clamp(1, h);
    ((w - rw) / 2, (h - rh) / 2, rw, rh)
}
fn source_index(
    x: usize,
    y: usize,
    sw: usize,
    sh: usize,
    rect: (usize, usize, usize, usize),
) -> Option<usize> {
    let (ox, oy, rw, rh) = rect;
    if x < ox || y < oy || x >= ox + rw || y >= oy + rh {
        return None;
    }
    let sx = (((x - ox) as u64 * sw as u64 / rw as u64) as usize).min(sw - 1);
    let sy = (((y - oy) as u64 * sh as u64 / rh as u64) as usize).min(sh - 1);
    Some(sy * sw + sx)
}
fn validity(input: &DepthInput, sw: usize, sh: usize, w: usize, h: usize) -> Vec<u8> {
    let rect = placement(sw, sh, w, h);
    let mut out = vec![0; w * h];
    for y in rect.1..rect.1 + rect.3 {
        for x in rect.0..rect.0 + rect.2 {
            let i = y * w + x;
            let source = source_index(x, y, sw, sh, rect).unwrap();
            if input.binary[source] != 0 {
                out[i] = 255;
            }
        }
    }
    out
}
fn topology(mask: &[u8], w: usize, h: usize) -> (usize, usize) {
    let mut visited = vec![0u8; mask.len()];
    let mut queue = Vec::<usize>::new();
    let mut components = 0;
    let mut holes = 0;
    for start in 0..mask.len() {
        if visited[start] != 0 {
            continue;
        }
        let foreground = mask[start] != 0;
        let mut border = false;
        queue.clear();
        queue.push(start);
        visited[start] = 1;
        let mut head = 0;
        while head < queue.len() {
            let i = queue[head];
            head += 1;
            let x = i % w;
            let y = i / w;
            border |= x == 0 || y == 0 || x + 1 == w || y + 1 == h;
            for (dx, dy) in [
                (-1, 0),
                (1, 0),
                (0, -1),
                (0, 1),
                (-1, -1),
                (1, -1),
                (-1, 1),
                (1, 1),
            ] {
                if foreground && dx != 0 && dy != 0 {
                    continue;
                }
                let xx = x as isize + dx;
                let yy = y as isize + dy;
                if xx < 0 || yy < 0 || xx >= w as isize || yy >= h as isize {
                    continue;
                }
                let j = yy as usize * w + xx as usize;
                if visited[j] == 0 && (mask[j] != 0) == foreground {
                    visited[j] = 1;
                    queue.push(j);
                }
            }
        }
        if foreground {
            components += 1;
        } else if !border {
            holes += 1;
        }
    }
    (components, holes)
}
fn checked_validity(
    input: &DepthInput,
    sw: usize,
    sh: usize,
    w: usize,
    h: usize,
) -> Result<Vec<u8>, String> {
    let valid = validity(input, sw, sh, w, h);
    if topology(input.binary, sw, sh) != topology(&valid, w, h) {
        return Err("Selected resolution changes object mask topology".into());
    }
    Ok(valid)
}
fn progress(observer: &mut Option<&mut dyn DepthObserver>, value: u8) -> Result<(), String> {
    if let Some(o) = observer.as_deref_mut() {
        if !o.progress(value) {
            return Err("Depth processing cancelled".into());
        }
    }
    Ok(())
}
fn edt_line(f: &[f64], out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    let mut k = 0usize;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;
    for q in 1..n {
        let mut s;
        loop {
            let p = v[k];
            s = ((f[q] + (q * q) as f64) - (f[p] + (p * p) as f64)) / (2.0 * (q - p) as f64);
            if s > z[k] || k == 0 {
                break;
            }
            k -= 1;
        }
        k += 1;
        v[k] = q;
        z[k] = s;
        z[k + 1] = f64::INFINITY;
    }
    k = 0;
    for q in 0..n {
        while z[k + 1] < q as f64 {
            k += 1;
        }
        let d = q as f64 - v[k] as f64;
        out[q] = d * d + f[v[k]];
    }
}
fn smooth(depth: &mut [f32], valid: &[u8], rgba: &[u8], sw: usize, sh: usize, w: usize, h: usize) {
    let rect = placement(sw, sh, w, h);
    let mut copy = depth.to_vec();
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if valid[i] == 0 {
                continue;
            }
            let center = source_index(x, y, sw, sh, rect).unwrap();
            let mut sum = 0.0;
            let mut weight_sum = 0.0;
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = yy * w + xx;
                    if valid[j] == 0 {
                        continue;
                    }
                    let src = source_index(xx, yy, sw, sh, rect).unwrap();
                    let color = ((0..3)
                        .map(|c| {
                            let d = rgba[4 * center + c] as f32 - rgba[4 * src + c] as f32;
                            d * d
                        })
                        .sum::<f32>())
                    .sqrt();
                    let weight = (-color / 40.0).exp() * if xx == x && yy == y { 2.0 } else { 1.0 };
                    sum += depth[j] * weight;
                    weight_sum += weight;
                }
            }
            copy[i] = sum / weight_sum;
        }
    }
    depth.copy_from_slice(&copy);
}
fn metadata(
    input: &DepthInput,
    config: &DepthConfig,
    method: DepthMethod,
    valid: &[u8],
    limitations: Vec<String>,
) -> DepthMetadata {
    DepthMetadata {
        method,
        normalization: config.normalization,
        units: if method == DepthMethod::MonocularMetric {
            "model_declared_metric"
        } else {
            "relative_proxy"
        }
        .into(),
        depth_scale: config.depth_scale,
        gamma: config.gamma,
        source_width: input.width,
        source_height: input.height,
        width: config.width,
        height: config.height,
        valid_pixels: valid.iter().filter(|v| **v != 0).count() as u64,
        limitations,
    }
}
fn validate(result: &ObjectDepth) -> Result<(), String> {
    let n = (result.width as usize)
        .checked_mul(result.height as usize)
        .ok_or("Dimensions overflow")?;
    if result.normalized.len() != n
        || result.validity.len() != n
        || result.metadata.width != result.width
        || result.metadata.height != result.height
    {
        return Err("Depth dimensions mismatch".into());
    }
    for i in 0..n {
        let d = result.normalized[i];
        if !d.is_finite() || d < 0.0 || d > 1.0 || result.validity[i] == 0 && d != 0.0 {
            return Err("Invalid or leaked depth value".into());
        }
    }
    if result.validity.iter().filter(|v| **v != 0).count() as u64 != result.metadata.valid_pixels {
        return Err("Validity metadata mismatch".into());
    }
    Ok(())
}
pub fn mathematical_depth(
    input: DepthInput,
    config: &DepthConfig,
    mut observer: Option<&mut dyn DepthObserver>,
) -> Result<ObjectDepth, String> {
    let (sw, sh, w, h) = check_input(&input, config)?;
    let valid = checked_validity(&input, sw, sh, w, h)?;
    if valid.iter().all(|v| *v == 0) {
        return Err("Empty object mask".into());
    }
    progress(&mut observer, 0)?;
    let pw = w + 2;
    let ph = h + 2;
    let mut field = vec![0.0f64; pw * ph];
    for y in 0..h {
        for x in 0..w {
            field[(y + 1) * pw + x + 1] = if valid[y * w + x] != 0 { 1.0e20 } else { 0.0 };
        }
    }
    let length = pw.max(ph);
    let mut line = vec![0.0; length];
    let mut transformed = vec![0.0; length];
    let mut sites = vec![0; length];
    let mut borders = vec![0.0; length + 1];
    for y in 0..ph {
        line[..pw].copy_from_slice(&field[y * pw..(y + 1) * pw]);
        edt_line(
            &line[..pw],
            &mut transformed[..pw],
            &mut sites[..pw],
            &mut borders[..pw + 1],
        );
        field[y * pw..(y + 1) * pw].copy_from_slice(&transformed[..pw]);
        if y % 64 == 0 {
            progress(&mut observer, (y * 40 / ph) as u8)?;
        }
    }
    for x in 0..pw {
        for y in 0..ph {
            line[y] = field[y * pw + x];
        }
        edt_line(
            &line[..ph],
            &mut transformed[..ph],
            &mut sites[..ph],
            &mut borders[..ph + 1],
        );
        for y in 0..ph {
            field[y * pw + x] = transformed[y];
        }
        if x % 64 == 0 {
            progress(&mut observer, (40 + x * 40 / pw) as u8)?;
        }
    }
    let mut maximum = 0.0f64;
    for y in 0..h {
        for x in 0..w {
            if valid[y * w + x] != 0 {
                maximum = maximum.max(field[(y + 1) * pw + x + 1].sqrt());
            }
        }
    }
    let divisor = match config.normalization {
        DepthNormalization::GlobalMaximum | DepthNormalization::PerComponentMaximum => maximum,
        DepthNormalization::FixedMaximum(v) => v as f64,
    };
    let mut normalized = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if valid[i] != 0 {
                let distance = field[(y + 1) * pw + x + 1].sqrt() as f32;
                normalized[i] = (distance / divisor as f32)
                    .clamp(0.0, 1.0)
                    .powf(config.gamma);
            }
        }
    }
    if config.normalization == DepthNormalization::PerComponentMaximum {
        // Each disconnected valid region receives its own maximum while retaining zero background.
        let mut visited = vec![0u8; w * h];
        let mut queue = Vec::new();
        for start in 0..w * h {
            if valid[start] == 0 || visited[start] != 0 {
                continue;
            }
            queue.clear();
            queue.push(start);
            visited[start] = 1;
            let mut top = 0;
            let mut region_max = 0.0f32;
            while top < queue.len() {
                let i = queue[top];
                top += 1;
                let x = i % w;
                let y = i / w;
                region_max = region_max.max(field[(y + 1) * pw + x + 1].sqrt() as f32);
                for neighbor in [
                    if x > 0 { Some(i - 1) } else { None },
                    if x + 1 < w { Some(i + 1) } else { None },
                    if y > 0 { Some(i - w) } else { None },
                    if y + 1 < h { Some(i + w) } else { None },
                ]
                .into_iter()
                .flatten()
                {
                    if valid[neighbor] != 0 && visited[neighbor] == 0 {
                        visited[neighbor] = 1;
                        queue.push(neighbor);
                    }
                }
            }
            for i in &queue {
                let x = *i % w;
                let y = *i / w;
                normalized[*i] =
                    (field[(y + 1) * pw + x + 1].sqrt() as f32 / region_max).powf(config.gamma);
            }
        }
    }
    drop(field);
    progress(&mut observer, 90)?;
    if config.edge_aware_smoothing {
        smooth(&mut normalized, &valid, input.rgba, sw, sh, w, h);
    }
    let result=ObjectDepth{width:config.width,height:config.height,normalized,metadata:metadata(&input,config,DepthMethod::DistanceTransform,&valid,
        vec!["Silhouette-derived thickness or relief proxy; no physical depth or hidden surface is measured.".into()]),validity:valid};
    validate(&result)?;
    progress(&mut observer, 100)?;
    Ok(result)
}
pub enum HeightSamples<'a> {
    U8(&'a [u8]),
    U16(&'a [u16]),
    F32(&'a [f32]),
}
pub enum DecodedHeightPng {
    U8 {
        width: u32,
        height: u32,
        samples: Vec<u8>,
    },
    U16 {
        width: u32,
        height: u32,
        samples: Vec<u16>,
    },
}
pub fn decode_height_png(bytes: &[u8]) -> Result<DecodedHeightPng, String> {
    if bytes.len() < 8 || bytes.len() > 128 * 1024 * 1024 {
        return Err("Invalid height PNG size".into());
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::IDENTITY);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let info = reader.info();
    let width = info.width;
    let height = info.height;
    let n = (width as usize)
        .checked_mul(height as usize)
        .ok_or("Height PNG dimensions overflow")?;
    if n == 0 || n > MAX_PIXELS {
        return Err("Invalid height PNG dimensions".into());
    }
    let mut buffer = vec![
        0;
        reader
            .output_buffer_size()
            .ok_or("Invalid height PNG buffer")?
    ];
    let frame = reader.next_frame(&mut buffer).map_err(|e| e.to_string())?;
    if frame.color_type != png::ColorType::Grayscale {
        return Err("Height PNG must be grayscale".into());
    }
    let data = &buffer[..frame.buffer_size()];
    match frame.bit_depth {
        png::BitDepth::Eight if data.len() == n => Ok(DecodedHeightPng::U8 {
            width,
            height,
            samples: data.to_vec(),
        }),
        png::BitDepth::Sixteen if data.len() == n * 2 => Ok(DecodedHeightPng::U16 {
            width,
            height,
            samples: data
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect(),
        }),
        _ => Err("Height PNG must contain 8-bit or 16-bit grayscale pixels".into()),
    }
}
pub fn height_map_depth(
    input: DepthInput,
    samples: HeightSamples,
    config: &DepthConfig,
    mut observer: Option<&mut dyn DepthObserver>,
) -> Result<ObjectDepth, String> {
    height_map_depth_with_validity(input, samples, None, config, observer.take())
}
pub fn height_map_depth_with_validity(
    input: DepthInput,
    samples: HeightSamples,
    sample_validity: Option<&[u8]>,
    config: &DepthConfig,
    mut observer: Option<&mut dyn DepthObserver>,
) -> Result<ObjectDepth, String> {
    let (sw, sh, w, h) = check_input(&input, config)?;
    let n = sw * sh;
    let (method, len) = match &samples {
        HeightSamples::U8(v) => (DepthMethod::HeightMapU8, v.len()),
        HeightSamples::U16(v) => (DepthMethod::HeightMapU16, v.len()),
        HeightSamples::F32(v) => (DepthMethod::HeightMapF32, v.len()),
    };
    if len != n {
        return Err("Height map resolution or alignment mismatch".into());
    }
    if sample_validity.is_some_and(|v| v.len() != n) {
        return Err("Height validity dimensions mismatch".into());
    }
    if let HeightSamples::F32(v) = &samples {
        if v.iter().any(|x| !x.is_finite() || *x < 0.0 || *x > 1.0) {
            return Err("Height map contains NaN, infinity, or out-of-range value".into());
        }
    }
    let mut valid = checked_validity(&input, sw, sh, w, h)?;
    let rect = placement(sw, sh, w, h);
    if let Some(sample_validity) = sample_validity {
        for y in rect.1..rect.1 + rect.3 {
            for x in rect.0..rect.0 + rect.2 {
                let i = y * w + x;
                if sample_validity[source_index(x, y, sw, sh, rect).unwrap()] == 0 {
                    valid[i] = 0;
                }
            }
        }
    }
    if valid.iter().all(|v| *v == 0) {
        return Err("Empty or missing object depth".into());
    }
    let mut normalized = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if valid[i] == 0 {
                continue;
            }
            let source = source_index(x, y, sw, sh, rect).unwrap();
            let value = match &samples {
                HeightSamples::U8(v) => v[source] as f32 / 255.0,
                HeightSamples::U16(v) => v[source] as f32 / 65535.0,
                HeightSamples::F32(v) => v[source],
            };
            normalized[i] = value;
        }
        if y % 64 == 0 {
            progress(&mut observer, (y * 90 / h) as u8)?;
        }
    }
    if config.edge_aware_smoothing {
        smooth(&mut normalized, &valid, input.rgba, sw, sh, w, h);
    }
    let result=ObjectDepth{width:config.width,height:config.height,normalized,metadata:metadata(&input,config,method,&valid,
        vec!["User-provided height values; physical units require an independently calibrated source.".into()]),validity:valid};
    validate(&result)?;
    progress(&mut observer, 100)?;
    Ok(result)
}
pub trait IntelligentDepthAdapter {
    fn infer(&mut self, input: &DepthInput, config: &DepthConfig) -> Result<ObjectDepth, String>;
}
pub fn intelligent_depth(
    adapter: &mut dyn IntelligentDepthAdapter,
    input: DepthInput,
    config: &DepthConfig,
) -> Result<ObjectDepth, String> {
    let (sw, sh, w, h) = check_input(&input, config)?;
    let result = adapter.infer(&input, config)?;
    validate(&result)?;
    if !matches!(
        result.metadata.method,
        DepthMethod::MonocularRelative | DepthMethod::MonocularMetric
    ) {
        return Err("Adapter must identify relative or metric depth".into());
    }
    if result.width != config.width || result.height != config.height {
        return Err("Adapter returned wrong resolution".into());
    }
    let allowed = validity(&input, sw, sh, w, h);
    if result
        .validity
        .iter()
        .zip(allowed)
        .any(|(actual, limit)| *actual != 0 && limit == 0)
    {
        return Err("Adapter assigned depth to background".into());
    }
    Ok(result)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CameraIntrinsics {
    pub fx: f32,
    pub fy: f32,
    pub cx: f32,
    pub cy: f32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CameraExtrinsics {
    pub rotation: [f32; 9],
    pub translation: [f32; 3],
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CalibratedDepthView {
    pub view_id: String,
    pub width: u32,
    pub height: u32,
    pub intrinsics: CameraIntrinsics,
    pub extrinsics: CameraExtrinsics,
    pub depth: Vec<f32>,
    pub validity: Vec<u8>,
    pub confidence: Option<Vec<f32>>,
    pub units: String,
}
pub fn validate_multiview(views: &[CalibratedDepthView]) -> Result<(), String> {
    if views.len() < 2 {
        return Err("At least two calibrated views required".into());
    }
    let mut ids = std::collections::BTreeSet::new();
    for view in views {
        let n = (view.width as usize)
            .checked_mul(view.height as usize)
            .ok_or("View overflow")?;
        if n == 0
            || n > MAX_PIXELS
            || view.depth.len() != n
            || view.validity.len() != n
            || view.confidence.as_ref().is_some_and(|v| v.len() != n)
            || !ids.insert(&view.view_id)
            || view.view_id.is_empty()
            || view.units.is_empty()
        {
            return Err("Invalid calibrated depth view".into());
        }
        if ![
            view.intrinsics.fx,
            view.intrinsics.fy,
            view.intrinsics.cx,
            view.intrinsics.cy,
        ]
        .iter()
        .all(|v| v.is_finite())
            || view.intrinsics.fx <= 0.0
            || view.intrinsics.fy <= 0.0
            || !view
                .extrinsics
                .rotation
                .iter()
                .chain(view.extrinsics.translation.iter())
                .all(|v| v.is_finite())
            || view.depth.iter().any(|v| !v.is_finite() || *v < 0.0)
            || view
                .confidence
                .as_ref()
                .is_some_and(|c| c.iter().any(|v| !v.is_finite() || !(0.0..=1.0).contains(v)))
        {
            return Err("Invalid camera or depth values".into());
        }
    }
    Ok(())
}
pub fn correct_depth(result: &mut ObjectDepth, x: u32, y: u32, value: f32) -> Result<(), String> {
    if x >= result.width
        || y >= result.height
        || !value.is_finite()
        || !(0.0..=1.0).contains(&value)
    {
        return Err("Invalid manual depth correction".into());
    }
    let i = y as usize * result.width as usize + x as usize;
    if result.validity[i] == 0 {
        return Err("Cannot paint depth into invalid background".into());
    }
    result.normalized[i] = value;
    Ok(())
}
pub fn adjust_segment(
    result: &mut ObjectDepth,
    segment_map: &[u32],
    source_width: u32,
    source_height: u32,
    id: u32,
    offset: f32,
    blend_radius: u32,
) -> Result<(), String> {
    if id == 0 || !offset.is_finite() || offset.abs() > 1.0 || blend_radius > 32 {
        return Err("Invalid segment adjustment".into());
    }
    let sw = source_width as usize;
    let sh = source_height as usize;
    let w = result.width as usize;
    let h = result.height as usize;
    if segment_map.len() != sw.checked_mul(sh).ok_or("Segment dimensions overflow")? {
        return Err("Segment map mismatch".into());
    }
    let rect = placement(sw, sh, w, h);
    let mut selected = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if result.validity[i] != 0
                && source_index(x, y, sw, sh, rect).is_some_and(|j| segment_map[j] == id)
            {
                selected[i] = 1;
            }
        }
    }
    if selected.iter().all(|v| *v == 0) {
        return Err("Unknown or empty segment".into());
    }
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if selected[i] == 0 {
                continue;
            }
            let mut weight = 1.0f32;
            if blend_radius > 0 {
                let radius = blend_radius as usize;
                for yy in y.saturating_sub(radius)..=(y + radius).min(h - 1) {
                    for xx in x.saturating_sub(radius)..=(x + radius).min(w - 1) {
                        if selected[yy * w + xx] == 0 {
                            let d = ((xx as f32 - x as f32).powi(2)
                                + (yy as f32 - y as f32).powi(2))
                            .sqrt();
                            weight = weight.min((d / blend_radius as f32).min(1.0));
                        }
                    }
                }
            }
            result.normalized[i] = (result.normalized[i] + offset * weight).clamp(0.0, 1.0);
        }
    }
    validate(result)
}
pub fn preview_u8(result: &ObjectDepth) -> Vec<u8> {
    result
        .normalized
        .iter()
        .zip(&result.validity)
        .map(|(v, valid)| {
            if *valid == 0 {
                0
            } else {
                (v * 255.0).round() as u8
            }
        })
        .collect()
}
pub fn preview_color_rgba(result: &ObjectDepth) -> Vec<u8> {
    let mut out = vec![0; result.normalized.len() * 4];
    for i in 0..result.normalized.len() {
        if result.validity[i] == 0 {
            continue;
        }
        let v = result.normalized[i];
        let p = &mut out[4 * i..4 * i + 4];
        p[0] = (255.0 * v).round() as u8;
        p[1] = (255.0 * (1.0 - (2.0 * v - 1.0).abs())).round() as u8;
        p[2] = (255.0 * (1.0 - v)).round() as u8;
        p[3] = 255;
    }
    out
}
pub fn scaled_f32(result: &ObjectDepth) -> Vec<f32> {
    result
        .normalized
        .iter()
        .map(|v| v * result.metadata.depth_scale)
        .collect()
}
pub fn png8(result: &ObjectDepth) -> Result<Vec<u8>, String> {
    crate::object_mask::grayscale_png(
        &preview_u8(result),
        result.width as usize,
        result.height as usize,
    )
}
pub fn validity_png(result: &ObjectDepth) -> Result<Vec<u8>, String> {
    crate::object_mask::grayscale_png(
        &result.validity,
        result.width as usize,
        result.height as usize,
    )
}
pub fn png16(result: &ObjectDepth) -> Result<Vec<u8>, String> {
    let mut samples = Vec::with_capacity(result.normalized.len() * 2);
    for (v, valid) in result.normalized.iter().zip(&result.validity) {
        let value = if *valid == 0 {
            0
        } else {
            (v * 65535.0).round() as u16
        };
        samples.extend_from_slice(&value.to_be_bytes());
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, result.width, result.height);
    encoder.set_color(png::ColorType::Grayscale);
    encoder.set_depth(png::BitDepth::Sixteen);
    {
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer
            .write_image_data(&samples)
            .map_err(|e| e.to_string())?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(
        w: usize,
        h: usize,
        inside: impl Fn(usize, usize) -> bool,
    ) -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u32>) {
        let mut rgba = vec![0; w * h * 4];
        let mut binary = vec![0; w * h];
        let mut soft = vec![0; w * h];
        let mut ids = vec![0; w * h];
        for y in 0..h {
            for x in 0..w {
                let i = y * w + x;
                if inside(x, y) {
                    binary[i] = 255;
                    soft[i] = 200;
                    ids[i] = 1;
                    rgba[4 * i] = 120;
                    rgba[4 * i + 3] = 200;
                }
            }
        }
        (rgba, binary, soft, ids)
    }
    fn input<'a>(
        r: &'a [u8],
        b: &'a [u8],
        s: &'a [u8],
        ids: &'a [u32],
        w: u32,
        h: u32,
    ) -> DepthInput<'a> {
        DepthInput {
            rgba: r,
            binary: b,
            soft: s,
            segment_map: ids,
            width: w,
            height: h,
            boundaries: None,
        }
    }
    fn config(w: u32, h: u32) -> DepthConfig {
        DepthConfig {
            width: w,
            height: h,
            depth_scale: 0.5,
            gamma: 0.8,
            normalization: DepthNormalization::GlobalMaximum,
            edge_aware_smoothing: false,
            max_bytes: 16 * 1024 * 1024,
        }
    }
    #[test]
    fn convex_concave_holes_and_disconnected() {
        let (r, b, s, mut ids) = fixture(24, 24, |x, y| {
            let disk = (x as i32 - 8).pow(2) + (y as i32 - 8).pow(2) < 36;
            let hole = (x as i32 - 8).pow(2) + (y as i32 - 8).pow(2) < 4;
            disk && !hole || (18..22).contains(&x) && (17..21).contains(&y)
        });
        for y in 17..21 {
            for x in 18..22 {
                ids[y * 24 + x] = 2;
            }
        }
        let result =
            mathematical_depth(input(&r, &b, &s, &ids, 24, 24), &config(24, 24), None).unwrap();
        assert_eq!(result.validity[8 * 24 + 8], 0);
        assert_eq!(result.normalized[8 * 24 + 8], 0.0);
        assert!(result.normalized[8 * 24 + 12] > 0.0);
        assert!(result.normalized[18 * 24 + 19] > 0.0);
        assert_eq!(result.metadata.method, DepthMethod::DistanceTransform);
        assert_eq!(result.metadata.units, "relative_proxy");
    }
    #[test]
    fn full_thin_and_aspect_padding() {
        let (r, b, s, ids) = fixture(4, 2, |_, _| true);
        let result =
            mathematical_depth(input(&r, &b, &s, &ids, 4, 2), &config(8, 8), None).unwrap();
        assert_eq!(result.validity.iter().filter(|v| **v != 0).count(), 32);
        assert_eq!(result.validity[0], 0);
        assert_eq!(result.validity[2 * 8], 255);
        assert!(
            result
                .normalized
                .iter()
                .all(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0)
        );
        let (r, b, s, ids) = fixture(9, 9, |x, y| x == 4 || y == 4);
        let thin = mathematical_depth(input(&r, &b, &s, &ids, 9, 9), &config(9, 9), None).unwrap();
        assert!(thin.normalized[4 * 9 + 4] > 0.0);
        assert_eq!(thin.validity[0], 0);
    }
    #[test]
    fn downsampling_rejects_topology_loss() {
        let (r, b, s, ids) = fixture(8, 8, |x, y| (x == 1 && y == 1) || (x == 6 && y == 6));
        assert!(mathematical_depth(input(&r, &b, &s, &ids, 8, 8), &config(1, 1), None).is_err());
    }
    #[test]
    fn empty_invalid_budget_and_cancel() {
        let (r, b, s, ids) = fixture(4, 4, |_, _| false);
        assert!(mathematical_depth(input(&r, &b, &s, &ids, 4, 4), &config(4, 4), None).is_err());
        let (r, b, s, ids) = fixture(4, 4, |x, y| x == y);
        let mut low = config(4, 4);
        low.max_bytes = 1;
        assert!(mathematical_depth(input(&r, &b, &s, &ids, 4, 4), &low, None).is_err());
        struct Stop;
        impl DepthObserver for Stop {
            fn progress(&mut self, _: u8) -> bool {
                false
            }
        }
        assert!(
            mathematical_depth(
                input(&r, &b, &s, &ids, 4, 4),
                &config(4, 4),
                Some(&mut Stop)
            )
            .is_err()
        );
        assert!(
            mathematical_depth(input(&r[..3], &b, &s, &ids, 4, 4), &config(4, 4), None).is_err()
        );
    }
    #[test]
    fn height_maps_precision_missing_and_nan() {
        let (r, b, s, ids) = fixture(3, 3, |x, y| x == 1 && y == 1);
        let mut heights = vec![0u16; 9];
        heights[4] = 32768;
        let result = height_map_depth(
            input(&r, &b, &s, &ids, 3, 3),
            HeightSamples::U16(&heights),
            &config(3, 3),
            None,
        )
        .unwrap();
        assert!((result.normalized[4] - 32768.0 / 65535.0).abs() < 1e-6);
        assert_eq!(result.normalized[0], 0.0);
        let png = png16(&result).unwrap();
        match decode_height_png(&png).unwrap() {
            DecodedHeightPng::U16 { samples, .. } => assert_eq!(samples[4], 32768),
            _ => panic!("Expected 16-bit"),
        }
        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut data = vec![0; reader.output_buffer_size().unwrap()];
        let frame = reader.next_frame(&mut data).unwrap();
        assert_eq!(frame.bit_depth, png::BitDepth::Sixteen);
        assert_eq!(u16::from_be_bytes([data[8], data[9]]), 32768);
        let missing = vec![0u8; 9];
        assert!(
            height_map_depth_with_validity(
                input(&r, &b, &s, &ids, 3, 3),
                HeightSamples::U16(&heights),
                Some(&missing),
                &config(3, 3),
                None
            )
            .is_err()
        );
        let mut floats = vec![0.0f32; 9];
        floats[4] = f32::NAN;
        assert!(
            height_map_depth(
                input(&r, &b, &s, &ids, 3, 3),
                HeightSamples::F32(&floats),
                &config(3, 3),
                None
            )
            .is_err()
        );
        let eight = vec![128u8; 9];
        assert_eq!(
            height_map_depth(
                input(&r, &b, &s, &ids, 3, 3),
                HeightSamples::U8(&eight),
                &config(3, 3),
                None
            )
            .unwrap()
            .metadata
            .method,
            DepthMethod::HeightMapU8
        );
    }
    #[test]
    fn corrections_segments_and_normalization() {
        let (r, b, s, ids) = fixture(8, 8, |x, y| (1..7).contains(&x) && (1..7).contains(&y));
        let mut c = config(8, 8);
        c.normalization = DepthNormalization::FixedMaximum(100.0);
        let mut result = mathematical_depth(input(&r, &b, &s, &ids, 8, 8), &c, None).unwrap();
        assert!(result.normalized.iter().all(|v| *v < 1.0));
        assert!(correct_depth(&mut result, 0, 0, 0.8).is_err());
        correct_depth(&mut result, 3, 3, 0.6).unwrap();
        assert_eq!(result.normalized[3 * 8 + 3], 0.6);
        adjust_segment(&mut result, &ids, 8, 8, 1, 0.2, 2).unwrap();
        assert_eq!(result.normalized[0], 0.0);
        assert!(result.normalized[3 * 8 + 3] > 0.6);
        c.normalization = DepthNormalization::PerComponentMaximum;
        assert!(mathematical_depth(input(&r, &b, &s, &ids, 8, 8), &c, None).is_ok());
    }
    #[test]
    fn multiview_contract_rejects_invalid() {
        let view = CalibratedDepthView {
            view_id: "a".into(),
            width: 1,
            height: 1,
            intrinsics: CameraIntrinsics {
                fx: 1.0,
                fy: 1.0,
                cx: 0.0,
                cy: 0.0,
            },
            extrinsics: CameraExtrinsics {
                rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                translation: [0.0; 3],
            },
            depth: vec![1.0],
            validity: vec![255],
            confidence: Some(vec![0.8]),
            units: "meters".into(),
        };
        assert!(validate_multiview(&[view.clone(), view.clone()]).is_err());
        let mut other = view.clone();
        other.view_id = "b".into();
        assert!(validate_multiview(&[view, other]).is_ok());
    }
}
