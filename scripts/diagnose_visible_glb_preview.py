"""Trace the visible GLB preview back to measured Step 07 geometry evidence.

Run: .venv/Scripts/python.exe scripts/diagnose_visible_glb_preview.py
No supplied chat image is read or used.
"""

import json
import mmap
import struct
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
GLB = ROOT / "outputs/step-13/object-visible-fixed.glb"
PNG = ROOT / "outputs/step-13/object-visible-transparent-preview.png"
SOURCE = ROOT / "outputs/step-07/rust-original-positions-f32.bin"
SOURCE_FACES = ROOT / "outputs/step-07/rust-original-faces-u32.bin"
MEASUREMENTS = ROOT / "outputs/step-07-d/measurements.json"

with GLB.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 4)[0] == 2
    json_length = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20 : 20 + json_length])
    primitive = document["meshes"][0]["primitives"][0]
    accessor = document["accessors"][primitive["attributes"]["POSITION"]]
    view = document["bufferViews"][accessor["bufferView"]]
    offset = 28 + json_length + view["byteOffset"]
    vertices = np.frombuffer(data, dtype="<f4", count=accessor["count"] * 3, offset=offset).reshape(
        -1, 3
    )
    source = np.memmap(SOURCE, dtype="<f4", mode="r").reshape(-1, 3)
    source_faces = np.memmap(SOURCE_FACES, dtype="<u4", mode="r").reshape(-1, 3)
    index_accessor = document["accessors"][primitive["indices"]]
    index_view = document["bufferViews"][index_accessor["bufferView"]]
    indices = np.frombuffer(
        data,
        dtype="<u4",
        count=index_accessor["count"],
        offset=28 + json_length + index_view["byteOffset"],
    )
    same_geometry = len(indices) == len(source_faces) * 3
    for start in range(0, len(source_faces), 16_384):
        end = min(start + 16_384, len(source_faces))
        if not np.array_equal(
            vertices[indices[start * 3 : end * 3]], source[source_faces[start:end].ravel()]
        ):
            same_geometry = False
            break
    vertex_count = len(vertices)
    material = document["materials"][primitive["material"]]
    alpha_mode = material.get("alphaMode", "OPAQUE")
    material_alpha = material["pbrMetallicRoughness"]["baseColorFactor"][3]
    no_texture = not document["images"] and not document["textures"]
    del vertices, indices

preview = cv2.imread(str(PNG), cv2.IMREAD_UNCHANGED)
assert preview is not None and preview.ndim == 3 and preview.shape[2] == 4
measurements = json.loads(MEASUREMENTS.read_text(encoding="utf-8"))
assert same_geometry and vertex_count == measurements["vertices"]
result = {
    "same_triangle_positions_as_step07_v1": same_geometry,
    "vertices": vertex_count,
    "glb_material_alpha": material_alpha,
    "glb_alpha_mode": alpha_mode,
    "glb_has_no_texture": no_texture,
    "preview_background_alpha": int(preview[0, 0, 3]),
    "preview_object_pixels": int(np.count_nonzero(preview[:, :, 3])),
    "voxel_axis_order": measurements["axis_order"],
    "voxel_spacing_xyz": measurements["spacing_xyz"],
    "z_to_y_spacing_ratio": measurements["anisotropy_z_to_y"],
    "normal_angle_p95_deg": measurements["face_normal_discontinuity"]["p95_deg"],
    "frontmost_equal_adjacent_y_fraction": measurements["frontmost_z_roughness"]["y"][
        "flat_pair_fraction"
    ],
    "root_cause": "Step 07-D measured discrete 96-layer thickness geometry and anisotropic Z spacing; normals change band brightness.",
    "preview_renderer_limit": "render_visible_object_glb.py sorts triangles by average Z and paints them; this is not a per-pixel depth-buffer renderer and can add visibility/shading artifacts.",
    "not_proven": "This test does not measure how much of this particular preview's band contrast comes from painter ordering.",
}
output = ROOT / "outputs/step-13/object-visible-preview-diagnosis.json"
output.write_text(json.dumps(result, indent=2), encoding="utf-8")
print(json.dumps(result, indent=2))
