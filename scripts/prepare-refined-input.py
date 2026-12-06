"""Prepare aligned 2D evidence for the independent Step 06-A implicit field benchmark."""

import json
from pathlib import Path
import cv2
import numpy as np

source = Path("outputs/step-06/object-volume-front.png")
image = cv2.imread(str(source), cv2.IMREAD_GRAYSCALE)
if image is None or image.shape != (384, 256):
    raise ValueError("Expected current Step 06 front projection")
mask = np.ascontiguousarray((image > 127).astype(np.uint8) * 255)
padded = cv2.copyMakeBorder(mask, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0)
distance = cv2.distanceTransform(padded, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)[1:-1, 1:-1]
depth = np.ascontiguousarray(distance / max(1.0, float(distance.max())), dtype=np.float32)
depth[mask == 0] = 0
out = Path("outputs/step-06-refined")
out.mkdir(parents=True, exist_ok=True)
mask.tofile(out / "front-mask-u8.bin")
depth.tofile(out / "relative-thickness-f32.bin")
report = {
    "source": str(source),
    "width": 256,
    "height": 384,
    "valid_foreground_pixels": int(np.count_nonzero(mask)),
    "depth_method": "precise_euclidean_distance_transform_of_front_silhouette",
    "depth_units": "relative_thickness_proxy",
    "physical_depth_measured": False,
    "input_provenance": "Step 06 front projection; 3D back and sides remain inferred",
    "limitations": [
        "The earlier Step 06 sample originated from a 96x96 image resized to 256x384; this refinement keeps its existing 256x384 silhouette for comparable geometry, not original-camera proportions."
    ],
}
(out / "input-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(json.dumps(report, indent=2))
