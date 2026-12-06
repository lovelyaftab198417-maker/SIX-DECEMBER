"""Describe the seven unresolved direct seam constraints after the F.2 cycle."""

import json
from pathlib import Path
import numpy as np

root = Path("outputs/step-08")
vertices = np.memmap("outputs/step-07/rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
faces = np.memmap("outputs/step-07/rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
uv = np.memmap(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
charts = np.memmap(root / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
all_details = {}
for name in ("checkerboard", "checkerboard-offset", "checkerboard-diagonal"):
    audit = json.loads(
        (root / f"v1-chart-seam-candidate-{name}-independent-audit.json").read_text()
    )
    before = np.memmap(root / f"v1-chart-adaptive-{name}-rgba.bin", np.uint8).reshape(3306, 4096, 4)
    after = np.memmap(root / f"v1-chart-seam-candidate-{name}-rgba.bin", np.uint8).reshape(
        3306, 4096, 4
    )
    details = []
    for item in audit["remaining_baseline_examples"]:
        edge = item["edge_vertices"]
        point = vertices[edge].astype(np.float64).mean(axis=0)
        source = [
            float(250 * point[0] / (point[2] + 3) + 128),
            float(-250 * point[1] / (point[2] + 3) + 128),
        ]
        sides = []
        for face_id in item["faces"]:
            corner = [list(faces[face_id]).index(v) for v in edge]
            midpoint = uv[face_id, corner].astype(np.float64).mean(axis=0)
            px, py = float(midpoint[0] * 4096), float((1 - midpoint[1]) * 3306)
            chart = int(charts[face_id])
            x, y, w, h = map(int, rects[chart])
            px, py = np.clip(px, x, x + w - 1), np.clip(py, y, y + h - 1)
            x0, y0 = int(np.floor(px)), int(np.floor(py))
            x1, y1 = min(x0 + 1, x + w - 1), min(y0 + 1, y + h - 1)
            fx, fy = px - x0, py - y0
            footprint = [(x0, y0), (x1, y0), (x0, y1), (x1, y1)]
            weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy]
            sides.append(
                {
                    "face_id": face_id,
                    "chart_id": chart,
                    "atlas_midpoint_xy": [px, py],
                    "nearest_sample_xy": item["atlas_xy"][len(sides)],
                    "footprint": [
                        {
                            "xy": list(xy),
                            "weight": float(weight),
                            "before_rgba": before[xy[1], xy[0]].tolist(),
                            "after_rgba": after[xy[1], xy[0]].tolist(),
                        }
                        for xy, weight in zip(footprint, weights)
                    ],
                }
            )
        details.append(
            {
                "faces": item["faces"],
                "edge_vertices": edge,
                "world_midpoint_xyz": point.tolist(),
                "source_xy": source,
                "source_nearest_xy": [
                    int(np.floor(source[0] + 0.5)),
                    int(np.floor(source[1] + 0.5)),
                ],
                "sides": sides,
                "constraint": "Both chart samples must agree at this world point without changing any previously matching dependent seam or unobserved texel.",
            }
        )
    all_details[name] = details
report = {
    "fixture": "saved_v1_synthetic",
    "unresolved_total": sum(map(len, all_details.values())),
    "groups": all_details,
    "limitations": [
        "Lists the seven remaining mismatched edge constraints and exact bilinear footprints.",
        "Complete reverse dependencies of every footprint texel are checked by Rust but not serialized here.",
        "Does not establish mathematical unsatisfiability over all possible source-derived assignments.",
    ],
}
(root / "v1-chart-f2-unresolved-constraints.json").write_text(json.dumps(report, indent=2) + "\n")
print(
    json.dumps(
        {
            "unresolved_total": report["unresolved_total"],
            "per_fixture": {k: len(v) for k, v in all_details.items()},
        },
        indent=2,
    )
)
