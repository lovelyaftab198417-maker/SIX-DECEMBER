"""Compare 384px distant renders with 2x spatial self-reference."""

import json
import sys
from pathlib import Path
import cv2
import numpy as np
import compare_texture_filters as compare

root = Path("outputs/step-08")
geom = Path("outputs/step-07")
name = sys.argv[1] if len(sys.argv) > 1 else "checkerboard"
vertices = np.memmap(geom / "rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
faces = np.memmap(geom / "rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
uvs = np.memmap(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
chart_ids = np.memmap(root / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
atlas = cv2.imread(str(root / f"v1-chart-adaptive-{name}-atlas.png"), cv2.IMREAD_UNCHANGED)
mip = [atlas, cv2.pyrDown(atlas)]
mip.append(cv2.pyrDown(mip[-1]))
compare.SIZE = 768
results = []
for mode in "ABC":
    high, faces_drawn, elapsed = compare.render(
        mode, 10.0, 2, vertices, faces, uvs, chart_ids, rects, atlas, mip
    )
    low = cv2.imread(str(root / f"v1-{name}-filter-{mode}-distance-10.png"))
    reference = cv2.resize(high, (384, 384), interpolation=cv2.INTER_AREA)
    mask = np.any(reference != 24, axis=2) | np.any(low != 24, axis=2)
    delta = low.astype(np.float32) - reference.astype(np.float32)
    results.append(
        {
            "mode": mode,
            "distance": 10,
            "high_resolution": [768, 768],
            "low_resolution": [384, 384],
            "high_rendered_faces": faces_drawn,
            "self_reference_rgb_mse": float(np.mean(np.square(delta[mask]))) if mask.any() else 0.0,
            "self_reference_rgb_delta_over_8_pixels": int(
                np.count_nonzero(np.max(np.abs(delta), axis=2)[mask] > 8)
            ),
            "high_render_elapsed_ms": elapsed,
            "memory": compare.memory(),
        }
    )
    cv2.imwrite(str(root / f"v1-{name}-filter-{mode}-distance-10-2x.png"), high)
    print(mode, results[-1], flush=True)
report = {
    "fixture": f"saved_v1_{name}_atlas",
    "results": results,
    "interpretation": "2x spatial self-consistency diagnostic, not ground-truth aliasing accuracy",
    "limitations": [
        "Includes raster coverage and transparency differences",
        "Python renderer memory is not Rust engine memory",
    ],
}
(root / f"v1-{name}-filter-distant-alias.json").write_text(json.dumps(report, indent=2) + "\n")
