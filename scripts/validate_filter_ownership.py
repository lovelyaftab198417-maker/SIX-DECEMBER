"""Same-world-point seam samples and source-chart ownership for A/B/C filters."""

import json
import sys
from pathlib import Path
import cv2
import numpy as np
from compare_texture_filters import mix

root = Path("outputs/step-08")
name = sys.argv[1] if len(sys.argv) > 1 else "checkerboard"
trace = json.loads((root / "v1-chart-checkerboard-seam-trace.json").read_text())
faces = np.memmap("outputs/step-07/rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
uvs = np.memmap(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
ids = np.memmap(root / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
atlas = cv2.imread(str(root / f"v1-chart-adaptive-{name}-atlas.png"), cv2.IMREAD_UNCHANGED)
mip = [atlas, cv2.pyrDown(atlas)]
mip.append(cv2.pyrDown(mip[-1]))
owner = np.full(atlas.shape[:2], -1, np.int32)
for cid, (x, y, w, h) in enumerate(rects):
    owner[y : y + h, x : x + w] = cid


def color(mode, level, chart, pixel):
    if mode == "C":
        result = mix(
            level,
            chart,
            np.array([pixel[0]], np.float32),
            np.array([pixel[1]], np.float32),
            rects,
            atlas,
        )[0]
        a = result[3] / 255
        return np.r_[result[:3] * a, a]
    source = atlas if mode == "A" else mip[level]
    scale = 1 if mode == "A" else 1 << level
    px = (pixel[0] + 0.5) / scale - 0.5
    py = (pixel[1] + 0.5) / scale - 0.5
    x0, y0 = int(np.floor(px)), int(np.floor(py))
    fx, fy = px - x0, py - y0
    rgba = np.zeros(4, np.float64)
    for dx, dy, weight in (
        (0, 0, (1 - fx) * (1 - fy)),
        (1, 0, fx * (1 - fy)),
        (0, 1, (1 - fx) * fy),
        (1, 1, fx * fy),
    ):
        sx = np.clip(x0 + dx, 0, source.shape[1] - 1)
        sy = np.clip(y0 + dy, 0, source.shape[0] - 1)
        sample = source[sy, sx].astype(np.float64)
        alpha = sample[3] / 255
        rgba[:3] += weight * sample[:3] * alpha
        rgba[3] += weight * alpha
    return rgba


def foreign_source_pixel(mode, level, chart, pixel):
    if mode == "C":
        return False
    scale = 1 if mode == "A" else 1 << level
    px = (pixel[0] + 0.5) / scale - 0.5
    py = (pixel[1] + 0.5) / scale - 0.5
    ix, iy = int(np.floor(px)), int(np.floor(py))
    for mx in (ix, ix + 1):
        for my in (iy, iy + 1):
            for ox in range(scale):
                for oy in range(scale):
                    ax = mx * scale + ox
                    ay = my * scale + oy
                    if 0 <= ax < atlas.shape[1] and 0 <= ay < atlas.shape[0]:
                        if owner[ay, ax] not in (-1, chart) and atlas[ay, ax, 3] > 0:
                            return True
    return False


results = []
for level in (0, 1, 2):
    for mode in "ABC":
        deltas = []
        foreign = 0
        for item in trace["details"]:
            shared = set(map(int, faces[item["faces"][0]])) & set(map(int, faces[item["faces"][1]]))
            samples = []
            for face in item["faces"]:
                uv = np.mean(
                    [uvs[face][list(faces[face]).index(vertex)] for vertex in sorted(shared)],
                    axis=0,
                )
                point = [float(uv[0]) * atlas.shape[1], (1 - float(uv[1])) * atlas.shape[0]]
                chart = int(ids[face])
                samples.append(color(mode, level if mode != "A" else 0, chart, point))
                foreign += foreign_source_pixel(mode, level if mode != "A" else 0, chart, point)
            rgb = [np.divide(c[:3], c[3], out=np.zeros(3), where=c[3] > 0) for c in samples]
            deltas.append(float(np.max(np.abs(rgb[0] - rgb[1]))))
        results.append(
            {
                "mode": mode,
                "level": level,
                "seam_pairs": len(deltas),
                "seam_rgb_delta_over_8": sum(delta > 8 for delta in deltas),
                "max_seam_rgb_delta": max(deltas),
                "samples_with_foreign_opaque_source_support": foreign,
            }
        )
report = {
    "fixture": f"saved_v1_{name}_atlas",
    "sample_positions": "20 identical shared-edge world points",
    "results": results,
    "limitations": [
        "Only the 20 known checkerboard mismatch seams are tested.",
        "Foreign source support is a footprint test, not a measured output-color attribution.",
        "Global mip pixels may already contain mixed chart colors before bilinear sampling.",
    ],
}
(root / f"v1-{name}-filter-seam-ownership.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(results, indent=2))
