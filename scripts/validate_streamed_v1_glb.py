"""Independent structural and source-mapping audit for the saved V1 streaming GLB."""

import json
import mmap
import struct
from io import BytesIO
from pathlib import Path
import sys

import numpy as np
from PIL import Image

root = Path(__file__).resolve().parents[1]
kind = sys.argv[1] if len(sys.argv) > 1 else "transparent"
if kind not in {"transparent", "synthetic"}:
    raise SystemExit("Use transparent or synthetic")
name = "v1-streamed-synthetic-texture" if kind == "synthetic" else "v1-streamed-texture"
path = root / f"outputs/step-12/{name}.glb"
source_positions = np.memmap(
    root / "outputs/step-07/rust-original-positions-f32.bin", dtype="<f4", mode="r"
).reshape(-1, 3)
source_faces = np.memmap(
    root / "outputs/step-07/rust-original-faces-u32.bin", dtype="<u4", mode="r"
).reshape(-1, 3)

with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 4)[0] == 2
    assert struct.unpack_from("<I", data, 8)[0] == len(data)
    json_length = struct.unpack_from("<I", data, 12)[0]
    assert data[16:20] == b"JSON" and json_length % 4 == 0
    document = json.loads(data[20 : 20 + json_length])
    binary_start = 28 + json_length
    binary_length = struct.unpack_from("<I", data, 20 + json_length)[0]
    assert data[24 + json_length : binary_start] == b"BIN\0"
    assert binary_start + binary_length == len(data)
    assert document["buffers"][0]["byteLength"] == binary_length
    primitive = document["meshes"][0]["primitives"][0]
    accessors = document["accessors"]
    views = document["bufferViews"]

    def attribute(index, dtype, columns):
        accessor = accessors[index]
        view = views[accessor["bufferView"]]
        assert view["byteOffset"] % 4 == 0
        assert accessor["count"] * np.dtype(dtype).itemsize * columns == view["byteLength"]
        return np.frombuffer(
            data,
            dtype=dtype,
            count=accessor["count"] * columns,
            offset=binary_start + view["byteOffset"],
        ).reshape(-1, columns)

    positions = attribute(primitive["attributes"]["POSITION"], "<f4", 3)
    normals = attribute(primitive["attributes"]["NORMAL"], "<f4", 3)
    uv = attribute(primitive["attributes"]["TEXCOORD_0"], "<f4", 2)
    indices = attribute(primitive["indices"], "<u4", 1).ravel()
    assert len(source_faces) == 754_180
    assert len(positions) == len(indices) == len(source_faces) * 3
    assert np.array_equal(indices, np.arange(len(indices), dtype=np.uint32))
    matched = 0
    for start in range(0, len(source_faces), 16_384):
        end = min(start + 16_384, len(source_faces))
        assert np.array_equal(
            positions[start * 3 : end * 3], source_positions[source_faces[start:end].ravel()]
        )
        matched += end - start
    assert np.isfinite(normals).all() and np.isfinite(uv).all()
    assert ((uv >= 0) & (uv <= 1)).all()
    assert primitive["extras"]["geometryEvidence"] == "inferred"
    image = document["images"][0]
    view = views[image["bufferView"]]
    png = data[
        binary_start + view["byteOffset"] : binary_start + view["byteOffset"] + view["byteLength"]
    ]
    with Image.open(BytesIO(png)) as atlas:
        atlas.load()
        size = atlas.size
        mode = atlas.mode
        alpha_extrema = atlas.getchannel("A").getextrema()
        alpha_histogram = atlas.getchannel("A").histogram()
        visible_texels = sum(alpha_histogram[1:])
    assert visible_texels > 0 if kind == "synthetic" else visible_texels == 0
    report = {
        "status": "PASS",
        "source_faces_compared": matched,
        "glb_triangles": len(indices) // 3,
        "glb_vertices": len(positions),
        "uv_finite_and_in_bounds": True,
        "index_sequence_valid": True,
        "source_positions_exact": True,
        "png_size": size,
        "png_mode": mode,
        "visible_texels": visible_texels,
        "alpha_extrema": alpha_extrema,
        "material_alpha_mode": document["materials"][0]["alphaMode"],
    }
    del positions, normals, uv, indices, png

output = root / f"outputs/step-12/{name}-independent-validation.json"
output.write_text(json.dumps(report, indent=2), encoding="utf-8")
print(json.dumps(report, indent=2))
