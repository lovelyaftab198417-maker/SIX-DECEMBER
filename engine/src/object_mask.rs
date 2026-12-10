//! Category-independent RGBA8 to single-channel object masks.
use std::collections::VecDeque;

pub const MAX_PIXELS: usize = 8_000_000; // browser workbench pixel ceiling

#[derive(Clone, Copy, Debug, Default)]
pub struct MaskOptions {
    pub alpha_threshold: Option<u8>,
    pub noise_area: Option<usize>,
    pub erode: bool,
    pub dilate: bool,
    pub open: bool,
    pub close: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MaskStatus {
    Ready,
    SegmentationRequired,
    Empty,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MaskBounds {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
}

#[derive(Debug)]
pub struct ObjectMask {
    pub width: usize,
    pub height: usize,
    pub soft: Vec<u8>,
    pub binary: Vec<u8>,
    pub bounds: Option<MaskBounds>,
    pub foreground: usize,
    pub background: usize,
    pub regions: usize,
    pub status: MaskStatus,
}

pub fn validate_rgba(rgba: &[u8], width: usize, height: usize) -> Result<usize, String> {
    let pixels = width
        .checked_mul(height)
        .ok_or("Image dimensions overflow")?;
    if pixels == 0
        || pixels > MAX_PIXELS
        || rgba.len() != pixels.checked_mul(4).ok_or("RGBA length overflow")?
    {
        return Err("Invalid image dimensions or RGBA8 buffer length".into());
    }
    Ok(pixels)
}

fn morph(source: &[u8], width: usize, height: usize, erosion: bool) -> Vec<u8> {
    let mut output = vec![0; source.len()];
    for y in 0..height {
        for x in 0..width {
            let mut value = erosion;
            for dy in -1isize..=1 {
                for dx in -1isize..=1 {
                    let xx = x as isize + dx;
                    let yy = y as isize + dy;
                    let filled = xx >= 0
                        && yy >= 0
                        && xx < width as isize
                        && yy < height as isize
                        && source[yy as usize * width + xx as usize] != 0;
                    if erosion {
                        value &= filled;
                    } else {
                        value |= filled;
                    }
                }
            }
            output[y * width + x] = if value { 255 } else { 0 };
        }
    }
    output
}

fn components(mask: &mut [u8], width: usize, height: usize, min_area: usize) -> usize {
    let min_area = min_area.max(1);
    if min_area > mask.len() {
        mask.fill(0);
        return 0;
    }
    let mut seen = vec![false; mask.len()];
    let mut regions = 0;
    for start in 0..mask.len() {
        if mask[start] == 0 || seen[start] {
            continue;
        }
        let mut queue = VecDeque::from([start]);
        let mut cells = Vec::new();
        let mut area = 0;
        seen[start] = true;
        while let Some(index) = queue.pop_front() {
            area += 1;
            if area < min_area {
                cells.push(index);
            } else if area == min_area {
                cells = Vec::new();
            }
            let x = index % width;
            let y = index / width;
            for next in [
                x.checked_sub(1).map(|v| y * width + v),
                (x + 1 < width).then_some(index + 1),
                y.checked_sub(1).map(|v| v * width + x),
                (y + 1 < height).then_some(index + width),
            ]
            .into_iter()
            .flatten()
            {
                if mask[next] != 0 && !seen[next] {
                    seen[next] = true;
                    queue.push_back(next);
                }
            }
        }
        if area < min_area {
            for index in cells {
                mask[index] = 0;
            }
        } else {
            regions += 1;
        }
    }
    regions
}

pub fn process_rgba(
    rgba: &[u8],
    width: usize,
    height: usize,
    options: MaskOptions,
) -> Result<ObjectMask, String> {
    let pixels = validate_rgba(rgba, width, height)?;
    let soft: Vec<u8> = rgba.chunks_exact(4).map(|pixel| pixel[3]).collect();
    if soft.iter().all(|alpha| *alpha == 255) {
        return Ok(ObjectMask {
            width,
            height,
            soft,
            binary: vec![0; pixels],
            bounds: None,
            foreground: 0,
            background: pixels,
            regions: 0,
            status: MaskStatus::SegmentationRequired,
        });
    }
    let threshold = options.alpha_threshold.unwrap_or(128);
    let mut binary: Vec<u8> = soft
        .iter()
        .map(|alpha| {
            if *alpha >= threshold && *alpha > 0 {
                255
            } else {
                0
            }
        })
        .collect();
    if options.erode {
        binary = morph(&binary, width, height, true);
    }
    if options.dilate {
        binary = morph(&binary, width, height, false);
    }
    if options.open {
        binary = morph(&morph(&binary, width, height, true), width, height, false);
    }
    if options.close {
        binary = morph(&morph(&binary, width, height, false), width, height, true);
    }
    let regions = components(
        &mut binary,
        width,
        height,
        options.noise_area.unwrap_or(1).max(1),
    );
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0;
    let mut max_y = 0;
    let mut foreground = 0;
    for (index, pixel) in binary.iter().enumerate() {
        if *pixel != 0 {
            let x = index % width;
            let y = index / width;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
            foreground += 1;
        }
    }
    let bounds = (foreground > 0).then(|| MaskBounds {
        x: min_x,
        y: min_y,
        width: max_x - min_x + 1,
        height: max_y - min_y + 1,
    });
    Ok(ObjectMask {
        width,
        height,
        soft,
        binary,
        bounds,
        foreground,
        background: pixels - foreground,
        regions,
        status: if foreground == 0 {
            MaskStatus::Empty
        } else {
            MaskStatus::Ready
        },
    })
}

pub fn grayscale_png(mask: &[u8], width: usize, height: usize) -> Result<Vec<u8>, String> {
    if width.checked_mul(height) != Some(mask.len()) || mask.is_empty() || mask.len() > MAX_PIXELS {
        return Err("Invalid mask dimensions".into());
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, width as u32, height as u32);
    encoder.set_color(png::ColorType::Grayscale);
    encoder.set_depth(png::BitDepth::Eight);
    {
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(mask).map_err(|e| e.to_string())?;
    }
    Ok(output)
}

pub fn correct_mask(
    mask: &mut ObjectMask,
    x: usize,
    y: usize,
    radius: usize,
    foreground: bool,
) -> Result<(), String> {
    if x >= mask.width || y >= mask.height || radius > 256 {
        return Err("Correction point or radius is out of range".into());
    }
    let radius2 = radius * radius;
    for yy in y.saturating_sub(radius)..=(y + radius).min(mask.height - 1) {
        for xx in x.saturating_sub(radius)..=(x + radius).min(mask.width - 1) {
            if xx.abs_diff(x).pow(2) + yy.abs_diff(y).pow(2) <= radius2 {
                let index = yy * mask.width + xx;
                let value = if foreground { 255 } else { 0 };
                mask.binary[index] = value;
                mask.soft[index] = value;
            }
        }
    }
    update_stats(mask);
    Ok(())
}

fn update_stats(mask: &mut ObjectMask) {
    mask.regions = components(&mut mask.binary, mask.width, mask.height, 1);
    mask.foreground = mask.binary.iter().filter(|value| **value != 0).count();
    mask.background = mask.binary.len() - mask.foreground;
    mask.status = if mask.foreground == 0 {
        MaskStatus::Empty
    } else {
        MaskStatus::Ready
    };
    let mut min_x = mask.width;
    let mut min_y = mask.height;
    let mut max_x = 0;
    let mut max_y = 0;
    for (i, value) in mask.binary.iter().enumerate() {
        if *value != 0 {
            let x = i % mask.width;
            let y = i / mask.width;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }
    mask.bounds = (mask.foreground > 0).then(|| MaskBounds {
        x: min_x,
        y: min_y,
        width: max_x - min_x + 1,
        height: max_y - min_y + 1,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rgba(width: usize, height: usize, alphas: &[u8]) -> Vec<u8> {
        assert_eq!(width * height, alphas.len());
        alphas.iter().flat_map(|a| [10, 20, 30, *a]).collect()
    }
    #[test]
    fn transparent_and_partial_edges() {
        let mut a = vec![0; 64];
        a[3 * 8 + 3] = 127;
        a[3 * 8 + 4] = 128;
        a[4 * 8 + 4] = 200;
        let m = process_rgba(&rgba(8, 8, &a), 8, 8, MaskOptions::default()).unwrap();
        assert_eq!(m.soft, a);
        assert_eq!(m.foreground, 2);
        assert_eq!(m.binary[27], 0);
        assert_eq!(m.binary[28], 255);
        let p = grayscale_png(&m.soft, 8, 8).unwrap();
        assert_eq!(&p[..8], b"\x89PNG\r\n\x1a\n");
        let decoder = png::Decoder::new(std::io::Cursor::new(p));
        let mut reader = decoder.read_info().unwrap();
        let mut decoded = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut decoded).unwrap();
        assert_eq!(info.color_type, png::ColorType::Grayscale);
        assert_eq!(&decoded[..info.buffer_size()], a.as_slice());
        let m2 = process_rgba(
            &rgba(8, 8, &a),
            8,
            8,
            MaskOptions {
                alpha_threshold: Some(100),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(m2.foreground, 3);
    }
    #[test]
    fn opaque_empty_and_invalid() {
        assert_eq!(
            process_rgba(&rgba(8, 8, &vec![255; 64]), 8, 8, MaskOptions::default())
                .unwrap()
                .status,
            MaskStatus::SegmentationRequired
        );
        assert_eq!(
            process_rgba(&rgba(8, 8, &vec![0; 64]), 8, 8, MaskOptions::default())
                .unwrap()
                .status,
            MaskStatus::Empty
        );
        assert!(process_rgba(&[0; 3], 8, 8, MaskOptions::default()).is_err());
        assert!(process_rgba(&[], usize::MAX, 2, MaskOptions::default()).is_err());
    }
    #[test]
    fn regions_holes_and_opt_in_noise() {
        let mut a = vec![0; 100];
        for y in 1..5 {
            for x in 1..5 {
                a[y * 10 + x] = 255;
            }
        }
        a[2 * 10 + 2] = 0;
        a[8 * 10 + 8] = 255;
        let m = process_rgba(&rgba(10, 10, &a), 10, 10, MaskOptions::default()).unwrap();
        assert_eq!(m.regions, 2);
        assert_eq!(m.binary[22], 0);
        assert_eq!(m.foreground, 16);
        let m2 = process_rgba(
            &rgba(10, 10, &a),
            10,
            10,
            MaskOptions {
                noise_area: Some(2),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(m2.regions, 1);
        assert_eq!(m2.binary[88], 0);
        let all_removed = process_rgba(
            &rgba(10, 10, &a),
            10,
            10,
            MaskOptions {
                noise_area: Some(101),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(all_removed.status, MaskStatus::Empty);
        assert_eq!(all_removed.foreground, 0);
    }
    #[test]
    fn manual_correction() {
        let mut m = process_rgba(&rgba(8, 8, &vec![0; 64]), 8, 8, MaskOptions::default()).unwrap();
        correct_mask(&mut m, 3, 3, 0, true).unwrap();
        assert_eq!(m.foreground, 1);
        assert_eq!(m.soft[3 * 8 + 3], 255);
        correct_mask(&mut m, 3, 3, 0, false).unwrap();
        assert_eq!(m.status, MaskStatus::Empty);
        assert_eq!(m.soft[3 * 8 + 3], 0);
    }
    #[test]
    fn morphology_is_opt_in_and_keeps_alignment() {
        let mut a = vec![0; 81];
        a[4 * 9 + 4] = 255;
        let base = process_rgba(&rgba(9, 9, &a), 9, 9, MaskOptions::default()).unwrap();
        assert_eq!(base.foreground, 1);
        let dilated = process_rgba(
            &rgba(9, 9, &a),
            9,
            9,
            MaskOptions {
                dilate: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(dilated.foreground, 9);
        assert_eq!(
            dilated.bounds.unwrap(),
            MaskBounds {
                x: 3,
                y: 3,
                width: 3,
                height: 3
            }
        );
        let eroded = process_rgba(
            &rgba(9, 9, &a),
            9,
            9,
            MaskOptions {
                erode: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(eroded.status, MaskStatus::Empty);
        let opened = process_rgba(
            &rgba(9, 9, &a),
            9,
            9,
            MaskOptions {
                open: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(opened.foreground, 0);
        let mut ring = vec![0; 81];
        for y in 2..7 {
            for x in 2..7 {
                ring[y * 9 + x] = 255;
            }
        }
        ring[4 * 9 + 4] = 0;
        let closed = process_rgba(
            &rgba(9, 9, &ring),
            9,
            9,
            MaskOptions {
                close: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(closed.binary[4 * 9 + 4], 255);
    }
}
