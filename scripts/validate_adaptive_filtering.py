"""Check atlas bilinear reach and ordinary whole-atlas mipmap mixing."""

import json
import sys
from pathlib import Path

import numpy as np


def run(name: str) -> dict:
    root = Path("outputs/step-08")
    report_name = "gradient" if name == "gradient" else "baked"
    data = json.loads((root / f"v1-chart-{report_name}-balanced.json").read_text())
    atlas = data["split_attempt"]["adaptive_atlas"]["report"]
    width, height = atlas["atlas_size"]
    rects = np.fromfile(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
    ids = np.fromfile(root / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
    uvs = np.fromfile(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
    if len(ids) != len(uvs):
        raise ValueError("Face mapping mismatch")
    p = np.empty_like(uvs)
    p[:, :, 0] = uvs[:, :, 0] * width
    p[:, :, 1] = (1 - uvs[:, :, 1]) * height
    bounds = rects[ids]
    left = p[:, :, 0] - bounds[:, None, 0]
    right = bounds[:, None, 0] + bounds[:, None, 2] - 1 - p[:, :, 0]
    top = p[:, :, 1] - bounds[:, None, 1]
    bottom = bounds[:, None, 1] + bounds[:, None, 3] - 1 - p[:, :, 1]
    minimum_border_distance = float(np.minimum.reduce((left, right, top, bottom)).min())
    bilinear_boundary_risk_corners = int(
        np.count_nonzero(np.minimum.reduce((left, right, top, bottom)) < 1.0)
    )
    rgba = np.memmap(
        root / f"v1-chart-adaptive-{name}-rgba.bin", dtype=np.uint8, shape=(height, width, 4)
    )
    owner = np.full((height, width), -1, np.int32)
    for chart_id, (x, y, w, h) in enumerate(rects):
        x, y, w, h = map(int, (x, y, w, h))
        alpha = rgba[y : y + h, x : x + w, 3] > 0
        owner[y : y + h, x : x + w][alpha] = chart_id
    mip_mixed = {}
    for level in (1, 2, 3):
        block = 1 << level
        out_h, out_w = height // block, width // block
        clipped = owner[: out_h * block, : out_w * block]
        low = np.full((out_h, out_w), np.iinfo(np.int32).max, np.int32)
        high = np.full((out_h, out_w), -1, np.int32)
        for dy in range(block):
            for dx in range(block):
                sample = clipped[dy::block, dx::block]
                np.minimum(low, np.where(sample >= 0, sample, low), out=low)
                np.maximum(high, sample, out=high)
        mip_mixed[str(level)] = int(np.count_nonzero((high >= 0) & (low != high)))
    result = {
        "fixture": f"synthetic_{name}",
        "minimum_uv_corner_distance_to_chart_border_px": minimum_border_distance,
        "bilinear_boundary_risk_uv_corners": bilinear_boundary_risk_corners,
        "ordinary_global_mipmap_mixed_island_texels": mip_mixed,
        "mipmap_sampling_accepted": all(count == 0 for count in mip_mixed.values()),
        "limitations": [
            "This tests 2x2, 4x4 and 8x8 source blocks; GPU filter implementation and anisotropic sampling were not measured.",
            "A zero UV-corner risk does not prove every rasterized pixel is safe under arbitrary filtering.",
        ],
    }
    (root / f"v1-chart-adaptive-{name}-filtering.json").write_text(
        json.dumps(result, indent=2) + "\n"
    )
    return result


if __name__ == "__main__":
    for name in sys.argv[1:] or ["checkerboard", "gradient"]:
        print(json.dumps(run(name), indent=2))
