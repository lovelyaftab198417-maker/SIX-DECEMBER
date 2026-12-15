use object_engine_core::{ObjectMesh, object_uv::ObjectUvResult};

#[derive(Default, serde::Serialize)]
pub struct SeamStats {
    pub compared_pairs: u64,
    pub blended_pairs: u64,
    pub rgb_delta_before: u64,
    pub rgb_delta_after: u64,
}

// Only reconcile interior edge samples from different cameras. Triangle corners
// can belong to many charts and must not depend on edge traversal order.
pub fn reconcile(mesh: &ObjectMesh, result: &mut ObjectUvResult, tile: usize) -> SeamStats {
    let mut stats = SeamStats::default();
    let mut edges = Vec::with_capacity(mesh.faces.len() * 3);
    for (face, indices) in mesh.faces.iter().enumerate() {
        if result.islands[face].source_view_id.is_none() {
            continue;
        }
        for k in 0..3 {
            let (a, b) = (indices[k], indices[(k + 1) % 3]);
            edges.push((a.min(b), a.max(b), (face * 3 + k) as u32));
        }
    }
    edges.sort_unstable();
    let width = result.report.atlas_size[0] as usize;
    let span = tile - 2;
    let offset = |edge: usize, t: usize| {
        let (face, k) = (edge / 3, edge % 3);
        let [col, row] = result.islands[face].tile_xy;
        let indices = mesh.faces[face];
        let t = if indices[k] < indices[(k + 1) % 3] {
            t
        } else {
            span - t
        };
        let (x, y) = match k {
            0 => (t, 0),
            1 => (span - t, t),
            _ => (0, span - t),
        };
        ((row as usize * tile + 1 + y) * width + col as usize * tile + 1 + x) * 4
    };
    for pair in edges.windows(2) {
        let [(a, b, left), (c, d, right)] = pair else {
            unreachable!()
        };
        if (a, b) != (c, d) {
            continue;
        }
        let (left, right) = (*left as usize, *right as usize);
        if result.islands[left / 3].source_view_id == result.islands[right / 3].source_view_id {
            continue;
        }
        for t in 1..span {
            let (i, j) = (offset(left, t), offset(right, t));
            let pixels = &mut result.atlas_rgba;
            if pixels[i + 3] != 255 || pixels[j + 3] != 255 {
                continue;
            }
            let delta = |p: &[u8]| {
                (0..3)
                    .map(|k| p[i + k].abs_diff(p[j + k]) as u64)
                    .sum::<u64>()
            };
            let before = delta(pixels);
            stats.compared_pairs += 1;
            stats.rgb_delta_before += before;
            // Leave strong color transitions intact. Bound the correction to 8 levels per channel.
            if before > 0 && (0..3).all(|k| pixels[i + k].abs_diff(pixels[j + k]) <= 32) {
                for k in 0..3 {
                    let (x, y) = (pixels[i + k] as u16, pixels[j + k] as u16);
                    pixels[i + k] = ((3 * x + y + 2) / 4) as u8;
                    pixels[j + k] = ((3 * y + x + 2) / 4) as u8;
                }
                if delta(pixels) < before {
                    stats.blended_pairs += 1;
                }
            }
            stats.rgb_delta_after += delta(pixels);
        }
    }
    stats
}
