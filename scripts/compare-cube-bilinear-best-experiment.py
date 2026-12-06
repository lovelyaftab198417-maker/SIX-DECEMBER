"""Compare the isolated cube contour experiment with frozen tetrahedra at 96 layers."""

import json
import time
from pathlib import Path

import cv2
import numpy as np
import trimesh
from scipy.spatial import cKDTree

from object_geometry_reference import _preview
from pixel_center_raster import raster

root = Path("outputs/step-07")
vertices = np.fromfile(
    root / "cube-bilinear-best-experimental-positions-f32.bin", np.float32
).reshape(-1, 3)
faces = np.fromfile(root / "cube-bilinear-best-experimental-faces-u32.bin", np.uint32).reshape(
    -1, 3
)
base_vertices = np.fromfile(root / "rust-original-positions-f32.bin", np.float32).reshape(-1, 3)
base_faces = np.fromfile(root / "rust-original-faces-u32.bin", np.uint32).reshape(-1, 3)
mask = cv2.imread("outputs/step-06-refined/source-front-panel.png", cv2.IMREAD_GRAYSCALE) > 127
if mask.shape != (384, 256):
    raise ValueError("Wrong front source panel")
started = time.perf_counter()
predicted = raster(vertices, faces, 256, 384)
intersection = int(np.count_nonzero(mask & predicted))
union = int(np.count_nonzero(mask | predicted))
cube_to_base = cKDTree(base_vertices).query(vertices, workers=1)[0]
base_to_cube = cKDTree(vertices).query(base_vertices, workers=1)[0]
mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False, validate=False)
normals = np.asarray(mesh.vertex_normals, dtype=np.float32)
_preview(
    vertices,
    faces,
    root / "cube-bilinear-best-experimental-solid-flat.png",
    wireframe=False,
    normals=None,
)
_preview(
    vertices,
    faces,
    root / "cube-bilinear-best-experimental-solid-smooth.png",
    wireframe=False,
    normals=normals,
)
_preview(
    vertices,
    faces,
    root / "cube-bilinear-best-experimental-wireframe-full.png",
    wireframe=True,
    sample=False,
)
report = json.loads((root / "cube-bilinear-best-experimental-report.json").read_text())
baseline = json.loads((root / "object-geometry-rust-original-report.json").read_text())["geometry"]
result = {
    "source": "unchanged_96_layer_production_v1_binary_field",
    "rasterizer": "pixel_center_v1",
    "front_intersection": intersection,
    "front_union": union,
    "front_iou": intersection / union,
    "false_positive_pixels": int(np.count_nonzero(predicted & ~mask)),
    "false_negative_pixels": int(np.count_nonzero(mask & ~predicted)),
    "cube_to_tetra_nearest_vertex_mean_world": float(cube_to_base.mean()),
    "cube_to_tetra_nearest_vertex_max_world": float(cube_to_base.max()),
    "tetra_to_cube_nearest_vertex_mean_world": float(base_to_cube.mean()),
    "tetra_to_cube_nearest_vertex_max_world": float(base_to_cube.max()),
    "signed_volume_change_fraction": report["validation"]["signed_volume"]
    / baseline["validation"]["signed_volume"]
    - 1,
    "triangles_removed": baseline["faces"] - report["faces"],
    "comparison_and_preview_ms": (time.perf_counter() - started) * 1000,
    "limitations": [
        "Nearest-vertex deviation is not an exact Hausdorff surface distance.",
        "The extractor remains experimental; interior connectivity is unresolved; case 129 differs from the tetra reference.",
    ],
}
(root / "cube-bilinear-best-experimental-comparison.json").write_text(
    json.dumps(result, indent=2) + "\n"
)
print(json.dumps(result, indent=2))
