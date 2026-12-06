//! Minimal direct WebAssembly ABI. All byte pointers are allocated by volume_alloc.
use object_engine_core::object_volume::{
    ObjectVolumeView, VolumeConfig, VolumeObserver, projection, single_view, visual_hull,
};
use std::sync::Mutex;

struct Outputs {
    metadata: Vec<u8>,
    bits: Vec<u8>,
    rle: Vec<u8>,
    evidence: Vec<u8>,
    x: Vec<u8>,
    y: Vec<u8>,
    z: Vec<u8>,
}
static OUTPUTS: Mutex<Option<Outputs>> = Mutex::new(None);
static ERROR: Mutex<Vec<u8>> = Mutex::new(Vec::new());
struct NoCancel;
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn volume_progress(percent: u32) -> u32;
}
impl VolumeObserver for NoCancel {
    fn progress(&mut self, percent: u8) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            unsafe { volume_progress(percent as u32) != 0 }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = percent;
            true
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn volume_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > 64 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    let mut buffer = vec![0u8; len];
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}
#[unsafe(no_mangle)]
/// Releases a buffer returned by [`volume_alloc`].
///
/// # Safety
/// `ptr` and `len` must be the exact pointer and length returned by one
/// successful `volume_alloc` call. The buffer must not have been released
/// already or used after this call. A null pointer or zero length is ignored.
pub unsafe extern "C" fn volume_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            drop(Vec::from_raw_parts(ptr, len, len));
        }
    }
}
fn run(
    views_bytes: &[u8],
    config_bytes: &[u8],
    depth_bytes: &[u8],
    validity: &[u8],
) -> Result<Outputs, String> {
    let views: Vec<ObjectVolumeView> =
        serde_json::from_slice(views_bytes).map_err(|e| e.to_string())?;
    let config: VolumeConfig = serde_json::from_slice(config_bytes).map_err(|e| e.to_string())?;
    let mut observer = NoCancel;
    let volume = if depth_bytes.is_empty() {
        visual_hull(&views, &config, Some(&mut observer))?
    } else {
        if views.len() != 1
            || depth_bytes.len() != views[0].mask.len() * 4
            || validity.len() != views[0].mask.len()
        {
            return Err("Single view depth dimensions mismatch".into());
        }
        let depth: Vec<f32> = depth_bytes
            .chunks_exact(4)
            .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
            .collect();
        single_view(&views[0], &depth, validity, &config, Some(&mut observer))?
    };
    let metadata = serde_json::to_vec(&volume.metadata).map_err(|e| e.to_string())?;
    let x = projection(&volume, 0)?;
    let y = projection(&volume, 1)?;
    let z = projection(&volume, 2)?;
    let rle = volume.compressed_rle();
    Ok(Outputs {
        metadata,
        bits: volume.bits,
        rle,
        evidence: volume.evidence,
        x,
        y,
        z,
    })
}
#[unsafe(no_mangle)]
/// Runs reconstruction using serialized views and configuration.
///
/// # Safety
/// Every nonempty pointer and length pair must refer to a readable allocation
/// of at least that many bytes for the duration of this call. The views and
/// configuration buffers must be nonempty. Input buffers must not be mutated
/// while this function reads them. Null pointers are accepted only for the
/// optional depth and validity buffers when their lengths are zero.
pub unsafe extern "C" fn volume_run(
    views_ptr: *const u8,
    views_len: usize,
    config_ptr: *const u8,
    config_len: usize,
    depth_ptr: *const u8,
    depth_len: usize,
    validity_ptr: *const u8,
    validity_len: usize,
) -> i32 {
    if views_ptr.is_null()
        || config_ptr.is_null()
        || views_len == 0
        || config_len == 0
        || views_len > 64 * 1024 * 1024
        || config_len > 1024 * 1024
        || (depth_len > 0 && depth_ptr.is_null())
        || (validity_len > 0 && validity_ptr.is_null())
    {
        *ERROR.lock().unwrap() = b"Invalid WASM input pointers or lengths".to_vec();
        return 1;
    }
    let views = unsafe { std::slice::from_raw_parts(views_ptr, views_len) };
    let config = unsafe { std::slice::from_raw_parts(config_ptr, config_len) };
    let depth = if depth_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(depth_ptr, depth_len) }
    };
    let validity = if validity_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(validity_ptr, validity_len) }
    };
    match run(views, config, depth, validity) {
        Ok(result) => {
            *OUTPUTS.lock().unwrap() = Some(result);
            ERROR.lock().unwrap().clear();
            0
        }
        Err(error) => {
            *OUTPUTS.lock().unwrap() = None;
            *ERROR.lock().unwrap() = error.into_bytes();
            1
        }
    }
}
fn with_output(kind: u32, action: impl FnOnce(&[u8]) -> usize) -> usize {
    if kind == 7 {
        return action(&ERROR.lock().unwrap());
    }
    let lock = OUTPUTS.lock().unwrap();
    let Some(out) = lock.as_ref() else { return 0 };
    let bytes = match kind {
        0 => &out.metadata,
        1 => &out.bits,
        2 => &out.rle,
        3 => &out.evidence,
        4 => &out.x,
        5 => &out.y,
        6 => &out.z,
        _ => return 0,
    };
    action(bytes)
}
#[unsafe(no_mangle)]
pub extern "C" fn volume_output_len(kind: u32) -> usize {
    with_output(kind, |bytes| bytes.len())
}
#[unsafe(no_mangle)]
/// Copies one output buffer into caller-owned memory.
///
/// # Safety
/// `ptr` must point to a writable allocation of at least `len` bytes, even
/// when `len` is zero, and it must not overlap the selected output buffer.
/// The caller should obtain `len` from [`volume_output_len`] for the same
/// `kind` and must not call another `volume_run` between the two calls.
pub unsafe extern "C" fn volume_output_copy(kind: u32, ptr: *mut u8, len: usize) -> i32 {
    if ptr.is_null() {
        return 1;
    }
    let actual = with_output(kind, |bytes| {
        if bytes.len() != len {
            return 0;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, len);
        }
        len
    });
    i32::from(actual != len)
}
