"""Independent full-edge audit of an experimental seam correction."""

import json
import sys
from pathlib import Path
import numpy as np

root = Path("outputs/step-08")
name = sys.argv[1] if len(sys.argv) > 1 else "checkerboard"
geom = Path("outputs/step-07")
faces = np.memmap(geom / "rust-original-faces-u32.bin", "<u4").reshape(-1, 3)
uv = np.memmap(root / "v1-chart-adaptive-uv-f32.bin", "<f4").reshape(-1, 3, 2)
chart = np.memmap(root / "v1-chart-adaptive-chart-ids-u32.bin", "<u4")
rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
before = np.memmap(root / f"v1-chart-adaptive-{name}-rgba.bin", np.uint8).reshape(3306, 4096, 4)
after = np.memmap(root / f"v1-chart-seam-candidate-{name}-rgba.bin", np.uint8).reshape(
    3306, 4096, 4
)
provenance = np.memmap(root / f"v1-chart-adaptive-{name}-provenance.bin", np.uint8).reshape(
    3306, 4096
)
candidate_provenance = np.memmap(
    root / f"v1-chart-seam-candidate-{name}-provenance.bin", np.uint8
).reshape(3306, 4096)
if len(faces) != 754180 or len(rects) != 87316:
    raise ValueError("Accepted V1 dimensions changed")

# Sort the complete undirected mesh edge list independently of the Rust plan.
ends = np.concatenate((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]))
ends.sort(axis=1)
face_id = np.tile(np.arange(len(faces), dtype=np.uint32), 3)
order = np.lexsort((ends[:, 1], ends[:, 0]))
ends = ends[order]
face_id = face_id[order]
same = np.all(ends[1:] == ends[:-1], axis=1)
paired = np.flatnonzero(same & np.r_[True, ~same[:-1]])
pair_face = np.stack((face_id[paired], face_id[paired + 1]), axis=1)
pair_edge = ends[paired]
pair_chart = chart[pair_face]
cross = pair_chart[:, 0] != pair_chart[:, 1]
pair_face = pair_face[cross]
pair_edge = pair_edge[cross]


def pixel_positions(side):
    f = pair_face[:, side]
    tri = faces[f]
    corners = np.stack([np.argmax(tri == pair_edge[:, i, None], axis=1) for i in (0, 1)], axis=1)
    selected = uv[f[:, None], corners]
    middle = selected.mean(axis=1)
    x = np.rint(middle[:, 0] * 4096).astype(np.int32).clip(0, 4095)
    y = np.rint((1 - middle[:, 1]) * 3306).astype(np.int32).clip(0, 3305)
    return x, y


xa, ya = pixel_positions(0)
xb, yb = pixel_positions(1)
direct = (provenance[ya, xa] == 1) & (provenance[yb, xb] == 1)


def mismatch_flags(image):
    left = image[ya[direct], xa[direct], :3]
    right = image[yb[direct], xb[direct], :3]
    delta = np.max(np.abs(left.astype(np.int16) - right.astype(np.int16)), axis=1)
    return delta > 8


baseline_flags = mismatch_flags(before)
candidate_flags = mismatch_flags(after)
direct_faces = pair_face[direct]


def examples(flags):
    return [
        {
            "faces": list(map(int, direct_faces[i])),
            "edge_vertices": list(map(int, pair_edge[direct][i])),
            "atlas_xy": [
                [int(xa[direct][i]), int(ya[direct][i])],
                [int(xb[direct][i]), int(yb[direct][i])],
            ],
            "before_rgb": [
                before[ya[direct][i], xa[direct][i], :3].tolist(),
                before[yb[direct][i], xb[direct][i], :3].tolist(),
            ],
            "after_rgb": [
                after[ya[direct][i], xa[direct][i], :3].tolist(),
                after[yb[direct][i], xb[direct][i], :3].tolist(),
            ],
        }
        for i in np.flatnonzero(flags)[:20]
    ]


changed = np.any(before != after, axis=2)
changed_direct = int(np.count_nonzero(changed & (provenance == 1)))
changed_padding = int(np.count_nonzero(changed & (provenance == 2)))
changed_unobserved = int(np.count_nonzero(changed & (provenance == 0)))
padding_outside_rect = 0
for x, y, w, h in rects:
    x, y, w, h = map(int, (x, y, w, h))
    inner = changed[y : y + h, x : x + w]
    if inner.any():
        # A padding change must remain inside its own rectangle.
        padding_outside_rect += int(
            np.count_nonzero(inner & (provenance[y : y + h, x : x + w] == 0))
        )
result = {
    "fixture": f"saved_v1_synthetic_{name}",
    "mesh_faces": len(faces),
    "cross_chart_edge_pairs": len(pair_face),
    "direct_pairs": int(direct.sum()),
    "baseline_mismatches": int(baseline_flags.sum()),
    "candidate_mismatches": int(candidate_flags.sum()),
    "resolved_mismatches": int(np.count_nonzero(baseline_flags & ~candidate_flags)),
    "new_mismatches": int(np.count_nonzero(~baseline_flags & candidate_flags)),
    "remaining_baseline_examples": examples(baseline_flags & candidate_flags),
    "new_mismatch_examples": examples(~baseline_flags & candidate_flags),
    "changed_direct_texels": changed_direct,
    "changed_padding_texels": changed_padding,
    "changed_unobserved_texels": changed_unobserved,
    "provenance_changed_pixels": int(np.count_nonzero(provenance != candidate_provenance)),
    "alpha_changed_pixels": int(np.count_nonzero(before[..., 3] != after[..., 3])),
    "changed_pixels_outside_chart_rects": padding_outside_rect,
    "limitations": [
        "Checks all two-face cross-chart mesh edges; non-manifold edges need separate classification.",
        "This is a synthetic checkerboard audit, not actual-photo validation.",
    ],
}
(root / f"v1-chart-seam-candidate-{name}-independent-audit.json").write_text(
    json.dumps(result, indent=2) + "\n"
)
print(json.dumps(result, indent=2))
