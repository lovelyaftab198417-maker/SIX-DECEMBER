"""Synthetic face-centroid textured mesh preview; diagnostic, not a renderer QA gate."""

import sys
from pathlib import Path

import cv2
import numpy as np


def render(name: str) -> Path:
    root = Path("outputs/step-08")
    geometry = Path("outputs/step-07")
    vertices = np.fromfile(geometry / "rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
    faces = np.fromfile(geometry / "rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
    uv = np.fromfile(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
    if len(faces) != len(uv):
        raise ValueError("Mesh and UV face counts differ")
    image = cv2.imread(str(root / f"v1-chart-adaptive-{name}-atlas.png"), cv2.IMREAD_UNCHANGED)
    if image is None or image.shape[2] != 4:
        raise ValueError("RGBA atlas missing")
    height, width = image.shape[:2]
    world = vertices[faces]
    normal = np.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0])
    center = world.mean(axis=1)
    facing = np.einsum("ij,ij->i", normal, np.array([0.0, 0.0, -3.0]) - center) > 0
    uv_center = uv.mean(axis=1)
    ax = np.rint(uv_center[:, 0] * width).astype(np.int32).clip(0, width - 1)
    ay = np.rint((1 - uv_center[:, 1]) * height).astype(np.int32).clip(0, height - 1)
    color = image[ay, ax]
    selected = np.flatnonzero(facing & (color[:, 3] > 0))
    selected = selected[np.argsort(center[selected, 2])[::-1]]
    result = np.full((512, 512, 3), (24, 24, 24), np.uint8)
    for face_id in selected:
        points = world[face_id]
        depth = points[:, 2] + 3.0
        if np.any(depth <= 0.1):
            continue
        xy = np.stack(
            (250.0 * points[:, 0] / depth + 128.0, -250.0 * points[:, 1] / depth + 128.0), axis=1
        )
        xy = np.rint(xy * 2).astype(np.int32)
        if (
            xy[:, 0].max() < 0
            or xy[:, 0].min() >= 512
            or xy[:, 1].max() < 0
            or xy[:, 1].min() >= 512
        ):
            continue
        cv2.fillConvexPoly(result, xy, color[face_id, :3].tolist())
    path = root / f"v1-chart-adaptive-{name}-mesh-preview.png"
    if not cv2.imwrite(str(path), result):
        raise IOError("Preview write failed")
    return path


if __name__ == "__main__":
    for item in sys.argv[1:] or ["checkerboard", "gradient"]:
        print(render(item))
