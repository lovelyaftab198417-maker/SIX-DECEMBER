"""Same-camera diagnostic of base linear, global mip, and chart-local filtering."""

import ctypes
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path("outputs/step-08")
GEOM = Path("outputs/step-07")
SIZE = 384


def memory():
    class C(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("faults", ctypes.c_ulong),
            ("peak_ws", ctypes.c_size_t),
            ("ws", ctypes.c_size_t),
            ("peak_paged", ctypes.c_size_t),
            ("paged", ctypes.c_size_t),
            ("peak_nonpaged", ctypes.c_size_t),
            ("nonpaged", ctypes.c_size_t),
            ("pagefile", ctypes.c_size_t),
            ("peak_pagefile", ctypes.c_size_t),
        ]

    c = C()
    c.cb = ctypes.sizeof(C)
    ctypes.windll.kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    ctypes.windll.psapi.GetProcessMemoryInfo.argtypes = (
        ctypes.c_void_p,
        ctypes.POINTER(C),
        ctypes.c_ulong,
    )
    ctypes.windll.psapi.GetProcessMemoryInfo.restype = ctypes.c_int
    if not ctypes.windll.psapi.GetProcessMemoryInfo(
        ctypes.windll.kernel32.GetCurrentProcess(), ctypes.byref(c), c.cb
    ):
        raise OSError("GetProcessMemoryInfo failed")
    return {"working_set": c.ws, "peak_working_set": c.peak_ws, "peak_commit": c.peak_pagefile}


def mix(level, chart, px, py, rects, atlas):
    """Premultiplied chart-local virtual mip, vectorized over one triangle tile."""
    x, y, w, h = map(int, rects[chart])
    scale = 1 << level
    mx = (np.clip(px, x, x + w - 1) + 0.5) / scale - 0.5
    my = (np.clip(py, y, y + h - 1) + 0.5) / scale - 0.5
    bx = np.floor(mx).astype(np.int32)
    by = np.floor(my).astype(np.int32)
    fx, fy = mx - bx, my - by
    output = np.zeros(px.shape + (4,), np.float32)
    for dx, dy, weight in (
        (0, 0, (1 - fx) * (1 - fy)),
        (1, 0, fx * (1 - fy)),
        (0, 1, (1 - fx) * fy),
        (1, 1, fx * fy),
    ):
        sx, sy = bx + dx, by + dy
        block = np.zeros_like(output)
        for oy in range(scale):
            for ox in range(scale):
                ax, ay = sx * scale + ox, sy * scale + oy
                valid = (ax >= x) & (ax < x + w) & (ay >= y) & (ay < y + h)
                safe_x = np.clip(ax, 0, atlas.shape[1] - 1)
                safe_y = np.clip(ay, 0, atlas.shape[0] - 1)
                color = atlas[safe_y, safe_x].astype(np.float32)
                alpha = np.where(valid, color[..., 3] / 255, 0)
                block[..., :3] += color[..., :3] * alpha[..., None]
                block[..., 3] += alpha
        output += block * (weight / (scale * scale))[..., None]
    rgb = np.divide(
        output[..., :3],
        output[..., 3, None],
        out=np.zeros_like(output[..., :3]),
        where=output[..., 3, None] > 0,
    )
    return np.concatenate((rgb, output[..., 3, None] * 255), axis=-1)


def sample(mode, level, chart, px, py, rects, atlas, mip):
    if mode == "C":
        return np.rint(mix(level, chart, px, py, rects, atlas)).clip(0, 255).astype(np.uint8)
    source = atlas if mode == "A" else mip[level]
    scale = 1 if mode == "A" else 1 << level
    map_x = ((px + 0.5) / scale - 0.5).astype(np.float32)
    map_y = ((py + 0.5) / scale - 0.5).astype(np.float32)
    if mode == "B":
        map_x = np.clip(map_x, 0, source.shape[1] - 1)
        map_y = np.clip(map_y, 0, source.shape[0] - 1)
    return cv2.remap(
        source,
        map_x,
        map_y,
        cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(0, 0, 0, 0),
    )


def render(mode, distance, level, vertices, faces, uvs, chart_ids, rects, atlas, mip):
    start = time.perf_counter()
    output = np.full((SIZE, SIZE, 3), 24, np.uint8)
    depth = np.full((SIZE, SIZE), np.inf, np.float32)
    world = vertices[faces]
    z = world[..., 2] + distance
    normal = np.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0])
    center = world.mean(axis=1)
    front = np.einsum("ij,ij->i", normal, np.array([0.0, 0.0, -distance]) - center) > 0
    screen = np.empty((len(faces), 3, 2), np.float32)
    screen[..., 0] = (250 * world[..., 0] / z + 128) * (SIZE / 256)
    screen[..., 1] = (-250 * world[..., 1] / z + 128) * (SIZE / 256)
    drawn = 0
    for fid in np.flatnonzero(front & np.all(z > 0.1, axis=1)):
        p = screen[fid].astype(np.float64)
        x0 = max(0, int(np.ceil(p[:, 0].min())))
        x1 = min(SIZE - 1, int(np.floor(p[:, 0].max())))
        y0 = max(0, int(np.ceil(p[:, 1].min())))
        y1 = min(SIZE - 1, int(np.floor(p[:, 1].max())))
        if x0 > x1 or y0 > y1:
            continue
        a, b, c = p
        det = np.linalg.det(np.column_stack((b - a, c - a)))
        if abs(det) < 1e-10:
            continue
        yy, xx = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
        u = ((xx - a[0]) * (c[1] - a[1]) - (yy - a[1]) * (c[0] - a[0])) / det
        v = ((b[0] - a[0]) * (yy - a[1]) - (b[1] - a[1]) * (xx - a[0])) / det
        weights = np.stack((1 - u - v, u, v), axis=-1)
        valid = np.all(weights >= -1e-6, axis=-1)
        if not valid.any():
            continue
        inv_z = np.sum(weights / z[fid], axis=-1)
        d = np.where(inv_z > 0, 1 / np.maximum(inv_z, 1e-12), np.inf)
        region = depth[y0 : y1 + 1, x0 : x1 + 1]
        valid &= d < region
        if not valid.any():
            continue
        corrected = weights / z[fid]
        corrected /= np.maximum(inv_z[..., None], 1e-12)
        uv = np.sum(corrected[..., None] * uvs[fid], axis=2)
        px, py = uv[..., 0] * atlas.shape[1], (1 - uv[..., 1]) * atlas.shape[0]
        color = sample(mode, level, int(chart_ids[fid]), px, py, rects, atlas, mip)
        valid &= color[..., 3] > 0
        if valid.any():
            output[y0 : y1 + 1, x0 : x1 + 1][valid] = color[..., :3][valid]
            region[valid] = d[valid]
            drawn += 1
    return output, drawn, (time.perf_counter() - start) * 1000


def main(name):
    vertices = np.memmap(GEOM / "rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
    faces = np.memmap(GEOM / "rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
    uvs = np.memmap(ROOT / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
    chart_ids = np.memmap(ROOT / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
    rects = np.memmap(ROOT / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
    atlas = cv2.imread(str(ROOT / f"v1-chart-adaptive-{name}-atlas.png"), cv2.IMREAD_UNCHANGED)
    if len(faces) != 754180 or len(rects) != 87316 or atlas.shape != (3306, 4096, 4):
        raise ValueError("Saved V1 inputs differ from accepted configuration")
    mip = [atlas]
    for _ in range(2):
        mip.append(cv2.pyrDown(mip[-1]))
    results = []
    for distance, level in ((3.0, 0), (6.0, 1), (10.0, 2)):
        for mode in "ABC":
            image, faces_drawn, elapsed = render(
                mode, distance, level, vertices, faces, uvs, chart_ids, rects, atlas, mip
            )
            path = ROOT / f"v1-{name}-filter-{mode}-distance-{int(distance)}.png"
            if not cv2.imwrite(str(path), image):
                raise IOError("Preview write failed")
            mask = np.any(image != 24, axis=2)
            gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
            results.append(
                {
                    "path": str(path),
                    "mode": mode,
                    "distance": distance,
                    "level": level,
                    "rendered_faces": faces_drawn,
                    "visible_pixels": int(mask.sum()),
                    "sharpness_laplacian_variance": (
                        float(cv2.Laplacian(gray, cv2.CV_32F)[mask].var()) if mask.any() else 0.0
                    ),
                    "elapsed_ms": elapsed,
                    "memory": memory(),
                }
            )
        print(f"{name}: distance {distance} complete", flush=True)
    comparisons = []
    for distance in (3, 6, 10):
        images = {
            mode: cv2.imread(str(ROOT / f"v1-{name}-filter-{mode}-distance-{distance}.png"))
            for mode in "ABC"
        }
        for left, right in (("A", "B"), ("A", "C"), ("B", "C")):
            a, b = images[left], images[right]
            common = np.any(a != 24, axis=2) & np.any(b != 24, axis=2)
            delta = np.max(np.abs(a.astype(np.int16) - b.astype(np.int16)), axis=2)
            comparisons.append(
                {
                    "distance": distance,
                    "left": left,
                    "right": right,
                    "common_foreground_pixels": int(common.sum()),
                    "rgb_delta_over_8": int(np.count_nonzero(common & (delta > 8))),
                    "foreground_presence_disagreements": int(
                        np.count_nonzero(np.any(a != 24, axis=2) ^ np.any(b != 24, axis=2))
                    ),
                }
            )
    report = {
        "fixture": f"saved_v1_{name}_atlas",
        "same_geometry_camera_atlas": True,
        "modes": {
            "A": "base LINEAR no mip",
            "B": "global mip LINEAR",
            "C": "chart-aware virtual mip bilinear",
        },
        "results": results,
        "render_comparisons": comparisons,
        "limitations": [
            "Python software rasterizer, not GPU or GLB viewer validation",
            "LOD 0/1/2 is selected for controlled distance comparison; no anisotropic filtering",
            "Laplacian variance is a sharpness indicator, not an aliasing proof",
        ],
    }
    (ROOT / f"v1-{name}-filter-comparison.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "checkerboard")
