//! Pixel-cell contour tracing for arbitrary object and segment masks.
use crate::object_mask::MAX_PIXELS;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectBoundary {
    pub boundary_id: u32,
    pub segment_id: u32,
    pub parent_id: Option<u32>,
    pub is_hole: bool,
    pub depth: u32,
    pub original_points: Vec<[f32; 2]>,
    pub optimized_points: Vec<[f32; 2]>,
    pub area: f64,
    pub perimeter: f64,
    pub bounding_box: [f32; 4],
    pub original_point_count: usize,
    pub optimized_point_count: usize,
    pub degenerate: bool,
    pub duplicate_points: bool,
    pub self_intersecting: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BoundaryResult {
    pub width: u32,
    pub height: u32,
    pub boundaries: Vec<ObjectBoundary>,
    pub object_iou: f64,
    pub original_point_count: usize,
    pub optimized_point_count: usize,
    pub elapsed_ms: f64,
}
#[derive(Clone, Debug)]
pub struct BoundaryConfig {
    pub tolerance: f32,
    pub minimum_iou: f64,
    pub max_bytes: usize,
}
impl Default for BoundaryConfig {
    fn default() -> Self {
        Self {
            tolerance: 1.0,
            minimum_iou: 0.99,
            max_bytes: 256 * 1024 * 1024,
        }
    }
}
pub trait BoundaryObserver {
    fn progress(&mut self, percent: u8) -> bool;
}
type Point = (i32, i32);
fn area(p: &[[f32; 2]]) -> f64 {
    if p.len() < 3 {
        return 0.0;
    }
    let mut s = 0.0;
    for i in 0..p.len() {
        let a = p[i];
        let b = p[(i + 1) % p.len()];
        s += a[0] as f64 * b[1] as f64 - b[0] as f64 * a[1] as f64;
    }
    s / 2.0
}
fn perimeter(p: &[[f32; 2]]) -> f64 {
    if p.len() < 2 {
        return 0.0;
    }
    (0..p.len())
        .map(|i| {
            let a = p[i];
            let b = p[(i + 1) % p.len()];
            (((a[0] - b[0]) as f64).powi(2) + ((a[1] - b[1]) as f64).powi(2)).sqrt()
        })
        .sum()
}
fn bbox(p: &[[f32; 2]]) -> [f32; 4] {
    let mut b = [
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    ];
    for v in p {
        b[0] = b[0].min(v[0]);
        b[1] = b[1].min(v[1]);
        b[2] = b[2].max(v[0]);
        b[3] = b[3].max(v[1]);
    }
    b
}
fn inside(p: &[[f32; 2]], x: f32, y: f32) -> bool {
    let mut hit = false;
    for i in 0..p.len() {
        let a = p[i];
        let b = p[(i + 1) % p.len()];
        if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
            hit = !hit;
        }
    }
    hit
}
fn line_distance(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let d = dx * dx + dy * dy;
    if d == 0.0 {
        return ((p[0] - a[0]).powi(2) + (p[1] - a[1]).powi(2)).sqrt();
    }
    let t = (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / d).clamp(0.0, 1.0);
    ((p[0] - a[0] - t * dx).powi(2) + (p[1] - a[1] - t * dy).powi(2)).sqrt()
}
fn dp_open(p: &[[f32; 2]], eps: f32, out: &mut Vec<[f32; 2]>) {
    if p.len() < 3 {
        out.push(p[0]);
        return;
    }
    let mut best = 0.0;
    let mut at = 0;
    for i in 1..p.len() - 1 {
        let d = line_distance(p[i], p[0], p[p.len() - 1]);
        if d > best {
            best = d;
            at = i;
        }
    }
    if best > eps {
        dp_open(&p[..=at], eps, out);
        dp_open(&p[at..], eps, out);
    } else {
        out.push(p[0]);
    }
}
fn simplify(p: &[[f32; 2]], eps: f32) -> Vec<[f32; 2]> {
    if eps <= 0.0 || p.len() < 5 {
        return p.to_vec();
    }
    let anchor = 0;
    let opposite = (1..p.len())
        .max_by(|a, b| {
            let d = |i: usize| (p[i][0] - p[anchor][0]).powi(2) + (p[i][1] - p[anchor][1]).powi(2);
            d(*a).total_cmp(&d(*b))
        })
        .unwrap();
    let mut rotated = p.to_vec();
    rotated.rotate_left(opposite);
    let split = p.len() - opposite;
    let mut out = Vec::new();
    dp_open(&rotated[..=split], eps, &mut out);
    dp_open(&rotated[split..], eps, &mut out);
    out.dedup();
    if out.len() < 3 || area(&out).signum() != area(p).signum() {
        p.to_vec()
    } else {
        out
    }
}
fn cross(a: [f32; 2], b: [f32; 2], c: [f32; 2]) -> f32 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}
fn intersects(p: &[[f32; 2]]) -> bool {
    for i in 0..p.len() {
        for j in i + 1..p.len() {
            if j == i + 1 || i == 0 && j == p.len() - 1 {
                continue;
            }
            let a = p[i];
            let b = p[(i + 1) % p.len()];
            let c = p[j];
            let d = p[(j + 1) % p.len()];
            if cross(a, b, c) * cross(a, b, d) < 0.0 && cross(c, d, a) * cross(c, d, b) < 0.0 {
                return true;
            }
        }
    }
    false
}
fn trace(mask: &[u8], width: usize, height: usize) -> Result<Vec<Vec<[f32; 2]>>, String> {
    let mut edges: BTreeMap<Point, Vec<Point>> = BTreeMap::new();
    let on = |x: usize, y: usize| mask[y * width + x] != 0;
    let mut add = |a: Point, b: Point| {
        edges.entry(a).or_default().push(b);
    };
    for y in 0..height {
        for x in 0..width {
            if !on(x, y) {
                continue;
            }
            let (x, y) = (x as i32, y as i32);
            if y == 0 || !on(x as usize, (y - 1) as usize) {
                add((x, y), (x + 1, y));
            }
            if x as usize + 1 == width || !on(x as usize + 1, y as usize) {
                add((x + 1, y), (x + 1, y + 1));
            }
            if y as usize + 1 == height || !on(x as usize, y as usize + 1) {
                add((x + 1, y + 1), (x, y + 1));
            }
            if x == 0 || !on((x - 1) as usize, y as usize) {
                add((x, y + 1), (x, y));
            }
        }
    }
    let mut rings = Vec::new();
    let edge_count: usize = edges.values().map(Vec::len).sum();
    let mut used = 0;
    while let Some((&start, _)) = edges.iter().find(|(_, v)| !v.is_empty()) {
        let mut ring = Vec::new();
        let mut at = start;
        let mut previous: Option<Point> = None;
        loop {
            ring.push([at.0 as f32, at.1 as f32]);
            let choices = edges.get_mut(&at).ok_or("Open contour")?;
            let pick = if choices.len() == 1 {
                0
            } else {
                let prev = previous.ok_or("Ambiguous contour start")?;
                let dx = at.0 - prev.0;
                let dy = at.1 - prev.1;
                choices
                    .iter()
                    .enumerate()
                    .max_by_key(|(_, next)| {
                        let ndx = next.0 - at.0;
                        let ndy = next.1 - at.1;
                        let cross = dx * ndy - dy * ndx;
                        let dot = dx * ndx + dy * ndy;
                        (cross, dot)
                    })
                    .map(|(i, _)| i)
                    .unwrap()
            };
            let next = choices.swap_remove(pick);
            used += 1;
            previous = Some(at);
            at = next;
            if at == start {
                break;
            }
            if used > edge_count {
                return Err("Open contour".into());
            }
        }
        if ring.len() >= 3 {
            rings.push(ring);
        }
    }
    Ok(rings)
}
type Rect = [usize; 4]; // exclusive maximum x and y
fn segment_boxes(map: &[u32], width: usize, height: usize) -> BTreeMap<u32, Rect> {
    let mut boxes = BTreeMap::new();
    boxes.insert(0, [0, 0, width, height]);
    for (i, id) in map.iter().copied().enumerate() {
        if id == 0 {
            continue;
        }
        let x = i % width;
        let y = i / width;
        let b = boxes.entry(id).or_insert([x, y, x + 1, y + 1]);
        b[0] = b[0].min(x);
        b[1] = b[1].min(y);
        b[2] = b[2].max(x + 1);
        b[3] = b[3].max(y + 1);
    }
    boxes
}
fn local_mask(map: &[u32], id: u32, width: usize, rect: Rect) -> Vec<u8> {
    let [x0, y0, x1, y1] = rect;
    let mut out = Vec::with_capacity((x1 - x0) * (y1 - y0));
    for y in y0..y1 {
        for x in x0..x1 {
            out.push(u8::from(map[y * width + x] == id) * 255);
        }
    }
    out
}
fn rasterize(boundaries: &[ObjectBoundary], id: u32, rect: Rect) -> Vec<u8> {
    let [x0, y0, x1, y1] = rect;
    let width = x1 - x0;
    let height = y1 - y0;
    let rings: Vec<_> = boundaries.iter().filter(|b| b.segment_id == id).collect();
    let mut out = vec![0; width * height];
    if rings.is_empty() {
        return out;
    }
    for y in 0..height {
        for x in 0..width {
            if rings
                .iter()
                .filter(|b| {
                    inside(
                        &b.optimized_points,
                        (x + x0) as f32 + 0.5,
                        (y + y0) as f32 + 0.5,
                    )
                })
                .count()
                % 2
                == 1
            {
                out[y * width + x] = 255;
            }
        }
    }
    out
}
fn iou(a: &[u8], b: &[u8]) -> f64 {
    let mut intersection = 0u64;
    let mut union = 0u64;
    for (x, y) in a.iter().zip(b) {
        if *x != 0 && *y != 0 {
            intersection += 1;
        }
        if *x != 0 || *y != 0 {
            union += 1;
        }
    }
    if union == 0 {
        1.0
    } else {
        intersection as f64 / union as f64
    }
}
fn topology_matches(
    boundaries: &[ObjectBoundary],
    id: u32,
    raster: &[u8],
    width: usize,
    height: usize,
) -> bool {
    let original = boundaries.iter().filter(|b| b.segment_id == id);
    let expected = (
        original.clone().count(),
        original.filter(|b| b.is_hole).count(),
    );
    match trace(raster, width, height) {
        Ok(rings) => {
            let actual_holes = rings.iter().filter(|p| area(p) < 0.0).count();
            (rings.len(), actual_holes) == expected
        }
        Err(_) => false,
    }
}
fn hierarchy(boundaries: &mut [ObjectBoundary], start: usize, end: usize) {
    for i in start..end {
        let p = &boundaries[i].original_points;
        let sample = [(p[0][0] + p[1][0]) * 0.5, (p[0][1] + p[1][1]) * 0.5];
        let mut parent = None;
        let mut smallest = f64::INFINITY;
        for j in start..end {
            if i == j {
                continue;
            }
            let candidate = &boundaries[j];
            if candidate.area > boundaries[i].area
                && candidate.area < smallest
                && inside(&candidate.original_points, sample[0], sample[1])
            {
                parent = Some(candidate.boundary_id);
                smallest = candidate.area;
            }
        }
        boundaries[i].parent_id = parent;
    }
    for i in start..end {
        let mut depth = 0;
        let mut parent = boundaries[i].parent_id;
        while let Some(id) = parent {
            depth += 1;
            if depth > end - start {
                break;
            }
            parent = boundaries
                .iter()
                .find(|b| b.boundary_id == id)
                .and_then(|b| b.parent_id);
        }
        boundaries[i].depth = depth as u32;
        boundaries[i].is_hole = depth % 2 == 1;
    }
}
pub fn extract_boundaries(
    rgba: &[u8],
    binary: &[u8],
    soft: &[u8],
    segment_map: &[u32],
    width: u32,
    height: u32,
    config: &BoundaryConfig,
    mut observer: Option<&mut dyn BoundaryObserver>,
) -> Result<BoundaryResult, String> {
    #[cfg(not(target_arch = "wasm32"))]
    let began = std::time::Instant::now();
    let n = (width as usize)
        .checked_mul(height as usize)
        .ok_or("Dimension overflow")?;
    if n == 0
        || n > MAX_PIXELS
        || rgba.len() != n.checked_mul(4).ok_or("Buffer overflow")?
        || binary.len() != n
        || soft.len() != n
        || segment_map.len() != n
    {
        return Err("Invalid boundary input buffers".into());
    }
    if !config.tolerance.is_finite()
        || config.tolerance < 0.0
        || !config.minimum_iou.is_finite()
        || !(0.0..=1.0).contains(&config.minimum_iou)
    {
        return Err("Invalid boundary config".into());
    }
    // Account for the working buffers used by contour extraction, segment
    // crops, edge adjacency and raster validation. The old 24 B/pixel estimate
    // covered only a small part of the peak footprint and could admit inputs
    // that exceeded the configured budget during tracing.
    let estimated_working_bytes = n.checked_mul(64).ok_or("Allocation overflow")?;
    if estimated_working_bytes > config.max_bytes {
        return Err("Boundary memory estimate exceeds limit".into());
    }
    let mut ids = BTreeSet::new();
    for i in 0..n {
        if (binary[i] != 0) != (segment_map[i] != 0) {
            return Err("Segment map differs from object mask".into());
        }
        if segment_map[i] != 0 {
            ids.insert(segment_map[i]);
        }
    }
    let w = width as usize;
    let h = height as usize;
    let boxes = segment_boxes(segment_map, w, h);
    let mut result = BoundaryResult {
        width,
        height,
        boundaries: Vec::new(),
        object_iou: 1.0,
        original_point_count: 0,
        optimized_point_count: 0,
        elapsed_ms: 0.0,
    };
    for (stage, id) in std::iter::once(0).chain(ids.iter().copied()).enumerate() {
        if let Some(o) = observer.as_deref_mut() {
            if !o.progress((stage * 90 / (ids.len() + 1)) as u8) {
                return Err("Boundary extraction cancelled".into());
            }
        }
        let rect = boxes[&id];
        let [x0, y0, x1, y1] = rect;
        let rw = x1 - x0;
        let rh = y1 - y0;
        let local = if id == 0 {
            binary.to_vec()
        } else {
            local_mask(segment_map, id, w, rect)
        };
        let start = result.boundaries.len();
        for mut points in trace(&local, rw, rh)? {
            if id != 0 {
                for p in &mut points {
                    p[0] += x0 as f32;
                    p[1] += y0 as f32;
                }
            }
            let a = area(&points);
            let optimized = simplify(&points, config.tolerance);
            let degenerate = a.abs() < 1.0 || points.len() < 3;
            let self_intersecting = intersects(&points) || intersects(&optimized);
            let duplicate_points = points
                .iter()
                .map(|p| (p[0] as i32, p[1] as i32))
                .collect::<BTreeSet<_>>()
                .len()
                != points.len();
            let boundary_id = result.boundaries.len() as u32;
            result.boundaries.push(ObjectBoundary {
                boundary_id,
                segment_id: id,
                parent_id: None,
                is_hole: false,
                depth: 0,
                area: a.abs(),
                perimeter: perimeter(&points),
                bounding_box: bbox(&points),
                original_point_count: points.len(),
                optimized_point_count: optimized.len(),
                original_points: points,
                optimized_points: optimized,
                degenerate,
                duplicate_points,
                self_intersecting,
            });
        }
        let end = result.boundaries.len();
        hierarchy(&mut result.boundaries, start, end);
    }
    let mut topology_bad = result.boundaries.iter().any(|b| {
        b.self_intersecting
            || b.optimized_points.len() < 3
            || area(&b.optimized_points).signum() != area(&b.original_points).signum()
    });
    let mut object_raster = rasterize(&result.boundaries, 0, [0, 0, w, h]);
    result.object_iou = iou(&object_raster, binary);
    topology_bad |= !topology_matches(&result.boundaries, 0, &object_raster, w, h);
    for id in &ids {
        let rect = boxes[id];
        let raster = rasterize(&result.boundaries, *id, rect);
        let expected = local_mask(segment_map, *id, w, rect);
        if iou(&raster, &expected) < config.minimum_iou
            || !topology_matches(
                &result.boundaries,
                *id,
                &raster,
                rect[2] - rect[0],
                rect[3] - rect[1],
            )
        {
            topology_bad = true;
            break;
        }
    }
    if result.object_iou < config.minimum_iou || topology_bad {
        for b in &mut result.boundaries {
            b.optimized_points = b.original_points.clone();
            b.optimized_point_count = b.original_point_count;
            b.self_intersecting = intersects(&b.original_points);
        }
        object_raster = rasterize(&result.boundaries, 0, [0, 0, w, h]);
        result.object_iou = iou(&object_raster, binary);
    }
    result.original_point_count = result
        .boundaries
        .iter()
        .map(|b| b.original_point_count)
        .sum();
    result.optimized_point_count = result
        .boundaries
        .iter()
        .map(|b| b.optimized_point_count)
        .sum();
    #[cfg(not(target_arch = "wasm32"))]
    {
        result.elapsed_ms = began.elapsed().as_secs_f64() * 1000.0;
    }
    if let Some(o) = observer.as_deref_mut() {
        if !o.progress(100) {
            return Err("Boundary extraction cancelled".into());
        }
    }
    Ok(result)
}
pub fn svg(result: &BoundaryResult, segments: bool) -> String {
    let paths = result
        .boundaries
        .iter()
        .filter(|b| segments || b.segment_id == 0)
        .map(|b| {
            let mut path = String::new();
            for (i, p) in b.optimized_points.iter().enumerate() {
                path.push_str(&format!(
                    "{}{} {}",
                    if i == 0 { "M" } else { " L" },
                    p[0],
                    p[1]
                ));
            }
            path.push('Z');
            path
        })
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\"><path d=\"{}\" fill=\"#54d8c4\" fill-rule=\"evenodd\"/></svg>",
        result.width, result.height, paths
    )
}
fn toward(p: [f32; 2], neighbor: [f32; 2]) -> [f32; 2] {
    let dx = neighbor[0] - p[0];
    let dy = neighbor[1] - p[1];
    let distance = (dx * dx + dy * dy).sqrt();
    let t = if distance == 0.0 {
        0.0
    } else {
        (1.0 / distance).min(0.5)
    };
    [p[0] + dx * t, p[1] + dy * t]
}
fn bezier_sample(points: &[[f32; 2]]) -> Vec<[f32; 2]> {
    let mut out = Vec::with_capacity(points.len() * 8);
    for i in 0..points.len() {
        let previous = points[(i + points.len() - 1) % points.len()];
        let control = points[i];
        let next = points[(i + 1) % points.len()];
        let a = toward(control, previous);
        let b = toward(control, next);
        for step in 0..8 {
            let t = step as f32 / 8.0;
            let u = 1.0 - t;
            out.push([
                u * u * a[0] + 2.0 * u * t * control[0] + t * t * b[0],
                u * u * a[1] + 2.0 * u * t * control[1] + t * t * b[1],
            ]);
        }
    }
    out
}
/// Returns a smoothed SVG only when raster IoU and contour topology still pass.
pub fn bezier_svg(
    result: &BoundaryResult,
    binary: &[u8],
    segment_map: &[u32],
    minimum_iou: f64,
) -> Option<String> {
    let w = result.width as usize;
    let h = result.height as usize;
    if binary.len() != w * h || segment_map.len() != w * h || !(0.0..=1.0).contains(&minimum_iou) {
        return None;
    }
    let mut candidate = result.clone();
    for b in &mut candidate.boundaries {
        if b.optimized_points.len() < 3 {
            return None;
        }
        b.optimized_points = bezier_sample(&b.optimized_points);
        if intersects(&b.optimized_points)
            || area(&b.optimized_points).signum() != area(&b.original_points).signum()
        {
            return None;
        }
    }
    let ids: BTreeSet<u32> = std::iter::once(0)
        .chain(candidate.boundaries.iter().map(|b| b.segment_id))
        .collect();
    let boxes = segment_boxes(segment_map, w, h);
    for id in ids {
        let rect = *boxes.get(&id)?;
        let raster = rasterize(&candidate.boundaries, id, rect);
        let expected: Vec<u8> = if id == 0 {
            binary.to_vec()
        } else {
            local_mask(segment_map, id, w, rect)
        };
        if iou(&raster, &expected) < minimum_iou
            || !topology_matches(
                &candidate.boundaries,
                id,
                &raster,
                rect[2] - rect[0],
                rect[3] - rect[1],
            )
        {
            return None;
        }
    }
    let paths = result
        .boundaries
        .iter()
        .filter(|b| b.segment_id == 0)
        .map(|ring| {
            let p = &ring.optimized_points;
            let first = toward(p[0], p[p.len() - 1]);
            let mut d = format!("M{} {}", first[0], first[1]);
            for i in 0..p.len() {
                let exit = toward(p[i], p[(i + 1) % p.len()]);
                d.push_str(&format!(
                    " Q{} {} {} {}",
                    p[i][0], p[i][1], exit[0], exit[1]
                ));
                if i + 1 < p.len() {
                    let entry = toward(p[i + 1], p[i]);
                    d.push_str(&format!(" L{} {}", entry[0], entry[1]));
                }
            }
            d.push('Z');
            d
        })
        .collect::<Vec<_>>()
        .join(" ");
    Some(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\"><path d=\"{}\" fill=\"#54d8c4\" fill-rule=\"evenodd\"/></svg>",
        w, h, paths
    ))
}
pub fn normalized_json(result: &BoundaryResult) -> Result<String, String> {
    let mut copy = result.clone();
    let width = copy.width as f32;
    let height = copy.height as f32;
    if width == 0.0 || height == 0.0 {
        return Err("Empty boundary dimensions".into());
    }
    for b in &mut copy.boundaries {
        for points in [&mut b.original_points, &mut b.optimized_points] {
            for p in points {
                p[0] /= width;
                p[1] /= height;
            }
        }
        b.bounding_box[0] /= width;
        b.bounding_box[2] /= width;
        b.bounding_box[1] /= height;
        b.bounding_box[3] /= height;
    }
    serde_json::to_string(
        &serde_json::json!({"coordinate_space":"normalized","pixel_metrics":true,"result":copy}),
    )
    .map_err(|e| e.to_string())
}
pub fn preview_rgba(result: &BoundaryResult, mode: u8) -> Vec<u8> {
    let w = result.width as usize;
    let h = result.height as usize;
    let mut out = vec![0; w * h * 4];
    for b in &result.boundaries {
        if mode == 0 && b.segment_id != 0
            || mode == 1 && (!b.is_hole || b.segment_id != 0)
            || mode == 2 && b.segment_id == 0
        {
            continue;
        }
        let color = if b.segment_id == 0 {
            if b.is_hole {
                [255, 170, 40, 255]
            } else {
                [70, 220, 190, 255]
            }
        } else {
            let hash = b.segment_id.wrapping_mul(2654435761);
            [(hash >> 16) as u8, (hash >> 8) as u8, hash as u8, 255]
        };
        for p in &b.original_points {
            let x = p[0] as usize;
            let y = p[1] as usize;
            if x < w && y < h {
                out[(y * w + x) * 4..(y * w + x) * 4 + 4].copy_from_slice(&color);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(
        w: usize,
        h: usize,
        fill: impl Fn(usize, usize) -> u32,
    ) -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u32>) {
        let mut ids = Vec::new();
        for y in 0..h {
            for x in 0..w {
                ids.push(fill(x, y));
            }
        }
        let binary = ids.iter().map(|v| if *v == 0 { 0 } else { 255 }).collect();
        (vec![255; w * h * 4], binary, vec![255; w * h], ids)
    }
    #[test]
    fn disconnected_and_nested() {
        let (rgba, binary, soft, ids) = fixture(32, 32, |x, y| {
            if (2..28).contains(&x)
                && (2..28).contains(&y)
                && !((6..24).contains(&x)
                    && (6..24).contains(&y)
                    && !((10..20).contains(&x) && (10..20).contains(&y)))
            {
                1
            } else if (29..31).contains(&x) && (29..31).contains(&y) {
                2
            } else {
                0
            }
        });
        let r = extract_boundaries(
            &rgba,
            &binary,
            &soft,
            &ids,
            32,
            32,
            &BoundaryConfig::default(),
            None,
        )
        .unwrap();
        assert!(r.object_iou >= 0.99);
        assert!(
            r.boundaries
                .iter()
                .any(|b| b.segment_id == 0 && b.depth == 2)
        );
        assert!(r.boundaries.iter().any(|b| b.segment_id == 0 && b.is_hole));
        assert!(r.boundaries.iter().any(|b| b.segment_id == 2));
    }
    #[test]
    fn thin_and_accuracy_fallback() {
        let (rgba, binary, soft, ids) =
            fixture(32, 32, |x, y| if x == 16 || y == 16 { 1 } else { 0 });
        let r = extract_boundaries(
            &rgba,
            &binary,
            &soft,
            &ids,
            32,
            32,
            &BoundaryConfig {
                tolerance: 8.0,
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert!(r.object_iou >= 0.99);
        assert_eq!(
            r.boundaries[0].optimized_point_count,
            r.boundaries[0].original_point_count
        );
    }
    #[test]
    fn invalid_and_empty() {
        assert!(
            extract_boundaries(&[], &[], &[], &[], 2, 2, &BoundaryConfig::default(), None).is_err()
        );
        let (r, b, s, m) = fixture(4, 4, |_, _| 0);
        let result =
            extract_boundaries(&r, &b, &s, &m, 4, 4, &BoundaryConfig::default(), None).unwrap();
        assert!(result.boundaries.is_empty());
    }
    #[test]
    fn browser_shape() {
        let (r, b, s, m) = fixture(32, 32, |x, y| {
            if (2..22).contains(&x)
                && (2..22).contains(&y)
                && !((8..14).contains(&x) && (8..14).contains(&y))
            {
                1
            } else if (25..29).contains(&x) && (25..29).contains(&y) {
                2
            } else {
                0
            }
        });
        let result =
            extract_boundaries(&r, &b, &s, &m, 32, 32, &BoundaryConfig::default(), None).unwrap();
        assert!(result.object_iou >= 0.99);
    }
    #[test]
    fn diagonal_touch() {
        let (r, b, s, m) = fixture(4, 4, |x, y| {
            if (x == 1 && y == 1) || (x == 2 && y == 2) {
                1
            } else {
                0
            }
        });
        let result =
            extract_boundaries(&r, &b, &s, &m, 4, 4, &BoundaryConfig::default(), None).unwrap();
        assert_eq!(result.object_iou, 1.0);
    }
    #[test]
    fn irregular_color_independence_and_limits() {
        let (mut r, b, s, m) = fixture(32, 32, |x, y| {
            if (2..30).contains(&x) && (2..30).contains(&y) && ((x * 7 + y * 11) % 13 < 8) {
                1
            } else {
                0
            }
        });
        for (i, pixel) in r.chunks_exact_mut(4).enumerate() {
            pixel[0] = (i % 256) as u8;
            pixel[1] = (i / 7 % 256) as u8;
            pixel[3] = if b[i] != 0 { 128 } else { 0 };
        }
        let result =
            extract_boundaries(&r, &b, &s, &m, 32, 32, &BoundaryConfig::default(), None).unwrap();
        assert!(result.object_iou >= 0.99);
        assert!(result.boundaries.iter().all(|ring| ring.segment_id <= 1));
        assert!(
            extract_boundaries(
                &r,
                &b,
                &s,
                &m,
                32,
                32,
                &BoundaryConfig {
                    max_bytes: 1,
                    ..Default::default()
                },
                None
            )
            .is_err()
        );
    }
    struct Stop;
    impl BoundaryObserver for Stop {
        fn progress(&mut self, _: u8) -> bool {
            false
        }
    }
    #[test]
    fn cancellation_and_normalized() {
        let (r, b, s, m) = fixture(8, 8, |x, y| {
            if (2..6).contains(&x) && (2..6).contains(&y) {
                1
            } else {
                0
            }
        });
        assert!(
            extract_boundaries(
                &r,
                &b,
                &s,
                &m,
                8,
                8,
                &BoundaryConfig::default(),
                Some(&mut Stop)
            )
            .is_err()
        );
        let result =
            extract_boundaries(&r, &b, &s, &m, 8, 8, &BoundaryConfig::default(), None).unwrap();
        let json = normalized_json(&result).unwrap();
        assert!(json.contains("normalized"));
    }
    #[test]
    fn bezier_is_accuracy_guarded() {
        let (r, b, s, m) = fixture(64, 64, |x, y| {
            if (8..56).contains(&x) && (8..56).contains(&y) {
                1
            } else {
                0
            }
        });
        let result =
            extract_boundaries(&r, &b, &s, &m, 64, 64, &BoundaryConfig::default(), None).unwrap();
        let smoothed = bezier_svg(&result, &b, &m, 0.99).unwrap();
        assert!(smoothed.contains(" Q"));
        assert!(bezier_svg(&result, &vec![0; 64 * 64], &m, 1.0).is_none());
    }
}
