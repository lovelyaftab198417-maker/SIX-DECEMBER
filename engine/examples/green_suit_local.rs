//! Local six-view reconstruction without an HTTP listener.
use object_engine_core::object_quality::{QualityView, reconstruct_quality_to_path};
use object_engine_core::{ObjectBounds, ObjectMaterial, ObjectProjection, ObjectRequest, ObjectView, ScaleMethod};
use serde_json::json;
use std::{fs, io::Cursor, path::PathBuf, sync::atomic::AtomicBool};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let source = PathBuf::from(std::env::args().nth(1).unwrap_or("outputs/rear-test".into()));
    let output = PathBuf::from(std::env::args().nth(2).unwrap_or("outputs/step-13/green-suit-uv-fixed-20261205.glb".into()));
    let resolution: usize = std::env::args().nth(3).unwrap_or("256".into()).parse()?;
    let profile = std::env::args().any(|arg| arg == "--profile");
    if !(16..=256).contains(&resolution) || output.exists() { return Err("Invalid resolution or output already exists".into()); }
    let cameras = [
        ("positive_z", "front.png", [1.,0.,0.], [0.,1.,0.], [0.,0.,1.]),
        ("negative_z", "back.png", [-1.,0.,0.], [0.,1.,0.], [0.,0.,-1.]),
        ("positive_x", "right.png", [0.,0.,-1.], [0.,1.,0.], [1.,0.,0.]),
        ("negative_x", "left.png", [0.,0.,1.], [0.,1.,0.], [-1.,0.,0.]),
        ("positive_y", "top.png", [1.,0.,0.], [0.,0.,-1.], [0.,1.,0.]),
        ("negative_y", "bottom.png", [1.,0.,0.], [0.,0.,1.], [0.,-1.,0.]),
    ];
    let mut views = Vec::new(); let mut images = Vec::new(); let mut dimensions = None;
    for (id, filename, horizontal, vertical, outward) in cameras {
        if !source.join(filename).exists() && (id == "positive_y" || id == "negative_y") { continue; }
        let encoded = fs::read(source.join(filename))?;
        let mut decoder = png::Decoder::new(Cursor::new(encoded));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder.read_info()?;
        let mut rgba = vec![0; reader.output_buffer_size().ok_or("PNG too large")?];
        let info = reader.next_frame(&mut rgba)?;
        if info.color_type != png::ColorType::Rgba { return Err(format!("{filename} must be RGBA").into()); }
        rgba.truncate(info.buffer_size());
        let (w,h) = (info.width as usize, info.height as usize);
        if let Some(previous) = dimensions { if previous != (w,h) { return Err("Mismatched view dimensions".into()); } }
        dimensions = Some((w,h));
        let ratio = h as f32/w as f32;
        let range = if id.ends_with('y') { [-1.,1.] } else { [-ratio,ratio] };
        views.push(ObjectView { id:id.into(), width:w, height:h, alpha:rgba.chunks_exact(4).map(|v|v[3]).collect(),
            png:None, projection:ObjectProjection {horizontal,vertical,outward,horizontal_range:[-1.,1.],vertical_range:range},
            source_hash:None,scale_method:ScaleMethod::Unknown,scale_uncertainty:None,reference_measurement:None });
        images.push(QualityView {rgba,supplied_mask:None});
    }
    let (w,h) = dimensions.ok_or("No views")?;
    let ratio = h as f32/w as f32;
    let grid = if profile {
        let short = (resolution as f32 / ratio).round() as usize;
        [short, resolution, short]
    } else { [resolution,(resolution as f32*ratio).round() as usize,96.min((resolution as f32*ratio).round() as usize)] };
    let request = ObjectRequest { bounds:ObjectBounds {min:[-1.,-ratio,-1.],max:[1.,ratio,1.]},
        resolution:grid,views,material:ObjectMaterial::default(),observations:vec![] };
    if let Some(parent) = output.parent() {fs::create_dir_all(parent)?;}
    let result = reconstruct_quality_to_path(&request,images,None,&output,&AtomicBool::new(false),"enhanced")?;
    let report = json!({"source_folder":source,"mode":"enhanced","resolution":request.resolution,
        "faces":result.faces,"vertices":result.vertices,"projected_faces":result.projected_faces,
        "visible_texels":result.visible_texels,"occluded_texels":result.occluded_texels,
        "glb_bytes":fs::metadata(&output)?.len(),"stage_metrics":result.metrics.iter().map(|m|json!({"stage":m.stage,"ms":m.elapsed_ms,"working_set_bytes":m.working_set_bytes,"private_commit_bytes":m.private_commit_bytes})).collect::<Vec<_>>()});
    fs::write(output.with_extension("json"), serde_json::to_vec_pretty(&report)?)?;
    println!("{}",serde_json::to_string_pretty(&report)?);
    Ok(())
}
