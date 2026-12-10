//! Evidence-based repairs on a copy of an existing GLB. Positions, indices and images stay intact.
use crate::object_geometry::{mesh_neighbors, smooth_hull_normals};
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::HashMap, io::Cursor, ops::Range};

const LIMIT: usize = 256 * 1024 * 1024;
const ENGINE: &str = "Object Reconstruction Engine";

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairReport {
    pub projected_faces_fixed: usize,
    pub invalid_normals_fixed: usize,
    pub hull_normals_smoothed: usize,
    pub materials_fixed: usize,
    pub primitives_checked: usize,
    pub primitives_skipped: usize,
    pub unresolved_normals: usize,
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn index(v: &Value) -> Option<usize> {
    v.as_u64().and_then(|n| n.try_into().ok())
}

fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

struct Glb<'a> {
    doc: Value,
    bin: &'a [u8],
    trailing: &'a [u8],
}

impl<'a> Glb<'a> {
    fn read(bytes: &'a [u8]) -> Result<Self, String> {
        if bytes.len() < 20 || bytes.len() > LIMIT || &bytes[..4] != b"glTF"
            || word(bytes, 4) != 2 || word(bytes, 8) as usize != bytes.len() {
            return Err("Auto Fix requires a GLB 2.0 file up to 256 MiB.".into());
        }
        let chunk = |at: usize, kind: &[u8; 4]| -> Result<Range<usize>, String> {
            if at + 8 > bytes.len() || &bytes[at + 4..at + 8] != kind {
                return Err("Missing GLB JSON or binary chunk.".into());
            }
            let size = word(bytes, at) as usize;
            if size % 4 != 0 || size > bytes.len() - at - 8 {
                return Err("Invalid GLB chunk bounds.".into());
            }
            Ok(at + 8..at + 8 + size)
        };
        let json_range = chunk(12, b"JSON")?;
        let doc: Value = serde_json::from_slice(&bytes[json_range.clone()]).map_err(|e| e.to_string())?;
        if doc["asset"]["version"] != "2.0" || !doc["meshes"].is_array() {
            return Err("Expected a glTF 2.0 asset with meshes.".into());
        }
        if json_range.end == bytes.len() || doc["buffers"][0]["uri"].is_string() {
            return Ok(Self { doc, bin: &[], trailing: &[] });
        }
        let bin = chunk(json_range.end, b"BIN\0")?;
        let length = index(&doc["buffers"][0]["byteLength"]).ok_or("Missing GLB buffer length.")?;
        if length > bin.len() || bin.len() - length > 3 {
            return Err("GLB buffer length does not match the binary chunk.".into());
        }
        Ok(Self { doc, bin: &bytes[bin.start..bin.start + length], trailing: &bytes[bin.end..] })
    }

    fn view(&self, id: usize) -> Option<Range<usize>> {
        let v = self.doc["bufferViews"].get(id)?;
        if index(&v["buffer"])? != 0 || !v["extensions"].is_null() { return None; }
        let start = v.get("byteOffset").map_or(Some(0), index)?;
        let end = start.checked_add(index(&v["byteLength"])?)?;
        (end <= self.bin.len()).then_some(start..end)
    }

    fn attribute(&self, id: &Value, kind: &str) -> Option<Attribute> {
        let id = index(id)?;
        let a = self.doc["accessors"].get(id)?;
        if a["type"] != kind || !a["sparse"].is_null() || !a["extensions"].is_null()
            || a["normalized"] == true { return None; }
        let component = index(&a["componentType"])?;
        let width = match (kind, component) {
            ("VEC3", 5126) => 12, ("VEC2", 5126) => 8,
            ("SCALAR", 5121) => 1, ("SCALAR", 5123) => 2, ("SCALAR", 5125) => 4,
            _ => return None,
        };
        let view = index(&a["bufferView"])?;
        let range = self.view(view)?;
        let stride = self.doc["bufferViews"][view].get("byteStride").map_or(Some(width), index)?;
        let count = index(&a["count"])?;
        let start = range.start.checked_add(a.get("byteOffset").map_or(Some(0), index)?)?;
        let last = start.checked_add(count.checked_sub(1)?.checked_mul(stride)?)?.checked_add(width)?;
        (stride >= width && last <= range.end).then_some(Attribute { id, view, start, count, stride, width })
    }
}

#[derive(Clone, Copy)]
struct Attribute { id: usize, view: usize, start: usize, count: usize, stride: usize, width: usize }

impl Attribute {
    fn vector<const N: usize>(self, bin: &[u8], i: usize) -> [f32; N] {
        std::array::from_fn(|k| f32::from_bits(word(bin, self.start + i * self.stride + 4 * k)))
    }
    fn vertex(self, bin: &[u8], i: usize) -> usize {
        let at = self.start + i * self.stride;
        match self.width {
            1 => bin[at] as usize,
            2 => u16::from_le_bytes(bin[at..at + 2].try_into().unwrap()) as usize,
            _ => word(bin, at) as usize,
        }
    }
}

struct Triangles {
    primitive: usize,
    positions: Attribute,
    normals: Attribute,
    indices: Option<Attribute>,
    corners: usize,
}

impl Triangles {
    fn read(g: &Glb, primitive: usize, p: &Value) -> Result<Option<Self>, String> {
        if p.get("mode").is_some_and(|v| v != 4) || !p["extensions"].is_null() || !array(&p["targets"]).is_empty() {
            return Ok(None);
        }
        let (Some(positions), Some(normals)) = (
            g.attribute(&p["attributes"]["POSITION"], "VEC3"),
            g.attribute(&p["attributes"]["NORMAL"], "VEC3"),
        ) else { return Ok(None) };
        let indices = match p.get("indices") {
            Some(id) => match g.attribute(id, "SCALAR") { Some(a) => Some(a), None => return Ok(None) },
            None => None,
        };
        let corners = indices.map_or(positions.count, |a| a.count);
        if normals.count != positions.count || corners % 3 != 0
            || indices.is_some_and(|a| (0..corners).any(|i| a.vertex(g.bin, i) >= positions.count)) {
            return Err("Invalid triangle indices or attribute counts. The model could not be repaired.".into());
        }
        Ok(Some(Self { primitive, positions, normals, indices, corners }))
    }
    fn vertex(&self, bin: &[u8], corner: usize) -> usize {
        self.indices.map_or(corner, |a| a.vertex(bin, corner))
    }
}

struct Patch {
    mesh: usize, primitive: usize, name: &'static str, source: Attribute,
    bytes: Vec<u8>, min: Vec<f32>, max: Vec<f32>,
}

impl Patch {
    fn new<const N: usize>(mesh: usize, primitive: usize, name: &'static str, source: Attribute,
        values: impl Iterator<Item = [f32; N]>) -> Self {
        let mut bytes = Vec::with_capacity(source.count * N * 4);
        let mut min = vec![f32::INFINITY; N];
        let mut max = vec![f32::NEG_INFINITY; N];
        for v in values {
            for i in 0..N {
                bytes.extend(v[i].to_le_bytes());
                min[i] = min[i].min(v[i]);
                max[i] = max[i].max(v[i]);
            }
        }
        Self { mesh, primitive, name, source, bytes, min, max }
    }
}

// A unit normal already encodes an author's shading. Only rebuild a missing direction from
// incident faces when their winding supplies one. UV seams and split hard edges stay separate.
fn fix_invalid_normals(g: &Glb, tr: &Triangles, mesh: usize, report: &mut RepairReport) -> Option<Patch> {
    let read = |i| tr.normals.vector::<3>(g.bin, i);
    let length = |n: [f32; 3]| n[0].hypot(n[1]).hypot(n[2]);
    let bad = |len: f32| !len.is_finite() || (len - 1.0).abs() > 0.0005;
    if !(0..tr.normals.count).any(|i| bad(length(read(i)))) { return None; }
    let mut values: Vec<_> = (0..tr.normals.count).map(read).collect();
    let mut accumulated = Vec::new();
    if values.iter().any(|&n| {let len = length(n); !len.is_finite() || len == 0.0}) {
        accumulated.resize(values.len(), [0.0f32; 3]);
        for corner in (0..tr.corners).step_by(3) {
            let ids: [usize; 3] = std::array::from_fn(|k| tr.vertex(g.bin, corner + k));
            let [a,b,c] = ids.map(|i| tr.positions.vector::<3>(g.bin, i));
            let b: [f32; 3] = std::array::from_fn(|k| b[k]-a[k]);
            let c: [f32; 3] = std::array::from_fn(|k| c[k]-a[k]);
            let cross = [b[1]*c[2]-b[2]*c[1], b[2]*c[0]-b[0]*c[2], b[0]*c[1]-b[1]*c[0]];
            for i in ids { for (sum, n) in accumulated[i].iter_mut().zip(cross) { *sum += n; } }
        }
    }
    let mut fixed = 0;
    for (i, n) in values.iter_mut().enumerate() {
        let mut len = length(*n);
        if !bad(len) { continue; }
        let mut direction = *n;
        if !len.is_finite() || len == 0.0 { direction = accumulated[i]; len = length(direction); }
        if len.is_finite() && len > 0.0 { *n = direction.map(|v| v / len); fixed += 1; }
        else { report.unresolved_normals += 1; }
    }
    report.invalid_normals_fixed += fixed;
    (fixed > 0).then(|| Patch::new(mesh, tr.primitive, "NORMAL", tr.normals, values.into_iter()))
}

struct LegacyAtlas<'a> {
    png: &'a [u8],
    projected_material: usize,
    has_fallback: bool,
    uvs: Vec<Attribute>,
}

impl<'a> LegacyAtlas<'a> {
    fn detect(g: &Glb<'a>, mesh: &Value, triangles: &[Triangles]) -> Option<Self> {
        let primitives = array(&mesh["primitives"]);
        if g.doc["asset"]["generator"] != ENGINE || mesh["extras"]["geometryFingerprint"].as_u64().is_none()
            || triangles.is_empty() || triangles.len() != primitives.len() { return None; }
        let p = primitives.iter().find(|p| p["extras"]["textureEvidence"] == "projected")?;
        let material = index(&p["material"])?;
        let pbr = &g.doc["materials"][material]["pbrMetallicRoughness"];
        let tex = &pbr["baseColorTexture"];
        if !tex["extensions"].is_null() || tex.get("texCoord").is_some_and(|v| v != 0) { return None; }
        let image = &g.doc["images"][index(&g.doc["textures"][index(&tex["index"])?]["source"])?];
        if image["mimeType"] != "image/png" { return None; }
        let png = &g.bin[g.view(index(&image["bufferView"])?)?];
        if png.len() < 33 || &png[..8] != b"\x89PNG\r\n\x1a\n" || &png[12..16] != b"IHDR" { return None; }
        let width = u32::from_be_bytes(png[16..20].try_into().ok()?) as usize;
        let height = u32::from_be_bytes(png[20..24].try_into().ok()?) as usize;
        let faces = triangles.iter().try_fold(0usize, |n, t| n.checked_add(t.corners / 3))?;
        let columns = (faces as f64).sqrt().ceil() as usize;
        let rows = faces.div_ceil(columns);
        let tile = width / columns;
        if !(4..=64).contains(&tile) || width % columns != 0 || rows.checked_mul(tile)? != height { return None; }
        let mut uvs = Vec::new();
        let mut has_fallback = false;
        for tr in triangles {
            let p = &primitives[tr.primitive];
            if index(&p["extras"]["faceCount"])? != tr.corners / 3 || !p["attributes"]["TANGENT"].is_null() { return None; }
            let mat = index(&p["material"])?;
            match p["extras"]["textureEvidence"].as_str()? {
                "projected" if mat == material => {},
                "unobserved" if g.doc["materials"][mat]["extras"]["colorSource"] == "user_material_not_source_image" => has_fallback = true,
                _ => return None,
            }
            let uv = g.attribute(&p["attributes"]["TEXCOORD_0"], "VEC2")?;
            if uv.count != tr.positions.count { return None; }
            // The historic exporter emitted one right triangle per tile, in a fixed corner
            // order. Require that signature for every face before interpreting V as inverted.
            let near = |a: f32, b: f32| (a - b).abs() < 0.02;
            for corner in (0..tr.corners).step_by(3) {
                let pixel = |k| {
                    let [u,v] = uv.vector::<2>(g.bin, tr.vertex(g.bin, corner + k));
                    [u * width as f32, (1.0 - v) * height as f32]
                };
                let [x,y] = pixel(0);
                if !(x >= 0. && y >= 0. && x < width as f32 && y < height as f32) { return None; }
                let ox = (x / tile as f32).floor() * tile as f32 + 1.5;
                let oy = (y / tile as f32).floor() * tile as f32 + 1.5;
                let span = (tile-2) as f32;
                let ([bx,by], [cx,cy]) = (pixel(1), pixel(2));
                if !(near(x,ox) && near(y,oy) && near(bx,ox+span) && near(by,oy) && near(cx,ox) && near(cy,oy+span)) {
                    return None;
                }
            }
            uvs.push(uv);
        }
        Some(Self { png, projected_material: material, has_fallback, uvs })
    }

    fn alpha_mode(&self, mat: &Value) -> Option<&'static str> {
        if !self.has_fallback || mat["alphaMode"] != "BLEND" || !mat["extensions"].is_null()
            || mat["pbrMetallicRoughness"]["baseColorFactor"][3].as_f64() != Some(1.0) { return None; }
        let mut reader = png::Decoder::new(Cursor::new(self.png)).read_info().ok()?;
        let info = reader.info();
        if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight
            || u64::from(info.width) * u64::from(info.height) > LIMIT as u64 / 4 || info.interlaced { return None; }
        let mut mode = "OPAQUE";
        while let Some(row) = reader.next_row().ok()? {
            for pixel in row.data().chunks_exact(4) {
                match pixel[3] { 255 => {}, 0 => mode = "MASK", _ => return None }
            }
        }
        Some(mode)
    }
}

fn smooth_legacy_hull(g: &Glb, mesh: usize, triangles: &[Triangles], report: &mut RepairReport)
    -> Result<Vec<Patch>, String> {
    let primitives = &g.doc["meshes"][mesh]["primitives"];
    if triangles.iter().any(|tr| {
        let p = &primitives[tr.primitive];
        p["extras"]["geometryEvidence"] != "inferred" || !p["attributes"]["JOINTS_0"].is_null()
    }) { return Ok(vec![]); }
    // UV chart splits duplicate the same mesh vertex. Including its original normal in the
    // key keeps coincident vertices with different shading on opposite sides of a hard edge.
    let mut ids = HashMap::<([u32; 3], [u32; 3]), u32>::new();
    let mut original = vec![];
    let mut faces = vec![];
    let mut mappings = vec![];
    for tr in triangles {
        let mut map = Vec::with_capacity(tr.positions.count);
        for i in 0..tr.positions.count {
            let p = tr.positions.vector::<3>(g.bin, i);
            let n = tr.normals.vector::<3>(g.bin, i);
            if !p.iter().all(|v| v.is_finite()) { return Ok(vec![]); }
            let bits = |v: f32| if v == 0.0 { 0 } else { v.to_bits() };
            let id = *ids.entry((p.map(bits), n.map(bits))).or_insert_with(|| {
                original.push(n); (original.len() - 1) as u32
            });
            map.push(id);
        }
        for corner in (0..tr.corners).step_by(3) {
            faces.push(std::array::from_fn(|k| map[tr.vertex(g.bin, corner + k)]));
        }
        mappings.push(map);
    }
    drop(ids);
    let neighbors = mesh_neighbors(original.len(), &faces);
    drop(faces);
    let mut polished = original.clone();
    smooth_hull_normals(&mut polished, &neighbors, &mut None).map_err(|e| e.to_string())?;
    let mut changed = 0;
    for (n, before) in polished.iter_mut().zip(&original) {
        if n.iter().zip(before).any(|(a,b)| (a-b).abs() > 0.001) { changed += 1; }
        else { *n = *before; }
    }
    report.hull_normals_smoothed += changed;
    if changed == 0 { return Ok(vec![]); }
    Ok(triangles.iter().zip(mappings).map(|(tr, map)|
        Patch::new(mesh, tr.primitive, "NORMAL", tr.normals, map.into_iter().map(|id| polished[id as usize]))
    ).collect())
}

// The streaming engine writes separate, tightly packed views for its static mesh attributes.
// Other layouts receive a new accessor so a shared view, animation or second primitive keeps
// its own original data.
fn dedicated(g: &Glb, a: Attribute) -> bool {
    let d = &g.doc;
    if d["asset"]["generator"] != ENGINE || !array(&d["extensionsUsed"]).is_empty()
        || !array(&d["animations"]).is_empty() || !array(&d["skins"]).is_empty() || a.width != a.stride {
        return false;
    }
    let bytes = a.start..a.start + a.count * a.width;
    if g.view(a.view) != Some(bytes.clone()) || array(&d["images"]).iter().any(|i| index(&i["bufferView"]) == Some(a.view))
        || array(&d["accessors"]).iter().any(|ac| !ac["sparse"].is_null())
        || array(&d["accessors"]).iter().filter(|ac| index(&ac["bufferView"]) == Some(a.view)).count() != 1 {
        return false;
    }
    for (id, _) in array(&d["bufferViews"]).iter().enumerate() {
        if id != a.view && g.view(id).is_some_and(|r| r.start < bytes.end && bytes.start < r.end) { return false; }
    }
    let mut uses = 0;
    for p in array(&d["meshes"]).iter().flat_map(|m| array(&m["primitives"])) {
        if !array(&p["targets"]).is_empty() || index(&p["indices"]) == Some(a.id) { return false; }
        if let Some(attrs) = p["attributes"].as_object() {
            uses += attrs.values().filter(|v| index(v) == Some(a.id)).count();
        }
    }
    uses == 1
}

fn write_copy(g: Glb, patches: Vec<Patch>, materials: HashMap<usize,&str>) -> Result<Vec<u8>, String> {
    let exclusive: Vec<_> = patches.iter().map(|p| dedicated(&g, p.source)).collect();
    let mut doc = g.doc;
    let mut bin = g.bin.to_vec();
    for (patch, in_place) in patches.into_iter().zip(exclusive) {
        let a = patch.source;
        let accessor = if in_place {
            bin[a.start..a.start + patch.bytes.len()].copy_from_slice(&patch.bytes);
            &mut doc["accessors"][a.id]
        } else {
            let offset = bin.len().next_multiple_of(4);
            if patch.bytes.len() > LIMIT - offset { return Err("The fixed copy exceeds the viewer's 256 MiB limit.".into()); }
            bin.resize(offset, 0);
            bin.extend_from_slice(&patch.bytes);
            let views = doc["bufferViews"].as_array_mut().ok_or("Missing buffer views.")?;
            let view = views.len();
            views.push(json!({"buffer":0,"byteOffset":offset,"byteLength":patch.bytes.len(),"target":34962}));
            let mut replacement = doc["accessors"][a.id].clone();
            replacement["bufferView"] = json!(view);
            replacement["byteOffset"] = json!(0);
            let accs = doc["accessors"].as_array_mut().ok_or("Missing accessors.")?;
            let id = accs.len();
            accs.push(replacement);
            doc["meshes"][patch.mesh]["primitives"][patch.primitive]["attributes"][patch.name] = json!(id);
            &mut doc["accessors"][id]
        };
        if accessor.get("min").is_some() { accessor["min"] = json!(patch.min); }
        if accessor.get("max").is_some() { accessor["max"] = json!(patch.max); }
    }
    for (id, mode) in materials { doc["materials"][id]["alphaMode"] = json!(mode); }
    doc["buffers"][0]["byteLength"] = json!(bin.len());
    let mut json = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
    json.resize(json.len().next_multiple_of(4), b' ');
    bin.resize(bin.len().next_multiple_of(4), 0);
    let length = 28 + json.len() + bin.len() + g.trailing.len();
    if length > LIMIT { return Err("The fixed copy exceeds the viewer's 256 MiB limit.".into()); }
    let mut out = Vec::with_capacity(length);
    out.extend(b"glTF"); out.extend(2u32.to_le_bytes()); out.extend((length as u32).to_le_bytes());
    out.extend((json.len() as u32).to_le_bytes()); out.extend(b"JSON"); out.extend(json);
    out.extend((bin.len() as u32).to_le_bytes()); out.extend(b"BIN\0"); out.extend(bin); out.extend(g.trailing);
    Ok(out)
}

/// Returns no copy if all supported checks made zero changes.
pub fn auto_fix_glb(bytes: &[u8]) -> Result<(RepairReport, Option<Vec<u8>>), String> {
    let g = Glb::read(bytes)?;
    let mut report = RepairReport::default();
    let mut patches = vec![];
    let mut materials = HashMap::new();
    let mut remaining = LIMIT / 12;
    for (mi, mesh) in array(&g.doc["meshes"]).iter().enumerate() {
        let mut triangles = vec![];
        let mut invalid = false;
        for (pi, p) in array(&mesh["primitives"]).iter().enumerate() {
            let Some(tr) = Triangles::read(&g, pi, p)? else { report.primitives_skipped += 1; continue; };
            remaining = remaining.checked_sub(tr.positions.count.max(tr.corners))
                .ok_or("This mesh exceeds the local Auto Fix working budget.")?;
            let unresolved = report.unresolved_normals;
            if let Some(patch) = fix_invalid_normals(&g, &tr, mi, &mut report) { patches.push(patch); invalid = true; }
            invalid |= unresolved != report.unresolved_normals;
            triangles.push(tr);
            report.primitives_checked += 1;
        }
        let Some(atlas) = LegacyAtlas::detect(&g, mesh, &triangles) else { continue; };
        for (tr, &uv) in triangles.iter().zip(&atlas.uvs) {
            let p = &mesh["primitives"][tr.primitive];
            if p["extras"]["textureEvidence"] == "projected" { report.projected_faces_fixed += tr.corners / 3; }
            patches.push(Patch::new(mi, tr.primitive, "TEXCOORD_0", uv, (0..uv.count).map(|i| {
                let [u,v] = uv.vector::<2>(g.bin, i); [u, 1.0 - v]
            })));
        }
        let mat = atlas.projected_material;
        // Every user of this material must belong to these proven legacy charts.
        let shared_elsewhere = array(&g.doc["meshes"]).iter().enumerate().any(|(i,m)|
            i != mi && array(&m["primitives"]).iter().any(|p| index(&p["material"]) == Some(mat)));
        if !shared_elsewhere && let Some(mode) = atlas.alpha_mode(&g.doc["materials"][mat]) {
            materials.insert(mat, mode);
        }
        if !invalid { patches.extend(smooth_legacy_hull(&g, mi, &triangles, &mut report)?); }
    }
    report.materials_fixed = materials.len();
    let copy = if patches.is_empty() && materials.is_empty() { None } else { Some(write_copy(g, patches, materials)?) };
    Ok((report, copy))
}
