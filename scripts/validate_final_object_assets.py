"""Step 13 native asset checks using existing NumPy, Pillow and trimesh dependencies.

This validates saved synthetic/native fixtures. It never treats a synthetic texture
as the missing original photograph or a file parse as visual quality acceptance.
"""

import hashlib
import json
import mmap
import struct
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image
import trimesh

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs/step-12"
SOURCE_POS = np.memmap(
    ROOT / "outputs/step-07/rust-original-positions-f32.bin", dtype="<f4", mode="r"
).reshape(-1, 3)
SOURCE_FACES = np.memmap(
    ROOT / "outputs/step-07/rust-original-faces-u32.bin", dtype="<u4", mode="r"
).reshape(-1, 3)


def inspect(name, textured=False, rigged=False):
    path = OUT / name
    with path.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
        assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 4)[0] == 2
        assert struct.unpack_from("<I", data, 8)[0] == len(data)
        json_len = struct.unpack_from("<I", data, 12)[0]
        assert json_len % 4 == 0 and data[16:20] == b"JSON"
        doc = json.loads(data[20 : 20 + json_len])
        bin_start = 28 + json_len
        bin_len = struct.unpack_from("<I", data, 20 + json_len)[0]
        assert data[24 + json_len : bin_start] == b"BIN\0"
        assert bin_start + bin_len == len(data) and doc["buffers"][0]["byteLength"] == bin_len
        views, accessors = doc["bufferViews"], doc["accessors"]

        def array(accessor_id, dtype, columns):
            acc = accessors[accessor_id]
            view = views[acc["bufferView"]]
            assert view["byteOffset"] % 4 == 0
            assert view["byteOffset"] + view["byteLength"] <= bin_len
            assert acc["count"] * np.dtype(dtype).itemsize * columns == view["byteLength"]
            return np.frombuffer(
                data,
                dtype=dtype,
                count=acc["count"] * columns,
                offset=bin_start + view["byteOffset"],
            ).reshape(-1, columns)

        primitives = doc["meshes"][0]["primitives"]
        assert len(primitives) == 1
        primitive = primitives[0]
        assert primitive["mode"] == 4 and primitive["extras"]["faceCount"] == len(SOURCE_FACES)
        assert primitive["extras"]["geometryEvidence"] == "inferred"
        assert doc["meshes"][0]["extras"]["geometryEvidence"]["inferredFaces"] == len(SOURCE_FACES)
        pos = array(primitive["attributes"]["POSITION"], "<f4", 3)
        normal = array(primitive["attributes"]["NORMAL"], "<f4", 3)
        uv = array(primitive["attributes"]["TEXCOORD_0"], "<f4", 2)
        indices = array(primitive["indices"], "<u4", 1).ravel()
        assert len(indices) == len(SOURCE_FACES) * 3
        assert len(pos) == len(normal) == len(uv)
        assert np.isfinite(pos).all() and np.isfinite(normal).all() and np.isfinite(uv).all()
        assert ((uv >= 0) & (uv <= 1)).all() and indices.max() < len(pos)
        compared = 0
        for start in range(0, len(SOURCE_FACES), 16_384):
            end = min(start + 16_384, len(SOURCE_FACES))
            selected = pos[indices[start * 3 : end * 3]]
            assert np.array_equal(selected, SOURCE_POS[SOURCE_FACES[start:end].ravel()])
            compared += end - start
        material = doc["materials"][primitive["material"]]
        pbr = material["pbrMetallicRoughness"]
        assert 0 <= pbr["metallicFactor"] <= 1 and 0 <= pbr["roughnessFactor"] <= 1
        visible_texels = None
        if textured:
            assert pbr["baseColorTexture"]["index"] == 0 and material["alphaMode"] == "BLEND"
            image = doc["images"][0]
            image_view = views[image["bufferView"]]
            png = data[
                bin_start
                + image_view["byteOffset"] : bin_start
                + image_view["byteOffset"]
                + image_view["byteLength"]
            ]
            with Image.open(BytesIO(png)) as atlas:
                atlas.load()
                assert atlas.mode == "RGBA" and atlas.size == (3476, 3472)
                visible_texels = sum(atlas.getchannel("A").histogram()[1:])
            assert visible_texels > 0
        else:
            assert not doc["images"]
        if rigged:
            assert doc["nodes"][0]["skin"] == 0 and len(doc["skins"]) == 1
            joints = array(primitive["attributes"]["JOINTS_0"], "<u2", 4)
            weights = array(primitive["attributes"]["WEIGHTS_0"], "<f4", 4)
            assert len(joints) == len(weights) == len(pos)
            assert np.isfinite(weights).all() and np.allclose(weights.sum(axis=1), 1.0)
            assert joints.max() < len(doc["skins"][0]["joints"])
            ibm = array(doc["skins"][0]["inverseBindMatrices"], "<f4", 16)
            assert len(ibm) == 1 and np.array_equal(ibm[0], np.eye(4, dtype="<f4").ravel())
        else:
            assert not doc["skins"]
        result = {
            "path": str(path.relative_to(ROOT)).replace("\\", "/"),
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "source_faces_exact": compared,
            "triangles": len(indices) // 3,
            "vertices": len(pos),
            "uv_finite_in_bounds": True,
            "material_valid": True,
            "rigged": rigged,
            "visible_synthetic_texels": visible_texels,
        }
        del pos, normal, uv, indices
        if rigged:
            del joints, weights, ibm
    scene = trimesh.load(path, force="scene")
    assert sum(len(geometry.faces) for geometry in scene.geometry.values()) == len(SOURCE_FACES)
    result["trimesh_readable"] = True
    return result


def main():
    assets = [
        inspect("v1-indexed-geometry.glb"),
        inspect("v1-indexed-rig.glb", rigged=True),
        inspect("v1-streamed-synthetic-texture.glb", textured=True),
    ]
    report = {
        "validation": "PARTIAL",
        "fixture": "saved V1 mesh and synthetic texture",
        "assets": assets,
        "passed": [
            "GLB chunks and buffer bounds",
            "all face positions match source",
            "finite attributes and valid indices",
            "embedded synthetic PNG decode",
            "material and rigid skin data",
            "independent trimesh parse",
        ],
        "pending": [
            "original source photo and segmentation",
            "standard viewer visual appearance and lighting",
            "animated skin deformation",
            "browser GPU memory",
            "full end-to-end image-to-GLB user flow",
            "official glTF 2.0 conformance validator",
        ],
    }
    output = ROOT / "outputs/step-13/final-object-asset-validation.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "validation": report["validation"],
                "assets": len(assets),
                "source_faces_checked_per_asset": len(SOURCE_FACES),
                "pending_gates": len(report["pending"]),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
