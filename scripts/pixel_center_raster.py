"""Orthographic XYZ/Y-up triangle coverage at image pixel centers."""

import numpy as np


def raster(vertices: np.ndarray, faces: np.ndarray, width: int, height: int) -> np.ndarray:
    projected = np.empty((len(vertices), 2), np.float32)
    projected[:, 0] = (vertices[:, 0] + 1) * np.float32(width / 2)
    projected[:, 1] = (1 - vertices[:, 1]) * np.float32(height / 2)
    result = np.zeros((height, width), bool)
    for face in faces:
        a, b, c = projected[face]
        area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(area) < 1e-8:
            continue
        left = max(0, int(np.floor(min(a[0], b[0], c[0]))))
        right = min(width - 1, int(np.ceil(max(a[0], b[0], c[0]))))
        top = max(0, int(np.floor(min(a[1], b[1], c[1]))))
        bottom = min(height - 1, int(np.ceil(max(a[1], b[1], c[1]))))
        if left > right or top > bottom:
            continue
        yy, xx = np.mgrid[top : bottom + 1, left : right + 1].astype(np.float32)
        xx += 0.5
        yy += 0.5
        ab = (b[0] - a[0]) * (yy - a[1]) - (b[1] - a[1]) * (xx - a[0])
        bc = (c[0] - b[0]) * (yy - b[1]) - (c[1] - b[1]) * (xx - b[0])
        ca = (a[0] - c[0]) * (yy - c[1]) - (a[1] - c[1]) * (xx - c[0])
        inside = (
            (ab >= 0) & (bc >= 0) & (ca >= 0) if area > 0 else (ab <= 0) & (bc <= 0) & (ca <= 0)
        )
        result[top : bottom + 1, left : right + 1] |= inside
    return result
