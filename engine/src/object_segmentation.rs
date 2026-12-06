//! Object agnostic, pixel aligned segmentation. Segment zero is background.
use crate::object_mask::MAX_PIXELS;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectSegment {
    pub segment_id: u32,
    pub pixel_count: u64,
    pub bounding_box: [u32; 4],
    pub centroid: [f32; 2],
    pub average_color: [u8; 4],
    pub adjacent_segments: Vec<u32>,
    pub semantic_label: Option<String>,
    pub confidence: Option<f32>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SegmentationResult {
    pub width: u32,
    pub height: u32,
    pub segment_map: Vec<u32>,
    pub segments: Vec<ObjectSegment>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentationMode {
    Basic,
    Advanced,
}
#[derive(Clone, Debug)]
pub struct SegmentationConfig {
    pub mode: SegmentationMode,
    pub connectivity: u8,
    pub color_clusters: u8,
    pub superpixel_size: u16,
    pub edge_aware: bool,
    pub minimum_region_area: u32,
    pub seed: u64,
    pub max_bytes: usize,
}
impl Default for SegmentationConfig {
    fn default() -> Self {
        Self {
            mode: SegmentationMode::Basic,
            connectivity: 4,
            color_clusters: 6,
            superpixel_size: 8,
            edge_aware: true,
            minimum_region_area: 1,
            seed: 0,
            max_bytes: 256 * 1024 * 1024,
        }
    }
}
pub trait SegmentationObserver {
    fn progress(&mut self, percent: u8) -> bool;
}
pub trait IntelligentSegmentationAdapter {
    /// Adapter returns a pixel aligned ID map and optional model claims. No model is loaded by the core.
    fn infer(
        &self,
        rgba: &[u8],
        binary: &[u8],
        width: u32,
        height: u32,
    ) -> Result<SegmentationResult, String>;
}
pub fn segment_object_intelligent(
    adapter: &dyn IntelligentSegmentationAdapter,
    rgba: &[u8],
    binary: &[u8],
    soft: &[u8],
    width: u32,
    height: u32,
) -> Result<SegmentationResult, String> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or("Dimensions overflow")?;
    if pixels == 0
        || pixels > MAX_PIXELS
        || binary.len() != pixels
        || soft.len() != pixels
        || rgba.len() != pixels * 4
    {
        return Err("Invalid intelligent segmentation buffers".into());
    }
    let result = adapter.infer(rgba, binary, width, height)?;
    if result.width != width || result.height != height {
        return Err("Adapter returned mismatched dimensions".into());
    }
    validate_result(&result, binary)?;
    if result.segments.iter().any(|s| {
        s.confidence
            .is_some_and(|v| !v.is_finite() || !(0.0..=1.0).contains(&v))
    }) {
        return Err("Adapter returned invalid confidence".into());
    }
    Ok(result)
}
fn neighbors(
    index: usize,
    width: usize,
    height: usize,
    eight: bool,
) -> impl Iterator<Item = usize> {
    let x = index % width;
    let y = index / width;
    let mut values = [None; 8];
    let steps = if eight { 8 } else { 4 };
    for (i, (dx, dy)) in [
        (0, -1),
        (-1, 0),
        (1, 0),
        (0, 1),
        (-1, -1),
        (1, -1),
        (-1, 1),
        (1, 1),
    ]
    .into_iter()
    .take(steps)
    .enumerate()
    {
        let xx = x as isize + dx;
        let yy = y as isize + dy;
        if xx >= 0 && yy >= 0 && xx < width as isize && yy < height as isize {
            values[i] = Some(yy as usize * width + xx as usize);
        }
    }
    values.into_iter().flatten()
}
fn lab(rgb: &[u8]) -> [f32; 3] {
    let linear = |v: u8| {
        let s = v as f32 / 255.0;
        if s <= 0.04045 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    };
    let r = linear(rgb[0]);
    let g = linear(rgb[1]);
    let b = linear(rgb[2]);
    let x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
    let y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750;
    let z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;
    let f = |t: f32| {
        if t > 0.008856 {
            t.cbrt()
        } else {
            7.787 * t + 16.0 / 116.0
        }
    };
    [
        116.0 * f(y) - 16.0,
        500.0 * (f(x) - f(y)),
        200.0 * (f(y) - f(z)),
    ]
}
fn dist(a: [f32; 3], b: [f32; 3]) -> f32 {
    (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)
}
fn label_connected(
    binary: &[u8],
    width: usize,
    height: usize,
    eight: bool,
    classes: Option<&[u32]>,
    observer: &mut Option<&mut dyn SegmentationObserver>,
) -> Result<Vec<u32>, String> {
    let mut map = vec![0u32; binary.len()];
    let mut next_id = 0u32;
    let mut queue = VecDeque::new();
    for start in 0..binary.len() {
        if start % (width * 32).max(1) == 0 {
            if let Some(o) = observer.as_deref_mut() {
                if !o.progress((start * 100 / binary.len()) as u8) {
                    return Err("Segmentation cancelled".into());
                }
            }
        }
        if binary[start] == 0 || map[start] != 0 {
            continue;
        }
        next_id = next_id.checked_add(1).ok_or("Too many segments")?;
        map[start] = next_id;
        queue.push_back(start);
        while let Some(current) = queue.pop_front() {
            for neighbor in neighbors(current, width, height, eight) {
                if binary[neighbor] != 0
                    && map[neighbor] == 0
                    && classes.is_none_or(|c| c[neighbor] == c[start])
                {
                    map[neighbor] = next_id;
                    queue.push_back(neighbor);
                }
            }
        }
    }
    Ok(map)
}
fn clustered_classes(
    rgba: &[u8],
    binary: &[u8],
    width: usize,
    height: usize,
    config: &SegmentationConfig,
) -> Vec<u32> {
    let pixels = binary.len();
    let mut colors = vec![[0.0; 3]; pixels];
    for i in 0..pixels {
        if binary[i] != 0 {
            colors[i] = lab(&rgba[4 * i..4 * i + 3]);
        }
    }
    let foreground: Vec<usize> = (0..pixels).filter(|i| binary[*i] != 0).collect();
    if foreground.is_empty() {
        return vec![0; pixels];
    }
    let k = (config.color_clusters as usize).min(foreground.len());
    let mut centers = Vec::with_capacity(k);
    let mut state = config.seed;
    for j in 0..k {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let slot = (j * foreground.len() / k
            + (state % (foreground.len() / k).max(1) as u64) as usize)
            % foreground.len();
        centers.push(colors[foreground[slot]]);
    }
    let mut classes = vec![0u32; pixels];
    for _ in 0..8 {
        let mut sum = vec![[0.0f32; 3]; k];
        let mut count = vec![0u32; k];
        for &i in &foreground {
            let group = (0..k)
                .min_by(|a, b| {
                    dist(colors[i], centers[*a]).total_cmp(&dist(colors[i], centers[*b]))
                })
                .unwrap();
            classes[i] = (group + 1) as u32;
            count[group] += 1;
            for axis in 0..3 {
                sum[group][axis] += colors[i][axis];
            }
        }
        for group in 0..k {
            if count[group] > 0 {
                for axis in 0..3 {
                    centers[group][axis] = sum[group][axis] / count[group] as f32;
                }
            }
        }
    }
    // Spatial superpixel grid. Color edges remain separate within each cell.
    let cell = config.superpixel_size as usize;
    let columns = width.div_ceil(cell);
    for i in foreground {
        let x = i % width;
        let y = i / width;
        let spatial = (y / cell) * columns + x / cell;
        let color = classes[i] as usize;
        classes[i] = if config.edge_aware {
            (spatial * k + color) as u32
        } else {
            (spatial + 1) as u32
        };
    }
    let _ = height;
    classes
}
fn rebuild_metadata(
    result: &mut SegmentationResult,
    rgba: &[u8],
    binary: &[u8],
) -> Result<(), String> {
    let width = result.width as usize;
    let height = result.height as usize;
    let pixels = width * height;
    let mut accum: BTreeMap<u32, (u64, [u64; 4], [u64; 2], [u32; 4], BTreeSet<u32>)> =
        BTreeMap::new();
    for i in 0..pixels {
        let id = result.segment_map[i];
        if binary[i] == 0 {
            if id != 0 {
                return Err("Background assigned a segment".into());
            }
            continue;
        }
        if id == 0 {
            return Err("Foreground assigned to background".into());
        }
        let x = i % width;
        let y = i / width;
        let item = accum.entry(id).or_insert((
            0,
            [0; 4],
            [0; 2],
            [x as u32, y as u32, x as u32, y as u32],
            BTreeSet::new(),
        ));
        item.0 += 1;
        for c in 0..4 {
            item.1[c] += rgba[4 * i + c] as u64;
        }
        item.2[0] += x as u64;
        item.2[1] += y as u64;
        item.3[0] = item.3[0].min(x as u32);
        item.3[1] = item.3[1].min(y as u32);
        item.3[2] = item.3[2].max(x as u32);
        item.3[3] = item.3[3].max(y as u32);
    }
    for i in 0..pixels {
        let id = result.segment_map[i];
        if id == 0 {
            continue;
        }
        for neighbor in neighbors(i, width, height, false) {
            let other = result.segment_map[neighbor];
            if other != 0 && other != id {
                accum.get_mut(&id).unwrap().4.insert(other);
            }
        }
    }
    let prior: BTreeMap<u32, (Option<String>, Option<f32>)> = result
        .segments
        .iter()
        .map(|s| (s.segment_id, (s.semantic_label.clone(), s.confidence)))
        .collect();
    result.segments = accum
        .into_iter()
        .map(|(id, (count, color, center, bounds, adjacent))| {
            let (semantic_label, confidence) = prior.get(&id).cloned().unwrap_or((None, None));
            ObjectSegment {
                segment_id: id,
                pixel_count: count,
                bounding_box: [
                    bounds[0],
                    bounds[1],
                    bounds[2] - bounds[0] + 1,
                    bounds[3] - bounds[1] + 1,
                ],
                centroid: [
                    center[0] as f32 / count as f32,
                    center[1] as f32 / count as f32,
                ],
                average_color: std::array::from_fn(|c| (color[c] / count) as u8),
                adjacent_segments: adjacent.into_iter().collect(),
                semantic_label,
                confidence,
            }
        })
        .collect();
    Ok(())
}
pub fn validate_result(result: &SegmentationResult, binary: &[u8]) -> Result<(), String> {
    let pixels = (result.width as usize)
        .checked_mul(result.height as usize)
        .ok_or("Dimensions overflow")?;
    if pixels == 0
        || pixels > MAX_PIXELS
        || binary.len() != pixels
        || result.segment_map.len() != pixels
    {
        return Err("Segment dimensions mismatch".into());
    }
    let ids: BTreeSet<u32> = result.segments.iter().map(|s| s.segment_id).collect();
    if ids.len() != result.segments.len() || ids.contains(&0) {
        return Err("Invalid segment metadata IDs".into());
    }
    let mut counts = BTreeMap::new();
    for (i, id) in result.segment_map.iter().enumerate() {
        if (binary[i] == 0) != (*id == 0) {
            return Err("Mask/segment alignment failed".into());
        }
        if *id != 0 {
            *counts.entry(*id).or_insert(0u64) += 1;
        }
    }
    if counts.len() != ids.len()
        || result
            .segments
            .iter()
            .any(|s| counts.get(&s.segment_id) != Some(&s.pixel_count))
    {
        return Err("Segment pixel counts or metadata mismatch".into());
    }
    Ok(())
}
pub fn segment_object(
    rgba: &[u8],
    binary: &[u8],
    soft: &[u8],
    width: u32,
    height: u32,
    config: &SegmentationConfig,
    mut observer: Option<&mut dyn SegmentationObserver>,
) -> Result<SegmentationResult, String> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or("Dimensions overflow")?;
    if pixels == 0
        || pixels > MAX_PIXELS
        || binary.len() != pixels
        || soft.len() != pixels
        || rgba.len() != pixels.checked_mul(4).ok_or("RGBA overflow")?
    {
        return Err("Invalid object segmentation buffers".into());
    }
    if config.connectivity != 4 && config.connectivity != 8 {
        return Err("Connectivity must be 4 or 8".into());
    }
    if config.color_clusters == 0 || config.color_clusters > 32 || config.superpixel_size == 0 {
        return Err("Invalid advanced segmentation settings".into());
    }
    let estimated = pixels.checked_mul(40).ok_or("Memory estimate overflow")?;
    if estimated > config.max_bytes {
        return Err("Segmentation memory limit exceeded".into());
    }
    let mut classes = None;
    if config.mode == SegmentationMode::Advanced {
        classes = Some(clustered_classes(
            rgba,
            binary,
            width as usize,
            height as usize,
            config,
        ));
    }
    let mut map = label_connected(
        binary,
        width as usize,
        height as usize,
        config.connectivity == 8,
        classes.as_deref(),
        &mut observer,
    )?;
    if config.minimum_region_area > 1 {
        let mut counts = BTreeMap::<u32, u32>::new();
        for id in &map {
            if *id != 0 {
                *counts.entry(*id).or_default() += 1;
            }
        }
        // Merge small regions only into adjacent foreground regions; never discard pixels.
        for i in 0..pixels {
            let id = map[i];
            if id == 0 || counts[&id] >= config.minimum_region_area {
                continue;
            }
            if let Some(neighbor) = neighbors(i, width as usize, height as usize, true)
                .map(|j| map[j])
                .find(|candidate| {
                    *candidate != 0
                        && *candidate != id
                        && counts[candidate] >= config.minimum_region_area
                })
            {
                map[i] = neighbor;
            }
        }
    }
    let mut result = SegmentationResult {
        width,
        height,
        segment_map: map,
        segments: vec![],
    };
    rebuild_metadata(&mut result, rgba, binary)?;
    validate_result(&result, binary)?;
    if let Some(o) = observer.as_deref_mut() {
        if !o.progress(100) {
            return Err("Segmentation cancelled".into());
        }
    }
    Ok(result)
}
pub fn merge_segments(
    result: &mut SegmentationResult,
    rgba: &[u8],
    binary: &[u8],
    from: u32,
    into: u32,
    locked: &BTreeSet<u32>,
) -> Result<(), String> {
    if from == 0 || into == 0 || from == into || locked.contains(&from) || locked.contains(&into) {
        return Err("Invalid or locked segment merge".into());
    }
    if !result.segments.iter().any(|s| s.segment_id == from)
        || !result.segments.iter().any(|s| s.segment_id == into)
    {
        return Err("Unknown segment".into());
    }
    for id in &mut result.segment_map {
        if *id == from {
            *id = into;
        }
    }
    rebuild_metadata(result, rgba, binary)?;
    validate_result(result, binary)
}
pub fn split_segment(
    result: &mut SegmentationResult,
    rgba: &[u8],
    binary: &[u8],
    id: u32,
    selection: &[u8],
    locked: &BTreeSet<u32>,
) -> Result<u32, String> {
    if id == 0 || locked.contains(&id) || selection.len() != result.segment_map.len() {
        return Err("Invalid or locked segment split".into());
    }
    let next = result
        .segments
        .iter()
        .map(|s| s.segment_id)
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or("Segment ID overflow")?;
    let changed = selection
        .iter()
        .enumerate()
        .filter(|(i, value)| **value != 0 && result.segment_map[*i] == id)
        .count();
    let original = result
        .segment_map
        .iter()
        .filter(|value| **value == id)
        .count();
    if changed == 0 || changed == original {
        return Err("Split must retain pixels on both sides".into());
    }
    for (i, value) in selection.iter().enumerate() {
        if *value != 0 && result.segment_map[i] == id {
            result.segment_map[i] = next;
        }
    }
    rebuild_metadata(result, rgba, binary)?;
    validate_result(result, binary)?;
    Ok(next)
}
pub fn paint_segment(
    result: &mut SegmentationResult,
    rgba: &[u8],
    binary: &[u8],
    indices: &[usize],
    id: u32,
    locked: &BTreeSet<u32>,
) -> Result<(), String> {
    if id == 0 || locked.contains(&id) || !result.segments.iter().any(|s| s.segment_id == id) {
        return Err("Invalid or locked target segment".into());
    }
    for i in indices {
        if *i >= binary.len() || binary[*i] == 0 || locked.contains(&result.segment_map[*i]) {
            return Err("Cannot paint background or locked segment".into());
        }
    }
    for i in indices {
        result.segment_map[*i] = id;
    }
    rebuild_metadata(result, rgba, binary)?;
    validate_result(result, binary)
}
pub fn preview_rgba(result: &SegmentationResult) -> Vec<u8> {
    let mut out = vec![0; result.segment_map.len() * 4];
    for (i, id) in result.segment_map.iter().enumerate() {
        if *id == 0 {
            continue;
        }
        let mut x = id.wrapping_mul(0x9e3779b9);
        x ^= x >> 16;
        x = x.wrapping_mul(0x85ebca6b);
        x ^= x >> 13;
        out[4 * i] = 64 + (x & 127) as u8;
        out[4 * i + 1] = 64 + ((x >> 8) & 127) as u8;
        out[4 * i + 2] = 64 + ((x >> 16) & 127) as u8;
        out[4 * i + 3] = 255;
    }
    out
}
/// Encodes each u32 segment ID as four RGBA8 bytes, little endian within each pixel.
pub fn segment_map_png(result: &SegmentationResult) -> Result<Vec<u8>, String> {
    let pixels = (result.width as usize)
        .checked_mul(result.height as usize)
        .ok_or("Dimensions overflow")?;
    if pixels == 0 || pixels > MAX_PIXELS || result.segment_map.len() != pixels {
        return Err("Invalid segment map".into());
    }
    let mut raw = Vec::with_capacity(pixels * 4);
    for id in &result.segment_map {
        raw.extend_from_slice(&id.to_le_bytes());
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, result.width, result.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    {
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(&raw).map_err(|e| e.to_string())?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn image(
        width: usize,
        height: usize,
        foreground: &[(usize, usize, [u8; 4])],
    ) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let mut rgba = vec![0; width * height * 4];
        let mut binary = vec![0; width * height];
        let mut soft = vec![0; width * height];
        for &(x, y, color) in foreground {
            let i = y * width + x;
            rgba[4 * i..4 * i + 4].copy_from_slice(&color);
            binary[i] = 255;
            soft[i] = color[3];
        }
        (rgba, binary, soft)
    }
    #[test]
    fn disconnected_holes_and_connectivity() {
        let mut points = vec![];
        for y in 1..4 {
            for x in 1..4 {
                if (x, y) != (2, 2) {
                    points.push((x, y, [200, 30, 20, 255]));
                }
            }
        }
        points.push((5, 5, [30, 200, 20, 200]));
        let (rgba, binary, soft) = image(7, 7, &points);
        let mut config = SegmentationConfig::default();
        let four = segment_object(&rgba, &binary, &soft, 7, 7, &config, None).unwrap();
        assert_eq!(four.segments.len(), 2);
        assert_eq!(four.segment_map[2 * 7 + 2], 0);
        assert_eq!(four.segment_map[5 * 7 + 5], 2);
        assert_eq!(four.segments.iter().map(|s| s.pixel_count).sum::<u64>(), 9);
        config.connectivity = 8;
        let eight = segment_object(&rgba, &binary, &soft, 7, 7, &config, None).unwrap();
        assert_eq!(eight.segments.len(), 2);
    }
    #[test]
    fn advanced_colors_and_manual_operations() {
        let mut points = vec![];
        for y in 1..7 {
            for x in 1..7 {
                points.push((
                    x,
                    y,
                    if x < 4 {
                        [230, 20, 20, 255]
                    } else {
                        [20, 20, 230, 128]
                    },
                ));
            }
        }
        let (rgba, binary, soft) = image(8, 8, &points);
        let config = SegmentationConfig {
            mode: SegmentationMode::Advanced,
            color_clusters: 2,
            superpixel_size: 8,
            ..Default::default()
        };
        let mut result = segment_object(&rgba, &binary, &soft, 8, 8, &config, None).unwrap();
        assert_eq!(result.segments.len(), 2);
        assert!(
            result
                .segments
                .iter()
                .all(|s| s.semantic_label.is_none() && s.confidence.is_none())
        );
        let ids: Vec<u32> = result.segments.iter().map(|s| s.segment_id).collect();
        assert_eq!(result.segments[0].adjacent_segments, vec![ids[1]]);
        let mut selection = vec![0; 64];
        selection[1 * 8 + 1] = 1;
        let new_id = split_segment(
            &mut result,
            &rgba,
            &binary,
            ids[0],
            &selection,
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(result.segment_map[1 * 8 + 1], new_id);
        merge_segments(
            &mut result,
            &rgba,
            &binary,
            new_id,
            ids[0],
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(result.segments.len(), 2);
        assert!(
            merge_segments(
                &mut result,
                &rgba,
                &binary,
                ids[0],
                ids[1],
                &BTreeSet::from([ids[0]])
            )
            .is_err()
        );
        assert_eq!(preview_rgba(&result).len(), 256);
    }
    #[test]
    fn invalid_alignment_memory_limit_and_cancel() {
        let (rgba, binary, soft) = image(4, 4, &[(1, 1, [1, 2, 3, 255])]);
        assert!(
            segment_object(
                &rgba,
                &binary[..2],
                &soft,
                4,
                4,
                &SegmentationConfig::default(),
                None
            )
            .is_err()
        );
        let config = SegmentationConfig {
            max_bytes: 20,
            ..Default::default()
        };
        assert!(segment_object(&rgba, &binary, &soft, 4, 4, &config, None).is_err());
        struct Cancel;
        impl SegmentationObserver for Cancel {
            fn progress(&mut self, _: u8) -> bool {
                false
            }
        }
        let mut cancel = Cancel;
        assert!(
            segment_object(
                &rgba,
                &binary,
                &soft,
                4,
                4,
                &SegmentationConfig::default(),
                Some(&mut cancel)
            )
            .unwrap_err()
            .contains("cancelled")
        );
    }
    #[test]
    fn png_ids_round_trip_and_invalid_adapter_is_rejected() {
        let (rgba, binary, soft) = image(
            4,
            4,
            &[(1, 1, [12, 34, 56, 128]), (2, 1, [12, 34, 56, 200])],
        );
        let result = segment_object(
            &rgba,
            &binary,
            &soft,
            4,
            4,
            &SegmentationConfig::default(),
            None,
        )
        .unwrap();
        let encoded = segment_map_png(&result).unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(encoded));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut pixels).unwrap();
        assert_eq!(info.color_type, png::ColorType::Rgba);
        let recovered: Vec<u32> = pixels[..info.buffer_size()]
            .chunks_exact(4)
            .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        assert_eq!(recovered, result.segment_map);
        struct BadAdapter;
        impl IntelligentSegmentationAdapter for BadAdapter {
            fn infer(
                &self,
                _: &[u8],
                _: &[u8],
                width: u32,
                height: u32,
            ) -> Result<SegmentationResult, String> {
                Ok(SegmentationResult {
                    width,
                    height,
                    segment_map: vec![0; (width * height) as usize],
                    segments: vec![],
                })
            }
        }
        assert!(segment_object_intelligent(&BadAdapter, &rgba, &binary, &soft, 4, 4).is_err());
    }
}
