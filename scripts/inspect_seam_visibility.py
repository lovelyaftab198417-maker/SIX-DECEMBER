"""Exact point and nearby 2x-buffer coverage for the guarded Step 08-F seam."""

import json
from pathlib import Path
import numpy as np

root = Path("outputs/step-08")
vertices = np.memmap("outputs/step-07/rust-original-positions-f32.bin", "<f4").reshape(-1, 3)
faces = np.memmap("outputs/step-07/rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
sx, sy = 143.05335998535156, 95.47967529296875
dx, dy = round(sx * 2 + 0.5), round(sy * 2 + 0.5)
buffer_xy = ((dx - 0.5) / 2, (dy - 0.5) / 2)
queries = (("exact_source", (sx, sy)), ("buffer_center", buffer_xy))
results = []
for label, point in queries:
    hits = []
    for start in range(0, len(faces), 20000):
        ids = np.arange(start, min(start + 20000, len(faces)))
        world = np.asarray(vertices[faces[ids]], np.float64)
        z = world[..., 2] + 3
        if not np.all(z > 0):
            continue
        normal = np.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0])
        center = world.mean(axis=1)
        front = np.einsum("ij,ij->i", normal, np.array([0.0, 0.0, -3.0]) - center) > 0
        xy = np.stack((250 * world[..., 0] / z + 128, -250 * world[..., 1] / z + 128), axis=-1)
        ab, ac = xy[:, 1] - xy[:, 0], xy[:, 2] - xy[:, 0]
        det = ab[:, 0] * ac[:, 1] - ab[:, 1] * ac[:, 0]
        safe = np.abs(det) > 1e-10
        ap = np.asarray(point) - xy[:, 0]
        u = np.divide(
            ap[:, 0] * ac[:, 1] - ap[:, 1] * ac[:, 0],
            det,
            out=np.full(len(ids), np.nan),
            where=safe,
        )
        v = np.divide(
            ab[:, 0] * ap[:, 1] - ab[:, 1] * ap[:, 0],
            det,
            out=np.full(len(ids), np.nan),
            where=safe,
        )
        inside = front & safe & (u >= -1e-5) & (v >= -1e-5) & (1 - u - v >= -1e-5)
        for j in np.flatnonzero(inside):
            weights = [1 - u[j] - v[j], u[j], v[j]]
            invz = float(np.dot(weights, 1 / z[j]))
            hits.append({"face": int(ids[j]), "inverse_depth": invz, "barycentric": weights})
    hits.sort(key=lambda h: -h["inverse_depth"])
    results.append(
        {"position": label, "image_xy": point, "front_facing_hits": len(hits), "top_hits": hits[:8]}
    )
report = {
    "guarded_faces": [71578, 71579],
    "expected_inverse_depth": 0.39024388790130615,
    "reported_buffer_inverse_depth": 0.391281396150589,
    "buffer_pixel_xy": [dx, dy],
    "results": results,
    "limitations": [
        "Independent float64 point-in-triangle calculation; Rust rasterizer uses float32 and its own coverage rules."
    ],
}
(root / "v1-chart-seam-visibility-exact-coverage.json").write_text(
    json.dumps(report, indent=2) + "\n"
)
print(json.dumps(report, indent=2))
