//! Direct browser WebAssembly ABI for the Step 08 UV/texture stage.
//! Mirrors the geometry/volume WASM crates: typed little-endian buffers in,
//! numbered output buffers out. Inputs are allocated by uv_alloc.
mod estimate;
mod polish;
mod visibility;
use object_engine_core::object_uv::{
    ObjectTextureView, ObjectUvConfig, generate_object_uv_quality_cancellable,
};
use object_engine_core::{GeometryEvidence, ObjectMesh, ObjectProjection};
use serde::Deserialize;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;

#[derive(Deserialize)]
struct ViewMeta {
    id: String,
    width: u32,
    height: u32,
    projection: ObjectProjection,
    offset: usize,
    length: usize,
}

struct Output {
    report: Vec<u8>,
    uvs: Vec<u8>,
    atlas_png: Vec<u8>,
    estimated_png: Vec<u8>,
    islands: Vec<u8>,
}
static LAST: Mutex<Option<Output>> = Mutex::new(None);
static ERROR: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static CANCEL: AtomicBool = AtomicBool::new(false);

#[unsafe(no_mangle)]
pub extern "C" fn uv_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > 256 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    let mut buffer = vec![0u8; len];
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}
#[unsafe(no_mangle)]
/// Releases a buffer returned by [`uv_alloc`].
///
/// # Safety
/// `ptr` and `len` must be the exact pointer and length returned by one
/// successful `uv_alloc` call. The buffer must not have been released
/// already or used after this call. A null pointer or zero length is ignored.
pub unsafe extern "C" fn uv_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            drop(Vec::from_raw_parts(ptr, len, len));
        }
    }
}

fn process(
    vertices: &[u8],
    faces: &[u8],
    evidence: &[u8],
    rgba: &[u8],
    views_meta: &[u8],
    config_bytes: &[u8],
) -> Result<Output, String> {
    if vertices.len() % 12 != 0 || faces.len() % 12 != 0 {
        return Err("UV WASM mesh buffers must contain vec3/ivec3 triples".into());
    }
    let face_count = faces.len() / 12;
    let mesh_vertices: Vec<[f32; 3]> = vertices
        .chunks_exact(12)
        .map(|b| {
            std::array::from_fn(|i| f32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap()))
        })
        .collect();
    let mesh_faces: Vec<[u32; 3]> = faces
        .chunks_exact(12)
        .map(|b| {
            std::array::from_fn(|i| u32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap()))
        })
        .collect();
    let mesh_evidence: Vec<GeometryEvidence> = if evidence.is_empty() {
        vec![GeometryEvidence::Inferred; face_count]
    } else {
        if evidence.len() != face_count {
            return Err("UV WASM evidence buffer must have one byte per face".into());
        }
        evidence
            .iter()
            .map(|&b| {
                if b == 0 {
                    GeometryEvidence::Observed
                } else {
                    GeometryEvidence::Inferred
                }
            })
            .collect()
    };
    let mut mesh = ObjectMesh {
        vertices: mesh_vertices,
        faces: mesh_faces,
        normals: Vec::new(),
        evidence: mesh_evidence,
    };
    if mesh
        .faces
        .iter()
        .flatten()
        .any(|&i| i as usize >= mesh.vertices.len())
    {
        return Err("UV face index outside mesh".into());
    }
    mesh.recompute_normals();
    mesh.validate()?;

    let meta: Vec<ViewMeta> = serde_json::from_slice(views_meta).map_err(|e| e.to_string())?;
    if meta.is_empty() {
        return Err("UV WASM requires at least one texture view".into());
    }
    let mut views = Vec::with_capacity(meta.len());
    for item in &meta {
        let end = item
            .offset
            .checked_add(item.length)
            .ok_or("UV view offset overflow")?;
        if end > rgba.len() || item.length != item.width as usize * item.height as usize * 4 {
            return Err(format!("UV view {} RGBA slice mismatch", item.id));
        }
        views.push(ObjectTextureView {
            id: &item.id,
            width: item.width,
            height: item.height,
            rgba: &rgba[item.offset..end],
            projection: &item.projection,
        });
    }
    let config: ObjectUvConfig = serde_json::from_slice(config_bytes).map_err(|e| e.to_string())?;
    CANCEL.store(false, std::sync::atomic::Ordering::Relaxed);
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Options {
        polish_seams: bool,
        compact_report: bool,
        recheck_visibility: bool,
        estimate_gaps: bool,
    }
    let options: Options = serde_json::from_slice(config_bytes).map_err(|e| e.to_string())?;
    let tile = config.tile_size as usize;
    let mut result = generate_object_uv_quality_cancellable(&mesh, &views, config, &CANCEL)
        .map_err(|e| e.to_string())?;

    let recovery = options
        .recheck_visibility
        .then(|| visibility::recover(&mesh, &views, &mut result, tile));
    let integrity = object_engine_core::object_uv_seams::validate_object_uv_result(&mesh, &result)?;
    let seam_stats = (options.polish_seams && views.len() > 1)
        .then(|| polish::reconcile(&mesh, &mut result, tile));
    let mut uvs = Vec::with_capacity(result.face_corner_uvs.len() * 24);
    for face in &result.face_corner_uvs {
        for uv in face {
            uvs.extend_from_slice(&uv[0].to_le_bytes());
            uvs.extend_from_slice(&uv[1].to_le_bytes());
        }
    }
    let mut summary = serde_json::to_value(&result.report).map_err(|e| e.to_string())?;
    summary["integrity"] = serde_json::json!(integrity);
    summary["seam_polish"] = serde_json::json!(seam_stats);
    summary["tile_size"] = serde_json::json!(tile);
    summary["visibility_recheck"] = serde_json::json!(recovery);
    let atlas_png = result.png()?;
    let mut estimated_png = Vec::new();
    if options.estimate_gaps
        && result.report.projected_faces > 0
        && result.report.unobserved_faces > 0
    {
        let filled = estimate::fill(&mesh, &mut result, tile);
        if filled > 0 {
            estimated_png = result.png()?;
        }
        summary["estimated_preview"] = serde_json::json!({
            "inferred_faces":filled,
            "remaining_blank":result.report.unobserved_faces-filled,
            "max_edge_hops":estimate::HOPS
        });
    }
    let report = serde_json::to_vec(&summary).map_err(|e| e.to_string())?;
    // The UI needs the count only. Preserve the full island ABI for existing consumers.
    let islands = if options.compact_report {
        Vec::new()
    } else {
        serde_json::to_vec(&result.islands).map_err(|e| e.to_string())?
    };
    Ok(Output {
        estimated_png,
        report,
        uvs,
        atlas_png,
        islands,
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn uv_run(
    vptr: *const u8,
    vlen: usize,
    fptr: *const u8,
    flen: usize,
    eptr: *const u8,
    elen: usize,
    rptr: *const u8,
    rlen: usize,
    mptr: *const u8,
    mlen: usize,
    cp: *const u8,
    clen: usize,
) -> i32 {
    let slice = |ptr: *const u8, len: usize, max: usize| -> Option<&[u8]> {
        if ptr.is_null() || len > max {
            return None;
        }
        Some(unsafe { std::slice::from_raw_parts(ptr, len) })
    };
    let (Some(vertices), Some(faces), Some(views_meta), Some(config)) = (
        slice(vptr, vlen, 256 * 1024 * 1024),
        slice(fptr, flen, 256 * 1024 * 1024),
        slice(mptr, mlen, 16 * 1024 * 1024),
        slice(cp, clen, 1024 * 1024),
    ) else {
        *ERROR.lock().unwrap() = b"Invalid UV WASM inputs".to_vec();
        return 1;
    };
    if vlen == 0 || flen == 0 || mlen == 0 || clen == 0 {
        *ERROR.lock().unwrap() = b"Invalid UV WASM inputs".to_vec();
        return 1;
    }
    let evidence = if eptr.is_null() {
        &[][..]
    } else {
        match slice(eptr, elen, 1024 * 1024) {
            Some(v) => v,
            None => {
                *ERROR.lock().unwrap() = b"Invalid UV WASM evidence".to_vec();
                return 1;
            }
        }
    };
    let rgba = if rptr.is_null() {
        &[][..]
    } else {
        match slice(rptr, rlen, 256 * 1024 * 1024) {
            Some(v) => v,
            None => {
                *ERROR.lock().unwrap() = b"Invalid UV WASM texture bytes".to_vec();
                return 1;
            }
        }
    };
    match process(vertices, faces, evidence, rgba, views_meta, config) {
        Ok(output) => {
            *LAST.lock().unwrap() = Some(output);
            ERROR.lock().unwrap().clear();
            0
        }
        Err(error) => {
            *LAST.lock().unwrap() = None;
            *ERROR.lock().unwrap() = error.into_bytes();
            1
        }
    }
}

fn output(kind: u32, f: impl FnOnce(&[u8]) -> usize) -> usize {
    if kind == 4 {
        return f(&ERROR.lock().unwrap());
    }
    let lock = LAST.lock().unwrap();
    let Some(out) = lock.as_ref() else { return 0 };
    match kind {
        0 => f(&out.report),
        1 => f(&out.uvs),
        2 => f(&out.atlas_png),
        3 => f(&out.islands),
        5 => f(&out.estimated_png),
        _ => 0,
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn uv_output_len(kind: u32) -> usize {
    output(kind, |v| v.len())
}
#[unsafe(no_mangle)]
pub extern "C" fn uv_output_ptr(kind: u32) -> usize {
    output(kind, |v| v.as_ptr() as usize)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn uv_output_copy(kind: u32, ptr: *mut u8, len: usize) -> i32 {
    if ptr.is_null() {
        return 1;
    }
    let actual = output(kind, |v| {
        if v.len() != len {
            return 0;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(v.as_ptr(), ptr, len);
        }
        len
    });
    i32::from(actual != len)
}
