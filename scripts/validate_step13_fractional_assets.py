"""Independently parse saved experimental GLBs against candidate indexed geometry."""

import json
import mmap
import struct
from pathlib import Path

import numpy as np
from PIL import Image
from io import BytesIO
import validate_final_object_assets as baseline

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs/step-13"
BASE = OUT / "fractional-surface-v1-aligned-experimental.glb"

with BASE.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
    json_len = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20 : 20 + json_len])
    primitive = doc["meshes"][0]["primitives"][0]

    def array(index, dtype, columns):
        accessor = doc["accessors"][index]
        view = doc["bufferViews"][accessor["bufferView"]]
        return (
            np.frombuffer(
                data,
                dtype=dtype,
                count=accessor["count"] * columns,
                offset=28 + json_len + view["byteOffset"],
            )
            .reshape(-1, columns)
            .copy()
        )

    baseline.SOURCE_POS = array(primitive["attributes"]["POSITION"], "<f4", 3)
    baseline.SOURCE_FACES = array(primitive["indices"], "<u4", 1).reshape(-1, 3)

baseline.OUT = OUT
assets = [
    baseline.inspect("fractional-surface-v1-aligned-experimental.glb"),
    baseline.inspect("fractional-surface-material-experimental.glb"),
    baseline.inspect("fractional-surface-rig-fixture-experimental.glb", rigged=True),
    baseline.inspect("fractional-surface-synthetic-texture-experimental.glb", textured=True),
]
reports = [
    json.loads((OUT / f"fractional-surface-{mode}-integration.json").read_text(encoding="utf-8"))
    for mode in ("geometry", "material", "rig", "texture")
]
fingerprints = [report["geometry_fingerprint"] for report in reports]
assert len(set(fingerprints)) == 1
assert reports[3]["uv_geometry_fingerprint"] == fingerprints[0]
assert all(report["source_occupancy_difference_voxels"] == 0 for report in reports)
assert (
    assets[1]["material_valid"]
    and assets[2]["rigged"]
    and assets[3]["visible_synthetic_texels"] > 0
)
with (OUT / "fractional-surface-material-experimental.glb").open("rb") as material_file, mmap.mmap(
    material_file.fileno(), 0, access=mmap.ACCESS_READ
) as material_data:
    length = struct.unpack_from("<I", material_data, 12)[0]
    material_doc = json.loads(material_data[20 : 20 + length])
    pbr = material_doc["materials"][0]["pbrMetallicRoughness"]
    assert np.allclose(pbr["baseColorFactor"], [0.4, 0.7, 0.9, 1.0])
    assert np.isclose(pbr["roughnessFactor"], 0.42)
    assert np.isclose(pbr["metallicFactor"], 0.25)
with (OUT / "fractional-surface-synthetic-texture-experimental.glb").open(
    "rb"
) as texture_file, mmap.mmap(texture_file.fileno(), 0, access=mmap.ACCESS_READ) as texture_data:
    length = struct.unpack_from("<I", texture_data, 12)[0]
    texture_doc = json.loads(texture_data[20 : 20 + length])
    view = texture_doc["bufferViews"][texture_doc["images"][0]["bufferView"]]
    offset = 28 + length + view["byteOffset"]
    with Image.open(BytesIO(texture_data[offset : offset + view["byteLength"]])) as atlas:
        alpha = np.array(atlas.getchannel("A"))
    transparent_texels = int(np.count_nonzero(alpha == 0))
    assert (
        transparent_texels > 0 and np.count_nonzero(alpha) == assets[3]["visible_synthetic_texels"]
    )

result = {
    "status": "structural_and_synthetic_fixture_pass",
    "candidate_fingerprint": fingerprints[0],
    "source_occupancy_difference_voxels": 0,
    "assets": assets,
    "synthetic_atlas_transparent_texels": transparent_texels,
    "material_fixture_values_verified": True,
    "limitations": [
        "Synthetic texture is not the original source photograph.",
        "trimesh parsing is not an interactive standard glTF viewer test.",
        "Rigid skin structure was checked; deformation was not viewed.",
    ],
}
path = OUT / "fractional-surface-assets-validation.json"
path.write_text(json.dumps(result, indent=2), encoding="utf-8")
print(
    json.dumps(
        {
            "status": result["status"],
            "assets": len(assets),
            "triangles_each": [asset["triangles"] for asset in assets],
            "visible_synthetic_texels": assets[3]["visible_synthetic_texels"],
        },
        indent=2,
    )
)
