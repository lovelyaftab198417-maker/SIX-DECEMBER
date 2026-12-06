"""Software textured mesh preview using perspective-correct UV and a depth buffer."""

import sys
from pathlib import Path

import cv2
import numpy as np


def render(name: str) -> Path:
    root = Path("outputs/step-08")
    geom = Path("outputs/step-07")
    vertices = np.fromfile(geom / "rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
    faces = np.fromfile(geom / "rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
    uvs = np.fromfile(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
    if len(faces) != len(uvs):
        raise ValueError("Mesh face and UV counts differ")
    atlas = cv2.imread(str(root / f"v1-chart-adaptive-{name}-atlas.png"), cv2.IMREAD_UNCHANGED)
    if atlas is None or atlas.shape[2] != 4:
        raise ValueError("RGBA texture atlas missing")
    world = vertices[faces]
    z = world[:, :, 2] + 3.0
    normal = np.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0])
    center = world.mean(axis=1)
    front = np.einsum("ij,ij->i", normal, np.array([0.0, 0.0, -3.0]) - center) > 0
    screen = np.empty((len(faces), 3, 2), np.float32)
    screen[:, :, 0] = (250 * world[:, :, 0] / z + 128) * 2
    screen[:, :, 1] = (-250 * world[:, :, 1] / z + 128) * 2
    output = np.full((512, 512, 3), 24, np.uint8)
    zbuffer = np.full((512, 512), np.inf, np.float32)
    atlas_h, atlas_w = atlas.shape[:2]
    rendered_faces = 0
    for face_id in np.flatnonzero(front & np.all(z > 0.1, axis=1)):
        p = screen[face_id]
        x0 = max(0, int(np.ceil(p[:, 0].min())))
        x1 = min(511, int(np.floor(p[:, 0].max())))
        y0 = max(0, int(np.ceil(p[:, 1].min())))
        y1 = min(511, int(np.floor(p[:, 1].max())))
        if x0 > x1 or y0 > y1:
            continue
        a, b, c = p.astype(np.float64)
        det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(det) < 1e-10:
            continue
        yy, xx = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
        u = ((xx - a[0]) * (c[1] - a[1]) - (yy - a[1]) * (c[0] - a[0])) / det
        v = ((b[0] - a[0]) * (yy - a[1]) - (b[1] - a[1]) * (xx - a[0])) / det
        weights = np.stack((1 - u - v, u, v), axis=-1)
        inside = np.all(weights >= -1e-6, axis=-1)
        if not inside.any():
            continue
        inv_z = np.sum(weights / z[face_id], axis=-1)
        valid = inside & (inv_z > 0)
        depth = np.where(valid, 1 / np.maximum(inv_z, 1e-12), np.inf)
        region = zbuffer[y0 : y1 + 1, x0 : x1 + 1]
        valid &= depth < region
        if not valid.any():
            continue
        corrected = weights / z[face_id]
        corrected /= np.maximum(inv_z[..., None], 1e-12)
        uv = np.sum(corrected[..., None] * uvs[face_id], axis=2)
        tx = np.rint(uv[..., 0] * atlas_w).astype(np.int32).clip(0, atlas_w - 1)
        ty = np.rint((1 - uv[..., 1]) * atlas_h).astype(np.int32).clip(0, atlas_h - 1)
        color = atlas[ty, tx]
        valid &= color[..., 3] > 0
        if not valid.any():
            continue
        output[y0 : y1 + 1, x0 : x1 + 1][valid] = color[..., :3][valid]
        region[valid] = depth[valid]
        rendered_faces += 1
    path = root / f"v1-chart-adaptive-{name}-textured-render.png"
    if not cv2.imwrite(str(path), output):
        raise IOError("Textured render write failed")
    print(f"{path} rasterized_faces={rendered_faces}")
    return path


if __name__ == "__main__":
    for item in sys.argv[1:] or ["checkerboard", "gradient"]:
        render(item)
