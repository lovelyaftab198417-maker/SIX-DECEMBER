"""One pixel-center front projection for baseline and refined Python/Rust meshes."""

import json
from pathlib import Path
import numpy as np
import cv2
from pixel_center_raster import raster

root = Path("outputs/step-07")
refined = Path("outputs/step-07-refined")
target = cv2.imread("outputs/step-06/object-volume-front.png", cv2.IMREAD_GRAYSCALE) > 127
cases = {}
with np.load(root / "object-geometry.npz", allow_pickle=False) as data:
    cases["python_original"] = (data["vertices"], data["faces"])
for name in ("original", "high_quality"):
    cases[f"rust_{name}"] = (
        np.fromfile(root / f"rust-{name}-positions-f32.bin", np.float32).reshape(-1, 3),
        np.fromfile(root / f"rust-{name}-faces-u32.bin", np.uint32).reshape(-1, 3),
    )
cases["rust_implicit_96"] = (
    np.fromfile(refined / "geometry-96-positions-f32.bin", np.float32).reshape(-1, 3),
    np.fromfile(refined / "geometry-96-faces-u32.bin", np.uint32).reshape(-1, 3),
)
result = {
    "reference": "Step 06 front projection",
    "rasterizer": "pixel centers inside projected triangle edges",
    "resolution": [256, 384],
    "iou": {},
}
for name, (vertices, faces) in cases.items():
    image = raster(vertices, faces, 256, 384)
    intersection = int(np.count_nonzero(image & target))
    union = int(np.count_nonzero(image | target))
    result["iou"][name] = intersection / union
    result.setdefault("errors", {})[name] = {
        "false_positive": int(np.count_nonzero(image & ~target)),
        "false_negative": int(np.count_nonzero(~image & target)),
    }
(refined / "pixel-center-comparison.json").write_text(
    json.dumps(result, indent=2) + "\n", encoding="utf-8"
)
print(json.dumps(result, indent=2))
