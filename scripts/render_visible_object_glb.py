"""Create an opaque V1 GLB variant and its transparent-background software preview.

Uses only the saved GLB geometry and material. No user photograph is imported.
"""

import json
import mmap
import shutil
import struct
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "outputs/step-12/v1-indexed-geometry.glb"
OUT = ROOT / "outputs/step-13"
OUT.mkdir(parents=True, exist_ok=True)
GLB = OUT / "object-visible-fixed.glb"
PNG = OUT / "object-visible-transparent-preview.png"

with SOURCE.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 8)[0] == len(data)
    json_length = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20 : 20 + json_length])
    assert not doc["images"] and not doc["textures"]
    material = doc["materials"][0]
    assert material["pbrMetallicRoughness"]["baseColorFactor"][3] == 1.0
    assert material.get("alphaMode", "OPAQUE") == "OPAQUE"
    primitive = doc["meshes"][0]["primitives"][0]
    views, accessors = doc["bufferViews"], doc["accessors"]
    binary_start = 28 + json_length

    def read_accessor(index, dtype, columns):
        accessor = accessors[index]
        view = views[accessor["bufferView"]]
        return np.frombuffer(
            data,
            dtype=dtype,
            count=accessor["count"] * columns,
            offset=binary_start + view["byteOffset"],
        ).reshape(-1, columns)

    points = read_accessor(primitive["attributes"]["POSITION"], "<f4", 3)
    faces = read_accessor(primitive["indices"], "<u4", 1).ravel().reshape(-1, 3)
    assert len(faces) == 754_180 and np.isfinite(points).all()
    width, height = 1024, 1536
    minimum, maximum = points.min(axis=0), points.max(axis=0)
    scale = min((width - 80) / (maximum[0] - minimum[0]), (height - 80) / (maximum[1] - minimum[1]))
    center = (minimum + maximum) / 2
    xy = np.empty((len(points), 2), dtype=np.int32)
    xy[:, 0] = np.rint((points[:, 0] - center[0]) * scale + width / 2).astype(np.int32)
    xy[:, 1] = np.rint((center[1] - points[:, 1]) * scale + height / 2).astype(np.int32)
    depths = points[faces, 2].mean(axis=1)
    order = np.argsort(depths)[::-1]  # Farther +Z faces first; camera looks along +Z.
    base = np.array(material["pbrMetallicRoughness"]["baseColorFactor"][:3]) * 255
    image = np.zeros((height, width, 4), dtype=np.uint8)  # BGRA, transparent background.
    start = time.perf_counter()
    drawn = 0
    for face_id in order:
        ids = faces[face_id]
        contour = xy[ids]
        if (
            contour[:, 0].max() < 0
            or contour[:, 0].min() >= width
            or contour[:, 1].max() < 0
            or contour[:, 1].min() >= height
        ):
            continue
        a, b, c = points[ids]
        normal = np.cross(b - a, c - a)
        magnitude = np.linalg.norm(normal)
        if magnitude == 0:
            continue
        normal /= magnitude
        # Neutral directional preview light; does not change GLB material.
        shade = 0.48 + 0.45 * max(0.0, float(np.dot(normal, [-0.28, 0.36, -0.89])))
        rgb = np.clip(np.rint(base * shade), 0, 255).astype(np.uint8)
        cv2.fillConvexPoly(image, contour, (int(rgb[2]), int(rgb[1]), int(rgb[0]), 255))
        drawn += 1
    elapsed = (time.perf_counter() - start) * 1000
    alpha = image[:, :, 3]
    assert alpha.max() == 255 and alpha.min() == 0 and np.count_nonzero(alpha) > 0
    assert cv2.imwrite(str(PNG), image)
    report = {
        "source_glb": str(SOURCE.relative_to(ROOT)).replace("\\", "/"),
        "visible_glb": str(GLB.relative_to(ROOT)).replace("\\", "/"),
        "preview_png": str(PNG.relative_to(ROOT)).replace("\\", "/"),
        "source_triangles": len(faces),
        "rasterized_triangles": drawn,
        "preview_size": [width, height],
        "preview_alpha_min_max": [int(alpha.min()), int(alpha.max())],
        "opaque_object_pixels": int(np.count_nonzero(alpha)),
        "render_ms": round(elapsed, 2),
        "limitations": "Software orthographic preview from GLB geometry; no user photo, UV texture or standard GLB viewer.",
    }
    del a, b, c, ids, contour, points, faces

shutil.copyfile(SOURCE, GLB)
(OUT / "object-visible-preview-report.json").write_text(
    json.dumps(report, indent=2), encoding="utf-8"
)
print(json.dumps(report, indent=2))
