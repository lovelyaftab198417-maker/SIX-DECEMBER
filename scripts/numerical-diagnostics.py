"""Diagnostic-only Step 06/07 error isolation; does not modify either reconstruction path."""

import json
from pathlib import Path
import cv2
import numpy as np
from pixel_center_raster import raster

out = Path("outputs/step-07-refined/diagnostics")
out.mkdir(parents=True, exist_ok=True)


def bounds(mask):
    kernel = np.ones((3, 3), np.uint8)
    edge = mask & ~(cv2.erode(mask.astype(np.uint8), kernel) != 0)
    return edge


def metrics(reference, estimate):
    reference = reference.astype(bool)
    estimate = estimate.astype(bool)
    intersection = int(np.count_nonzero(reference & estimate))
    union = int(np.count_nonzero(reference | estimate))
    false_positive = int(np.count_nonzero(~reference & estimate))
    false_negative = int(np.count_nonzero(reference & ~estimate))
    ref_edge = bounds(reference)
    est_edge = bounds(estimate)
    if ref_edge.any() and est_edge.any():
        ref_distance = cv2.distanceTransform(
            (~ref_edge).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        est_distance = cv2.distanceTransform(
            (~est_edge).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        distances = np.concatenate((ref_distance[est_edge], est_distance[ref_edge]))
        mean_deviation = float(distances.mean())
        max_deviation = float(distances.max())
    else:
        mean_deviation = max_deviation = 0.0
    return {
        "intersection": intersection,
        "union": union,
        "iou": intersection / union if union else 1.0,
        "precision": (
            intersection / (intersection + false_positive) if intersection + false_positive else 1.0
        ),
        "recall": (
            intersection / (intersection + false_negative) if intersection + false_negative else 1.0
        ),
        "false_positive": false_positive,
        "false_negative": false_negative,
        "symmetric_boundary_deviation_mean_px": mean_deviation,
        "symmetric_boundary_deviation_max_px": max_deviation,
    }


def comparison(name, reference, estimate):
    image = np.zeros((*reference.shape, 3), np.uint8)
    image[reference & estimate] = (190, 190, 190)
    image[~reference & estimate] = (255, 80, 0)
    image[reference & ~estimate] = (0, 0, 255)
    if not cv2.imwrite(str(out / f"{name}-difference.png"), image):
        raise IOError(name)
    return metrics(reference, estimate)


def mesh_masks():
    root = Path("outputs/step-07")
    refined = Path("outputs/step-07-refined")
    result = {}
    for name, positions, faces in [
        (
            "baseline",
            root / "rust-original-positions-f32.bin",
            root / "rust-original-faces-u32.bin",
        ),
        (
            "refined",
            refined / "geometry-96-positions-f32.bin",
            refined / "geometry-96-faces-u32.bin",
        ),
    ]:
        vertices = np.fromfile(positions, np.float32).reshape(-1, 3)
        triangles = np.fromfile(faces, np.uint32).reshape(-1, 3)
        projection_path = out / f"{name}-pixel-center-projection.png"
        saved = (
            cv2.imread(str(projection_path), cv2.IMREAD_GRAYSCALE)
            if projection_path.exists()
            and projection_path.stat().st_mtime
            >= max(positions.stat().st_mtime, faces.stat().st_mtime)
            else None
        )
        result[name] = (saved != 0) if saved is not None else raster(vertices, triangles, 256, 384)
        if saved is None:
            cv2.imwrite(str(projection_path), result[name].astype(np.uint8) * 255)
        projected = np.empty((len(vertices), 2), np.float32)
        projected[:, 0] = (vertices[:, 0] + 1) * 128
        projected[:, 1] = (1 - vertices[:, 1]) * 192
        rounded = np.zeros((384, 256), np.uint8)
        for face in triangles:
            cv2.fillConvexPoly(rounded, np.rint(projected[face]).astype(np.int32), 1)
        result[f"{name}_rounded"] = rounded != 0
    return result


def synthetic():
    width, height = 32, 48
    shapes = {}
    rectangle = np.zeros((height, width), bool)
    rectangle[5:31, 4:23] = 1
    shapes["rectangle"] = rectangle
    circle = np.zeros((height, width), np.uint8)
    cv2.circle(circle, (16, 22), 12, 1, -1)
    shapes["circle"] = circle.astype(bool)
    thin = np.zeros((height, width), bool)
    thin[3:45, 15] = 1
    shapes["one_pixel_thin"] = thin
    hollow = rectangle.copy()
    hollow[12:25, 10:18] = 0
    shapes["hollow"] = hollow
    border = np.zeros((height, width), bool)
    border[:8, :7] = 1
    shapes["viewport_border"] = border
    results = {}
    for name, mask in shapes.items():
        vertices = []
        faces = []
        for y, x in np.argwhere(mask):
            base = len(vertices)
            for px, py in [(x, y), (x + 1, y), (x + 1, y + 1), (x, y + 1)]:
                vertices.append([px * 2 / width - 1, 1 - py * 2 / height, 0])
            faces.extend([[base, base + 1, base + 2], [base, base + 2, base + 3]])
        image = raster(
            np.asarray(vertices, np.float32), np.asarray(faces, np.uint32), width, height
        )
        results[name] = comparison(f"synthetic-{name}", mask, image)
        if results[name]["iou"] != 1.0:
            raise AssertionError(f"Synthetic raster failure: {name}")
    return results


original = cv2.imread("outputs/step-06-refined/source-front-panel.png", cv2.IMREAD_GRAYSCALE)
if original is None or original.shape != (384, 256):
    raise ValueError("Verified source front panel is missing")
original_mask = original > 127
resampled = (
    cv2.resize(original_mask.astype(np.uint8), (256, 384), interpolation=cv2.INTER_NEAREST) != 0
)
baseline_volume = np.load("outputs/step-06/object-volume.npz", allow_pickle=False)["occupancy"]
baseline_projection = baseline_volume.any(axis=2)
refined_bits = np.fromfile("outputs/step-06-refined/occupancy-96-yxz.bits", np.uint8)
refined_volume = (
    np.unpackbits(refined_bits, bitorder="little")[: 384 * 256 * 96]
    .reshape(384, 256, 96)
    .astype(bool)
)
refined_projection = refined_volume.any(axis=2)
mesh = mesh_masks()
result = {
    "conventions": {
        "source_image": "user supplied projection composite front crop, 256x384 grayscale >127",
        "source_crop": "x=10..265, y=10..393 from 392x520 composite",
        "output_image": "256x384",
        "source_to_output_scale_xy": [1, 1],
        "aspect_stretch_factor": 1,
        "world": "right-handed XYZ, Y up; image row zero maps to maximum Y",
        "voxel_centers": "bounds_min + (index+0.5)*spacing",
        "mesh_pixel_projection": "x=(world_x+1)*128, y=(1-world_y)*192",
        "coverage": "pixel center at (integer_x+0.5,integer_y+0.5)",
    },
    "synthetic_pixel_center": synthetic(),
    "A_original_vs_resampled_256": comparison("A-original-resampled", original_mask, resampled),
    "A_resampled_vs_baseline_front_256": comparison(
        "A-resampled-baseline", resampled, baseline_projection
    ),
    "B_resampled_vs_baseline_volume": comparison(
        "B-baseline-volume", resampled, baseline_projection
    ),
    "B_resampled_vs_refined_volume": comparison("B-refined-volume", resampled, refined_projection),
    "C_baseline_volume_vs_baseline_mesh": comparison(
        "C-baseline-mesh", baseline_projection, mesh["baseline"]
    ),
    "C_refined_volume_vs_refined_mesh": comparison(
        "C-refined-mesh", refined_projection, mesh["refined"]
    ),
    "D_original_resampled_vs_baseline_mesh": comparison(
        "D-baseline-end-to-end", resampled, mesh["baseline"]
    ),
    "D_original_resampled_vs_refined_mesh": comparison(
        "D-refined-end-to-end", resampled, mesh["refined"]
    ),
    "rounded_vertex_rasterizer": {
        "baseline": comparison(
            "rasterizer-rounded-baseline", baseline_projection, mesh["baseline_rounded"]
        ),
        "refined": comparison(
            "rasterizer-rounded-refined", refined_projection, mesh["refined_rounded"]
        ),
    },
}

original_u8 = original_mask.astype(np.uint8) * 255
original_depth = cv2.distanceTransform(
    cv2.copyMakeBorder(original_u8, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0),
    cv2.DIST_L2,
    cv2.DIST_MASK_PRECISE,
)[1:-1, 1:-1]
original_depth = original_depth / max(1.0, float(original_depth.max()))
legacy_depth = cv2.resize(original_depth, (256, 384), interpolation=cv2.INTER_LINEAR)
refined_depth = np.fromfile(
    "outputs/step-06-refined/relative-thickness-f32.bin", np.float32
).reshape(384, 256)
z = np.abs(np.arange(96, dtype=np.float32) - (96 - 1) / 2)


def count(depth, formula):
    half = 0.5 + depth * (47.5 if formula == "legacy" else 48) * 0.92
    return int(np.count_nonzero(resampled[:, :, None] & (z[None, None, :] <= half[:, :, None])))


counts = {
    f"{depth}_depth_{formula}_half": count(values, formula)
    for depth, values in [("legacy", legacy_depth), ("refined", refined_depth)]
    for formula in ["legacy", "refined"]
}
voxel_size = 8 / (256 * 384 * 96)
baseline_geometry = json.loads(
    Path("outputs/step-07/object-geometry-rust-original-report.json").read_text()
)["geometry"]
refined_geometry = json.loads(Path("outputs/step-07-refined/geometry-96-report.json").read_text())[
    "validation"
]
base_signed = baseline_geometry["validation"]["signed_volume"]
new_signed = refined_geometry["signed_volume"]
result["volume_drift"] = {
    "factorial_occupancy_counts": counts,
    "actual_baseline_occupied": int(baseline_volume.sum()),
    "actual_refined_occupied": int(refined_volume.sum()),
    "baseline_vs_refined_voxel_xor": int(np.count_nonzero(baseline_volume ^ refined_volume)),
    "voxel_volume_world_units": voxel_size,
    "baseline_voxelized_volume": int(baseline_volume.sum()) * voxel_size,
    "refined_voxelized_volume": int(refined_volume.sum()) * voxel_size,
    "baseline_mesh_signed_volume": base_signed,
    "refined_mesh_signed_volume": new_signed,
    "baseline_mesh_minus_voxels": base_signed - int(baseline_volume.sum()) * voxel_size,
    "refined_mesh_minus_voxels": new_signed - int(refined_volume.sum()) * voxel_size,
    "source_depth_mean_absolute_delta": float(np.mean(np.abs(legacy_depth - refined_depth))),
    "source_depth_max_absolute_delta": float(np.max(np.abs(legacy_depth - refined_depth))),
}
(out / "numerical-diagnostics.json").write_text(
    json.dumps(result, indent=2) + "\n", encoding="utf-8"
)
print(
    json.dumps(
        {
            "A": result["A_original_vs_resampled_256"],
            "B_refined": result["B_resampled_vs_refined_volume"],
            "C_refined": result["C_refined_volume_vs_refined_mesh"],
            "D_refined": result["D_original_resampled_vs_refined_mesh"],
            "rounded_rasterizer": result["rounded_vertex_rasterizer"],
            "volume_drift": result["volume_drift"],
        },
        indent=2,
    )
)
