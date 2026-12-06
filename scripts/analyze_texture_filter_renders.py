"""Compare saved A/B/C images without rerendering the 754k-face mesh."""

import json
import sys
from pathlib import Path
import cv2
import numpy as np

root = Path("outputs/step-08")
for name in sys.argv[1:] or ("checkerboard", "gradient"):
    path = root / f"v1-{name}-filter-comparison.json"
    report = json.loads(path.read_text())
    comparisons = []
    for distance in (3, 6, 10):
        images = {
            mode: cv2.imread(str(root / f"v1-{name}-filter-{mode}-distance-{distance}.png"))
            for mode in "ABC"
        }
        for left, right in (("A", "B"), ("A", "C"), ("B", "C")):
            a, b = images[left], images[right]
            mask_a = np.any(a != 24, axis=2)
            mask_b = np.any(b != 24, axis=2)
            common = mask_a & mask_b
            delta = np.max(np.abs(a.astype(np.int16) - b.astype(np.int16)), axis=2)
            comparisons.append(
                {
                    "distance": distance,
                    "left": left,
                    "right": right,
                    "common_foreground_pixels": int(common.sum()),
                    "rgb_delta_over_8": int(np.count_nonzero(common & (delta > 8))),
                    "foreground_presence_disagreements": int(np.count_nonzero(mask_a ^ mask_b)),
                }
            )
    report["render_comparisons"] = comparisons
    path.write_text(json.dumps(report, indent=2) + "\n")
    print(name, comparisons)
