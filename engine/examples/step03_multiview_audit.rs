use object_engine_core::{
    object_mask::{MaskOptions, process_rgba},
    object_segmentation::{
        SegmentationConfig, SegmentationMode, preview_rgba, segment_object, validate_result,
    },
};
use std::{
    env,
    fs::{self, File},
    io::BufReader,
    time::Instant,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let path = args
        .next()
        .ok_or("Usage: step03_segmentation_audit <rgba.png> <basic|advanced>")?;
    let mode = args.next().ok_or("Expected basic or advanced")?;
    let label = args.next().ok_or("Expected view label")?;
    let mut decoder = png::Decoder::new(BufReader::new(File::open(path)?));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info()?;
    let mut rgba = vec![0; reader.output_buffer_size().ok_or("PNG size overflow")?];
    let frame = reader.next_frame(&mut rgba)?;
    if frame.color_type != png::ColorType::Rgba {
        return Err("Expected RGBA PNG".into());
    }
    rgba.truncate(frame.buffer_size());
    let mask = process_rgba(
        &rgba,
        frame.width as usize,
        frame.height as usize,
        MaskOptions {
            noise_area: Some(3),
            ..MaskOptions::default()
        },
    )?;
    let mut config = SegmentationConfig::default();
    config.mode = match mode.as_str() {
        "basic" => SegmentationMode::Basic,
        "advanced" => SegmentationMode::Advanced,
        _ => return Err("Expected basic or advanced".into()),
    };
    let started = Instant::now();
    let result = segment_object(
        &rgba,
        &mask.binary,
        &mask.soft,
        frame.width,
        frame.height,
        &config,
        None,
    )?;
    validate_result(&result, &mask.binary)?;
    let sample = |x: usize, y: usize| result.segment_map[y * frame.width as usize + x];
    let out = std::path::Path::new("outputs/step-03");
    fs::create_dir_all(out)?;
    let output = out.join(format!("green-suit-ai-{label}-768-{mode}-preview.png"));
    let preview = preview_rgba(&result);
    let mut encoded = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut encoded, frame.width, frame.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&preview)?;
    }
    fs::write(&output, encoded)?;
    println!(
        "mode={mode} foreground={} segments={} elapsed_ms={} map_bytes={} preview={} samples: black_shoe={} gray_shoe={} belt_black={} white_shirt={} background={}",
        mask.foreground,
        result.segments.len(),
        started.elapsed().as_millis(),
        result.segment_map.len() * 4,
        output.display(),
        sample(195, 730),
        sample(350, 730),
        sample(230, 322),
        sample(250, 150),
        sample(100, 100)
    );
    Ok(())
}
