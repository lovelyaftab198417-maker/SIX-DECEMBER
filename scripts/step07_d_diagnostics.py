"""Step 07-D: diagnostic measurements and previews; production data is read-only."""

import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import trimesh

from object_geometry_reference import _preview, load_volume

OUT = Path("outputs/step-07-d")


def mesh_data():
    root = Path("outputs/step-07")
    vertices = np.fromfile(root / "rust-original-positions-f32.bin", np.float32).reshape(-1, 3)
    faces = np.fromfile(root / "rust-original-faces-u32.bin", np.uint32).reshape(-1, 3)
    return vertices, faces


def face_angles(vertices, faces):
    tri = vertices[faces]
    raw = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    normals = raw / np.maximum(np.linalg.norm(raw, axis=1, keepdims=True), 1e-30)
    edges = np.concatenate((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]])).copy()
    owners = np.tile(np.arange(len(faces), dtype=np.int32), 3)
    edges.sort(axis=1)
    _, inv, counts = np.unique(edges, axis=0, return_inverse=True, return_counts=True)
    if not np.all(counts == 2):
        raise ValueError("Mesh does not have exactly two faces per edge")
    order = np.argsort(inv, kind="stable")
    pair = owners[order].reshape(-1, 2)
    dot = np.einsum("ij,ij->i", normals[pair[:, 0]], normals[pair[:, 1]])
    angle = np.rad2deg(np.arccos(np.clip(dot, -1, 1)))
    return normals, {
        "mean_deg": float(angle.mean()),
        "p50_deg": float(np.median(angle)),
        "p95_deg": float(np.percentile(angle, 95)),
        "p99_deg": float(np.percentile(angle, 99)),
        "max_deg": float(angle.max()),
        "edges": len(angle),
    }


def slice_image(binary, path):
    image = np.where(binary, 235, 22).astype(np.uint8)
    if not cv2.imwrite(str(path), image):
        raise OSError(path)


def directional_roughness(volume):
    height, width, depth = volume.shape
    present = volume.any(axis=2)
    high = np.where(volume, np.arange(depth, dtype=np.int16)[None, None, :], -1).max(axis=2)
    z = -1 + (high.astype(np.float64) + 0.5) * 2 / depth
    out = {}
    for name, axis, spacing in (("x", 1, 2 / width), ("y", 0, 2 / height)):
        adjacent = np.take(present, np.arange(present.shape[axis] - 1), axis=axis) & np.take(
            present, np.arange(1, present.shape[axis]), axis=axis
        )
        delta = np.abs(np.diff(z, axis=axis))[adjacent]
        nonzero = delta[delta > 1e-8]
        out[name] = {
            "adjacent_pairs": int(len(delta)),
            "flat_pair_fraction": float(np.mean(delta < 1e-8)),
            "nonzero_step_median_world": float(np.median(nonzero)) if len(nonzero) else 0,
            "mean_abs_slope": float(np.mean(delta / spacing)),
        }
    row_median = np.array(
        [np.median(high[y, present[y]]) if present[y].any() else np.nan for y in range(height)]
    )
    runs = []
    start = 0
    for y in range(1, height + 1):
        if y == height or not np.isfinite(row_median[y]) or row_median[y] != row_median[start]:
            if np.isfinite(row_median[start]):
                runs.append(y - start)
            start = y
    out["horizontal_runs"] = {
        "max_equal_row_median_run": int(max(runs)) if runs else 0,
        "p95_run": float(np.percentile(runs, 95)) if runs else 0,
        "distinct_frontmost_z_layers": int(len(np.unique(high[present]))),
    }
    return out


def normal_preview(vertices, faces, normals, path):
    # Identical camera and image bounds as object_geometry_reference._preview.
    rotation = np.array([[0.84, 0, -0.54], [0.18, 0.94, 0.27], [0.51, -0.34, 0.79]], np.float32)
    xyz = vertices @ rotation.T
    xy = xyz[:, :2]
    low, high = xy.min(axis=0), xy.max(axis=0)
    scale = min(560 / max(0.001, high[0] - low[0]), 720 / max(0.001, high[1] - low[1]))
    points = np.rint((xy - low) * scale + [40, 40]).astype(np.int32)
    points[:, 1] = 800 - points[:, 1]
    colors = np.uint8(np.clip((normals @ rotation.T + 1) * 127.5, 0, 255))[:, ::-1]
    image = np.full((800, 640, 3), (19, 24, 31), np.uint8)
    zbuffer = np.full((800, 640), -np.inf, np.float32)
    for face in faces:
        tri = points[face]
        x0 = max(0, int(tri[:, 0].min()))
        x1 = min(639, int(tri[:, 0].max()))
        y0 = max(0, int(tri[:, 1].min()))
        y1 = min(799, int(tri[:, 1].max()))
        if x0 > x1 or y0 > y1:
            continue
        a, b, c = tri.astype(np.float64)
        denom = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(denom) < 1e-8:
            continue
        mask = np.zeros((y1 - y0 + 1, x1 - x0 + 1), np.uint8)
        cv2.fillConvexPoly(mask, tri - [x0, y0], 1)
        yy, xx = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
        u = ((xx - a[0]) * (c[1] - a[1]) - (yy - a[1]) * (c[0] - a[0])) / denom
        v = ((b[0] - a[0]) * (yy - a[1]) - (b[1] - a[1]) * (xx - a[0])) / denom
        depths = xyz[face, 2]
        z = depths[0] + u * (depths[1] - depths[0]) + v * (depths[2] - depths[0])
        region = zbuffer[y0 : y1 + 1, x0 : x1 + 1]
        visible = (mask != 0) & (z > region)
        region[visible] = z[visible]
        n = colors[face].astype(np.float32)
        color = np.uint8(
            np.clip(n[0] + u[..., None] * (n[1] - n[0]) + v[..., None] * (n[2] - n[0]), 0, 255)
        )
        image[y0 : y1 + 1, x0 : x1 + 1][visible] = color[visible]
    if not cv2.imwrite(str(path), image):
        raise OSError(path)


def main():
    OUT.mkdir(exist_ok=True)
    started = time.perf_counter()
    volume, _ = load_volume(
        Path("outputs/step-06/object-volume.npz"), Path("outputs/step-06/object-volume-report.json")
    )
    vertices, faces = mesh_data()
    normals, angles = face_angles(vertices, faces)
    mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False, validate=False)
    vertex_normals = np.asarray(mesh.vertex_normals, dtype=np.float32)
    # YXZ: the slices all retain their natural source-grid sample centers.
    slice_image(volume[:, :, 48], OUT / "slice-xy-center.png")
    slice_image(volume[:, 128, :], OUT / "slice-yz-center.png")
    slice_image(volume[192, :, :], OUT / "slice-xz-center.png")
    rough = directional_roughness(volume)
    _preview(vertices, faces, OUT / "solid-flat.png", wireframe=False, normals=None)
    _preview(vertices, faces, OUT / "solid-smooth.png", wireframe=False, normals=vertex_normals)
    normal_preview(vertices, faces, vertex_normals, OUT / "normal-map.png")
    report = {
        "source": "96-layer production V1",
        "vertices": len(vertices),
        "triangles": len(faces),
        "axis_order": "YXZ",
        "spacing_xyz": [2 / 256, 2 / 384, 2 / 96],
        "anisotropy_z_to_x": (2 / 96) / (2 / 256),
        "anisotropy_z_to_y": (2 / 96) / (2 / 384),
        "face_normal_discontinuity": angles,
        "frontmost_z_roughness": rough,
        "slice_positions": {"xy_z_index": 48, "yz_x_index": 128, "xz_y_index": 192},
        "elapsed_ms": (time.perf_counter() - started) * 1000,
        "limitations": [
            "Frontmost voxel index is a quantized proxy, not a measured physical surface.",
            "Normal shading comparison uses the same geometry and fixed camera; it cannot prove hidden shape accuracy.",
        ],
    }
    (OUT / "measurements.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


def synthetic():
    """Analytic category-neutral shapes sampled at the production grid spacing."""
    OUT.mkdir(exist_ok=True)
    y = 1 - (np.arange(384, dtype=np.float32) + 0.5) * (2 / 384)
    x = -1 + (np.arange(256, dtype=np.float32) + 0.5) * (2 / 256)
    z = -1 + (np.arange(96, dtype=np.float32) + 0.5) * (2 / 96)
    radius = 0.65
    sphere = (x[None, :, None] ** 2 + y[:, None, None] ** 2 + z[None, None, :] ** 2) <= radius**2
    cylinder = ((x[None, :, None] ** 2 + z[None, None, :] ** 2) <= (0.36**2)) & (
        np.abs(y[:, None, None]) <= 0.75
    )
    result = {}
    for name, volume in (("sphere", sphere), ("cylinder", cylinder)):
        rough = directional_roughness(volume)
        ycenter = 192
        slice_image(volume[ycenter], OUT / f"synthetic-{name}-xz.png")
        result[name] = {
            "grid_yxz": list(volume.shape),
            "occupied_voxels": int(volume.sum()),
            "frontmost_z_roughness": rough,
            "reference": "analytic object sampled at voxel centers; no reconstruction or surface extraction",
        }
    (OUT / "synthetic-reference.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    synthetic() if "--synthetic" in sys.argv else main()
