//! Direct browser WebAssembly ABI. Inputs and outputs are typed little-endian byte buffers.
use object_engine_core::{
    MeshObserver,
    object_geometry::{GeometryConfig, extract_volume_geometry},
    object_volume::{ObjectVolume, VolumeMetadata},
};
use std::sync::Mutex;

struct Output {
    report: Vec<u8>,
    positions: Vec<u8>,
    indices: Vec<u8>,
    normals: Vec<u8>,
}
static LAST: Mutex<Option<Output>> = Mutex::new(None);
static ERROR: Mutex<Vec<u8>> = Mutex::new(Vec::new());
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn geometry_progress(percent: u32) -> u32;
}
struct Callback;
impl MeshObserver for Callback {
    fn progress(&mut self, percent: u8) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            unsafe { geometry_progress(percent as u32) != 0 }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = percent;
            true
        }
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn geometry_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > 256 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    let mut v = vec![0u8; len];
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn geometry_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            drop(Vec::from_raw_parts(ptr, len, len));
        }
    }
}
fn process(bits: &[u8], metadata: &[u8], config: &[u8]) -> Result<Output, String> {
    let metadata: VolumeMetadata = serde_json::from_slice(metadata).map_err(|e| e.to_string())?;
    let config: GeometryConfig = serde_json::from_slice(config).map_err(|e| e.to_string())?;
    let volume = ObjectVolume {
        bits: bits.to_vec(),
        evidence: vec![],
        metadata,
    };
    let mut callback = Callback;
    let geometry = extract_volume_geometry(&volume, &config, Some(&mut callback))
        .map_err(|e| serde_json::to_string(&e).unwrap_or_else(|_| e.to_string()))?;
    let report = serde_json::to_vec(&geometry.report).map_err(|e| e.to_string())?;
    let mut positions = Vec::with_capacity(geometry.mesh.vertices.len() * 12);
    for vertex in geometry.mesh.vertices {
        for value in vertex {
            positions.extend_from_slice(&value.to_le_bytes());
        }
    }
    let mut indices = Vec::with_capacity(geometry.mesh.faces.len() * 12);
    for face in geometry.mesh.faces {
        for value in face {
            indices.extend_from_slice(&value.to_le_bytes());
        }
    }
    let mut normals = Vec::with_capacity(geometry.mesh.normals.len() * 12);
    for normal in geometry.mesh.normals {
        for value in normal {
            normals.extend_from_slice(&value.to_le_bytes());
        }
    }
    Ok(Output {
        report,
        positions,
        indices,
        normals,
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn geometry_run(
    bptr: *const u8,
    blen: usize,
    mptr: *const u8,
    mlen: usize,
    cptr: *const u8,
    clen: usize,
) -> i32 {
    if bptr.is_null()
        || mptr.is_null()
        || cptr.is_null()
        || blen == 0
        || mlen == 0
        || clen == 0
        || blen > 32 * 1024 * 1024
        || mlen > 1024 * 1024
        || clen > 1024 * 1024
    {
        *ERROR.lock().unwrap() = b"Invalid geometry WASM inputs".to_vec();
        return 1;
    }
    let bits = unsafe { std::slice::from_raw_parts(bptr, blen) };
    let metadata = unsafe { std::slice::from_raw_parts(mptr, mlen) };
    let config = unsafe { std::slice::from_raw_parts(cptr, clen) };
    match process(bits, metadata, config) {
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
        1 => f(&out.positions),
        2 => f(&out.indices),
        3 => f(&out.normals),
        _ => 0,
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn geometry_output_len(kind: u32) -> usize {
    output(kind, |v| v.len())
}
#[unsafe(no_mangle)]
pub extern "C" fn geometry_output_ptr(kind: u32) -> usize {
    output(kind, |v| v.as_ptr() as usize)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn geometry_output_copy(kind: u32, ptr: *mut u8, len: usize) -> i32 {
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
