//! Recheck uncovered charts at continuous image coordinates. Unlike a sampled
//! depth map, the occlusion test and the texture sample use the same ray.
use object_engine_core::{
    ObjectMesh,
    object_uv::{ObjectTextureView, ObjectUvResult, TextureEvidence},
};

type Point = [f64; 3];
const END: u32 = u32::MAX;
const GRID: usize = 256;

fn dot(a: [f32; 3], b: [f32; 3]) -> f64 {
    (0..3).map(|i| a[i] as f64 * b[i] as f64).sum()
}
fn project(p: [f32; 3], v: &ObjectTextureView<'_>) -> Point {
    let c = v.projection;
    let norm = |a, r: [f32; 2]| (dot(p, a) - r[0] as f64) / (r[1] as f64 - r[0] as f64);
    [
        norm(c.horizontal, c.horizontal_range),
        1. - norm(c.vertical, c.vertical_range),
        dot(p, c.outward),
    ]
}
fn facing([a, b, c]: [[f32; 3]; 3], axis: [f32; 3]) -> f64 {
    let u: Point = std::array::from_fn(|i| b[i] as f64 - a[i] as f64);
    let v: Point = std::array::from_fn(|i| c[i] as f64 - a[i] as f64);
    let n = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ];
    let length = n.iter().map(|x| x * x).sum::<f64>().sqrt();
    (0..3).map(|i| n[i] * axis[i] as f64).sum::<f64>() / length
}
fn cell(x: f64) -> usize {
    ((x * GRID as f64) as usize).min(GRID - 1)
}

struct Ray {
    point: Point,
    next: u32,
    face: usize,
    blocked: bool,
}

// Triangles on either side of the mesh can occlude. Never increase the
// visibility tolerance to compensate for a discontinuity in the depth map.
fn occlude(id: usize, [a, b, c]: [Point; 3], heads: &[u32], rays: &mut [Ray]) {
    let ux = b[0] - a[0];
    let uy = b[1] - a[1];
    let vx = c[0] - a[0];
    let vy = c[1] - a[1];
    let det = ux * vy - uy * vx;
    if det == 0. {
        return;
    }
    let range = |i: usize| cell(a[i].min(b[i]).min(c[i]))..=cell(a[i].max(b[i]).max(c[i]));
    for y in range(1) {
        for x in range(0) {
            let mut index = heads[y * GRID + x];
            while index != END {
                let ray = &mut rays[index as usize];
                index = ray.next;
                if ray.blocked || ray.face == id {
                    continue;
                }
                let [px, py, z] = ray.point;
                let u = ((px - a[0]) * vy - (py - a[1]) * vx) / det;
                let v = (ux * (py - a[1]) - uy * (px - a[0])) / det;
                if u >= -1e-10 && v >= -1e-10 && u + v <= 1. + 1e-10 {
                    let front = a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]);
                    ray.blocked = front > z + 1e-10 * z.abs().max(1.);
                }
            }
        }
    }
}

fn sample(p: Point, v: &ObjectTextureView<'_>) -> Option<[u8; 3]> {
    if !(0.0..=1.0).contains(&p[0]) || !(0.0..=1.0).contains(&p[1]) {
        return None;
    }
    let x = (p[0] * (v.width - 1) as f64).round() as usize;
    let y = (p[1] * (v.height - 1) as f64).round() as usize;
    let i = (y * v.width as usize + x) * 4;
    (v.rgba[i + 3] > 0).then(|| [v.rgba[i], v.rgba[i + 1], v.rgba[i + 2]])
}

#[derive(Default, serde::Serialize)]
pub struct Coverage {
    pub initial_unobserved: usize,
    pub recovered: usize,
    pub no_facing_view: usize,
    pub outside_or_masked: usize,
    pub occluded_or_partial: usize,
}

pub fn recover(
    mesh: &ObjectMesh,
    views: &[ObjectTextureView<'_>],
    out: &mut ObjectUvResult,
    tile: usize,
) -> Coverage {
    let missing: Vec<_> = out
        .islands
        .iter()
        .enumerate()
        .filter(|(_, i)| i.source_view_id.is_none())
        .map(|(i, _)| i)
        .collect();
    let mut stats = Coverage {
        initial_unobserved: missing.len(),
        ..Default::default()
    };
    let width = out.report.atlas_size[0] as usize;
    // Limit working memory independently of the input camera resolution.
    for batch in missing.chunks(100_000) {
        let mut scores = vec![0.05; batch.len()];
        let mut reason = vec![0u8; batch.len()];
        for view in views {
            let mut heads = vec![END; GRID * GRID];
            let mut rays = Vec::new();
            let mut candidates = Vec::new();
            for (k, &id) in batch.iter().enumerate() {
                let triangle = mesh.faces[id].map(|i| mesh.vertices[i as usize]);
                let score = facing(triangle, view.projection.outward);
                if !score.is_finite() || score <= scores[k] {
                    continue;
                }
                reason[k] = reason[k].max(1);
                let p = triangle.map(|a| project(a, view));
                let center: Point = std::array::from_fn(|i| (p[0][i] + p[1][i] + p[2][i]) / 3.);
                let points = [center, p[0], p[1], p[2]]
                    .map(|q| std::array::from_fn(|i| (q[i] + center[i]) * 0.5));
                let [Some(mid), Some(a), Some(b), Some(c)] = points.map(|q| sample(q, view)) else {
                    continue;
                };
                reason[k] = 2;
                candidates.push((k, score, [mid, a, b, c]));
                for point in points {
                    let slot = cell(point[1]) * GRID + cell(point[0]);
                    let next = heads[slot];
                    heads[slot] = rays.len() as u32;
                    rays.push(Ray {
                        point,
                        next,
                        face: id,
                        blocked: false,
                    });
                }
            }
            if rays.is_empty() {
                continue;
            }
            let vertices: Vec<_> = mesh.vertices.iter().map(|&v| project(v, view)).collect();
            for (id, f) in mesh.faces.iter().enumerate() {
                occlude(id, f.map(|i| vertices[i as usize]), &heads, &mut rays);
            }
            for ((k, score, colors), group) in candidates.into_iter().zip(rays.chunks_exact(4)) {
                if group.iter().any(|r| r.blocked) {
                    continue;
                }
                let island = &mut out.islands[batch[k]];
                scores[k] = score;
                island.source_view_id = Some(view.id.into());
                island.texture_evidence = TextureEvidence::Projected;
                let [col, row] = island.tile_xy.map(|n| n as usize);
                // Extend the four confirmed interior samples over this chart only.
                let rgb: [u8; 3] = std::array::from_fn(|i| {
                    ((colors.iter().map(|c| c[i] as u16).sum::<u16>() + 2) / 4) as u8
                });
                for y in 0..tile {
                    let start = ((row * tile + y) * width + col * tile) * 4;
                    for pixel in out.atlas_rgba[start..start + tile * 4].chunks_exact_mut(4) {
                        pixel[..3].copy_from_slice(&rgb);
                        pixel[3] = 255;
                    }
                }
            }
        }
        for (k, &id) in batch.iter().enumerate() {
            if out.islands[id].source_view_id.is_some() {
                stats.recovered += 1;
            } else {
                match reason[k] {
                    0 => stats.no_facing_view += 1,
                    1 => stats.outside_or_masked += 1,
                    _ => stats.occluded_or_partial += 1,
                }
            }
        }
    }
    out.report.projected_faces += stats.recovered;
    out.report.unobserved_faces -= stats.recovered;
    out.report.limitations.push("Raster texel counts describe the initial pass. Recovered charts use four unoccluded interior samples from one camera.".into());
    stats
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_closer_triangles_cover_the_query() {
        let mut heads = vec![END; GRID * GRID];
        heads[cell(0.25) * GRID + cell(0.25)] = 0;
        let mut rays = [Ray {
            point: [0.25, 0.25, 0.5],
            next: END,
            face: 1,
            blocked: false,
        }];
        let tri = |z| [[0., 0., z], [1., 0., z], [0., 1., z]];
        occlude(1, tri(0.9), &heads, &mut rays);
        occlude(0, tri(0.49), &heads, &mut rays);
        assert!(!rays[0].blocked);
        occlude(0, tri(0.50001), &heads, &mut rays);
        assert!(rays[0].blocked);
    }
}
