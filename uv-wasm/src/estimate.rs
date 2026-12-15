//! Optional second atlas. Only missing triangles receive estimated color.
//! Propagation follows mesh edges; spatially close, disconnected parts never mix.
use object_engine_core::{ObjectMesh, object_uv::ObjectUvResult};
pub const HOPS: usize = 12;

#[derive(Default, Clone, Copy)]
struct Sum {
    rgb: [u64; 3],
    count: u64,
}
impl Sum {
    fn add(&mut self, p: &[u8]) {
        for (d, &c) in self.rgb.iter_mut().zip(p) {
            *d += c as u64;
        }
        self.count += 1;
    }
    fn color(&self) -> Option<[u8; 3]> {
        (self.count > 0).then(|| self.rgb.map(|c| ((c + self.count / 2) / self.count) as u8))
    }
}

fn diffuse(colors: &mut [Option<[u8; 3]>], faces: &[[u32; 3]], sums: &mut [Sum]) {
    for _ in 0..HOPS {
        sums.fill(Sum::default());
        for face in faces {
            for &i in face {
                if colors[i as usize].is_some() {
                    continue;
                }
                for &j in face {
                    if let Some(color) = colors[j as usize] {
                        sums[i as usize].add(&color);
                    }
                }
            }
        }
        let mut changed = false;
        for (color, sum) in colors.iter_mut().zip(sums.iter()) {
            if color.is_none() && sum.count > 0 {
                *color = sum.color();
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

// Called only after the evidence atlas is encoded. Never change the island flags.
pub fn fill(mesh: &ObjectMesh, out: &mut ObjectUvResult, tile: usize) -> usize {
    let width = out.report.atlas_size[0] as usize;
    let span = tile - 2;
    let mut sums = vec![Sum::default(); mesh.vertices.len()];
    let mut missing = Vec::new();
    for (face, island) in mesh.faces.iter().zip(&out.islands) {
        if island.source_view_id.is_none() {
            missing.push(*face);
            continue;
        }
        let [col, row] = island.tile_xy.map(|n| n as usize);
        let start = (row * tile + 1) * width + col * tile + 1;
        for (&i, o) in face.iter().zip([start, start + span, start + span * width]) {
            sums[i as usize].add(&out.atlas_rgba[4 * o..4 * o + 3]);
        }
    }
    let mut colors: Vec<_> = sums.iter().map(Sum::color).collect();
    diffuse(&mut colors, &missing, &mut sums);
    let mut count = 0;
    for (face, island) in mesh.faces.iter().zip(&out.islands) {
        if island.source_view_id.is_some() {
            continue;
        }
        let [Some(a), Some(b), Some(c)] = face.map(|i| colors[i as usize]) else {
            continue;
        };
        let [col, row] = island.tile_xy.map(|n| n as usize);
        for y in 0..tile {
            for x in 0..tile {
                let u = x.saturating_sub(1);
                let v = y.saturating_sub(1);
                let den = span.max(u + v);
                let offset = ((row * tile + y) * width + col * tile + x) * 4;
                for i in 0..3 {
                    out.atlas_rgba[offset + i] = ((a[i] as usize * (den - u - v)
                        + b[i] as usize * u
                        + c[i] as usize * v
                        + den / 2)
                        / den) as u8;
                }
                out.atlas_rgba[offset + 3] = 255;
            }
        }
        count += 1;
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_and_component_local() {
        let mut colors = vec![None; 40];
        colors[0] = Some([80, 40, 0]);
        let mut faces: Vec<_> = (0..16).map(|i| [2 * i, 2 * i + 1, 2 * i + 2]).collect();
        faces.push([36, 37, 38]);
        diffuse(&mut colors, &faces, &mut vec![Sum::default(); 40]);
        assert_eq!(colors[2 * HOPS], colors[0]);
        assert_eq!(colors[2 * HOPS + 1], None);
        assert_eq!(colors[36], None);
    }
}
