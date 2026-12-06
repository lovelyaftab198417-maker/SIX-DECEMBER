"""Read the saved GLB sampler and embedded PNG dimensions without a viewer."""

import json
import struct
from pathlib import Path

path = Path("outputs/object-smoke.glb")
data = path.read_bytes()
if data[:4] != b"glTF" or struct.unpack_from("<I", data, 4)[0] != 2:
    raise ValueError("Invalid glTF 2.0 binary header")
if struct.unpack_from("<I", data, 8)[0] != len(data):
    raise ValueError("GLB length mismatch")
length = struct.unpack_from("<I", data, 12)[0]
if data[16:20] != b"JSON":
    raise ValueError("Missing JSON chunk")
doc = json.loads(data[20 : 20 + length])
binary_start = 20 + length + 8
images = []
for image in doc.get("images", []):
    view = doc["bufferViews"][image["bufferView"]]
    offset = binary_start + view.get("byteOffset", 0)
    png = data[offset : offset + view["byteLength"]]
    if png[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Invalid embedded PNG")
    width, height = struct.unpack_from(">II", png, 16)
    images.append({"width": width, "height": height})
samplers = doc.get("samplers", [])
explicit_linear_no_mip = bool(samplers) and all(
    s.get("magFilter") == 9729 and s.get("minFilter") == 9729 for s in samplers
)
result = {
    "asset": str(path),
    "glb_version": 2,
    "samplers": samplers,
    "explicit_linear_no_mip": explicit_linear_no_mip,
    "embedded_images": images,
    "adaptive_4096x3306_atlas_embedded": any(i == {"width": 4096, "height": 3306} for i in images),
    "limitations": [
        "Static GLB JSON/PNG inspection only; no standard viewer was run.",
        "This smoke asset does not validate adaptive atlas UVs or chart-aware filtering.",
    ],
}
Path("outputs/step-08/glb-linear-sampler-diagnostic.json").write_text(
    json.dumps(result, indent=2) + "\n"
)
print(json.dumps(result, indent=2))
