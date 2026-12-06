"""Package real Rust implicit mesh outputs and comparable Step 06/07 evidence."""

import json
import sys
from pathlib import Path
import cv2
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from object_geometry_reference import save_geometry, validate_geometry

layers = int(sys.argv[1]) if len(sys.argv) > 1 else 96
if layers not in (96, 128, 192, 256):
    raise ValueError("Unsupported benchmark resolution")
root = Path("outputs/step-07-refined")
volume_root = Path("outputs/step-06-refined")
report = json.loads((root / f"geometry-{layers}-report.json").read_text(encoding="utf-8"))
volume_report = json.loads(
    (volume_root / f"volume-{layers}-report.json").read_text(encoding="utf-8")
)
vertices = np.fromfile(root / f"geometry-{layers}-positions-f32.bin", np.float32).reshape(-1, 3)
faces = np.fromfile(root / f"geometry-{layers}-faces-u32.bin", np.uint32).reshape(-1, 3)
if len(vertices) != report["vertices"] or len(faces) != report["faces"]:
    raise ValueError("Rust buffer/report mismatch")
mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False, validate=False)
normals = np.asarray(mesh.vertex_normals, dtype=np.float32)
output = root / str(layers)
output.mkdir(parents=True, exist_ok=True)
data = {
    "method": report["method"],
    "quality": "continuous_implicit_reference",
    "bounds_min": [-1, -1, -1],
    "bounds_max": [1, 1, 1],
    "vertices": len(vertices),
    "faces": len(faces),
    "normals": True,
    "uv": False,
    "index_bits": 32,
    "source_volume_report": str(volume_root / f"volume-{layers}-report.json"),
    "inferred_geometry": True,
    "rust_validation": report["validation"],
    "rust_extraction_ms": report["extraction_ms"],
    "rust_peak_native_rss_bytes": report["peak_native_process_rss_bytes"],
}

count = 256 * 384 * layers
bits = np.fromfile(volume_root / f"occupancy-{layers}-yxz.bits", np.uint8)
volume = np.unpackbits(bits, bitorder="little")[:count].reshape(384, 256, layers).astype(bool)
if int(volume.sum()) != volume_report["occupied"]:
    raise ValueError("Occupancy count mismatch")
np.savez_compressed(
    volume_root / f"object-volume-{layers}.npz",
    occupancy=volume,
    axis_order="YXZ",
    method="single_view_continuous_implicit_proxy",
    voxel_size=1.0,
)
save_geometry(vertices, faces, normals, data, output, preview_volume=volume)
front = volume.any(axis=2).astype(np.uint8) * 255
projections = {
    "front": front,
    "back": np.fliplr(front),
    "left": volume.any(axis=1).astype(np.uint8).T * 255,
    "right": np.fliplr(volume.any(axis=1).astype(np.uint8).T) * 255,
    "top": volume.any(axis=0).astype(np.uint8) * 255,
    "bottom": np.flipud(volume.any(axis=0).astype(np.uint8)) * 255,
}
for name, image in projections.items():
    if not cv2.imwrite(str(volume_root / f"projection-{layers}-{name}.png"), image):
        raise IOError(name)
source = cv2.imread("outputs/step-06/object-volume-front.png", cv2.IMREAD_GRAYSCALE) > 127
pixels = np.empty((len(vertices), 2), np.float32)
pixels[:, 0] = (vertices[:, 0] + 1) * 128
pixels[:, 1] = (1 - vertices[:, 1]) * 192
raster = np.zeros((384, 256), np.uint8)
for face in faces:
    cv2.fillConvexPoly(raster, np.rint(pixels[face]).astype(np.int32), 1)
estimated = raster != 0
intersection = int(np.count_nonzero(source & estimated))
union = int(np.count_nonzero(source | estimated))
difference = np.full((384, 256, 3), 24, np.uint8)
difference[source & estimated] = (180, 180, 180)
difference[source & ~estimated] = (0, 0, 255)
difference[~source & estimated] = (255, 80, 0)
cv2.imwrite(str(output / "silhouette-difference.png"), difference)
data["front_silhouette_iou_common_rasterizer"] = intersection / union
data["silhouette_false_negative_pixels"] = int(np.count_nonzero(source & ~estimated))
data["silhouette_false_positive_pixels"] = int(np.count_nonzero(~source & estimated))
data["volume_occupied_voxels"] = int(volume.sum())
data["reference_mask_pixels"] = int(np.count_nonzero(source))
with np.load("outputs/step-07/object-geometry.npz", allow_pickle=False) as baseline:
    base_vertices = baseline["vertices"]
distances = cKDTree(base_vertices).query(vertices, workers=1)[0]
data["baseline_surface_deviation_mean_world_units"] = float(distances.mean())
data["baseline_surface_deviation_max_world_units"] = float(distances.max())
base_report = json.loads(Path("outputs/step-07/object-geometry-report.json").read_text())
data["baseline_signed_volume"] = base_report["validation"]["signed_volume"]
data["signed_volume_change_fraction"] = (
    report["validation"]["signed_volume"] / data["baseline_signed_volume"] - 1
)
data["python_validation"] = validate_geometry(vertices, faces, normals)
(output / "object-geometry-report.json").write_text(
    json.dumps(data, indent=2) + "\n", encoding="utf-8"
)
summary = {
    "layers": layers,
    "vertices": len(vertices),
    "faces": len(faces),
    "iou": data["front_silhouette_iou_common_rasterizer"],
    "rust_valid": report["validation"]["valid"],
    "python_valid": data["python_validation"]["valid"],
    "mean_surface_deviation": data["baseline_surface_deviation_mean_world_units"],
    "signed_volume_change_fraction": data["signed_volume_change_fraction"],
}
print(json.dumps(summary, indent=2))
