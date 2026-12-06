"""Use the same Step 06 front mask and OpenCV rasterizer for both engines."""

import json
from pathlib import Path
import numpy as np
from object_geometry_reference import front_silhouette_iou

root = Path("outputs/step-07")
with np.load("outputs/step-06/object-volume.npz", allow_pickle=False) as source:
    target = source["occupancy"].any(axis=2)
results = {
    "reference": "Step 06 front occupancy projection",
    "width": int(target.shape[1]),
    "height": int(target.shape[0]),
    "rasterizer": "OpenCV fillConvexPoly rounded projected vertices",
    "coordinate_system": "XYZ right handed Y up",
    "iou": {},
}
for quality in ("original", "high_quality"):
    folder = root if quality == "original" else root / quality
    with np.load(folder / "object-geometry.npz", allow_pickle=False) as mesh:
        results["iou"][f"python_{quality}"] = front_silhouette_iou(
            mesh["vertices"], mesh["faces"], target
        )
    positions = np.fromfile(root / f"rust-{quality}-positions-f32.bin", dtype=np.float32).reshape(
        -1, 3
    )
    faces = np.fromfile(root / f"rust-{quality}-faces-u32.bin", dtype=np.uint32).reshape(-1, 3)
    results["iou"][f"rust_{quality}"] = front_silhouette_iou(positions, faces, target)
(root / "comparable-silhouette-iou.json").write_text(
    json.dumps(results, indent=2) + "\n", encoding="utf-8"
)
print(json.dumps(results, indent=2))
