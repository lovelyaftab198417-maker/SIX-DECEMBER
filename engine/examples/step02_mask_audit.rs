use object_engine_core::object_mask::{MaskOptions, grayscale_png, process_rgba};
use std::{
    env,
    fs::{self, File},
    io::BufReader,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let path = args
        .next()
        .ok_or("Usage: step02_mask_audit <rgba.png> [corrected-mask.png]")?;
    let output = args.next();
    let mut decoder = png::Decoder::new(BufReader::new(File::open(path)?));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info()?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or("PNG size overflow")?];
    let frame = reader.next_frame(&mut pixels)?;
    if frame.color_type != png::ColorType::Rgba {
        return Err("Audit requires an RGBA PNG".into());
    }
    let mask = process_rgba(
        &pixels[..frame.buffer_size()],
        frame.width as usize,
        frame.height as usize,
        MaskOptions::default(),
    )?;
    println!(
        "status={:?} foreground={} background={} regions={} bounds={:?}",
        mask.status, mask.foreground, mask.background, mask.regions, mask.bounds
    );
    if let Some(output) = output {
        let cleaned = process_rgba(
            &pixels[..frame.buffer_size()],
            frame.width as usize,
            frame.height as usize,
            MaskOptions {
                noise_area: Some(3),
                ..MaskOptions::default()
            },
        )?;
        let mut soft = mask.soft.clone();
        let mut removed = 0;
        for (index, value) in soft.iter_mut().enumerate() {
            if mask.binary[index] != 0 && cleaned.binary[index] == 0 {
                *value = 0;
                removed += 1;
            }
        }
        fs::write(&output, grayscale_png(&soft, mask.width, mask.height)?)?;
        println!(
            "cleaned_regions={} removed_pixels={} corrected_soft_mask={output}",
            cleaned.regions, removed
        );
    }
    Ok(())
}
