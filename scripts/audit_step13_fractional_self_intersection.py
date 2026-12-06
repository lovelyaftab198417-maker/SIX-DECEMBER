"""Bounded non-coplanar self-intersection sample; never a full proof."""

import json
import time

import numpy as np
from compare_step13_fractional_surface import glb, OUT


def segment_hits_triangle(p, q, triangle):
    a, b, c = triangle.astype(np.float64)
    direction = q.astype(np.float64) - p
    edge1, edge2 = b - a, c - a
    h = np.cross(direction, edge2)
    determinant = np.dot(edge1, h)
    if abs(determinant) <= 1e-12:
        return False
    inv = 1.0 / determinant
    s = p - a
    u = inv * np.dot(s, h)
    if not 1e-8 < u < 1 - 1e-8:
        return False
    qvec = np.cross(s, edge1)
    v = inv * np.dot(direction, qvec)
    if not (1e-8 < v and u + v < 1 - 1e-8):
        return False
    t = inv * np.dot(edge2, qvec)
    return 1e-8 < t < 1 - 1e-8


def crosses(first, second):
    return any(
        segment_hits_triangle(first[i], first[(i + 1) % 3], second) for i in range(3)
    ) or any(segment_hits_triangle(second[i], second[(i + 1) % 3], first) for i in range(3))


start = time.perf_counter()
points, _, faces = glb(OUT / "fractional-surface-v1-aligned-experimental.glb")
selected = np.linspace(0, len(faces) - 1, 4096, dtype=np.int64)
ids = faces[selected]
triangles = points[ids]
minimum, maximum = triangles.min(axis=1), triangles.max(axis=1)
broadphase = 0
tested = 0
hits = []
for i in range(len(selected)):
    candidate = (
        np.flatnonzero(
            np.all(maximum[i] >= minimum[i + 1 :], axis=1)
            & np.all(minimum[i] <= maximum[i + 1 :], axis=1)
        )
        + i
        + 1
    )
    broadphase += len(candidate)
    for j in candidate:
        if np.intersect1d(ids[i], ids[j]).size:
            continue
        tested += 1
        if crosses(triangles[i], triangles[j]):
            hits.append([int(selected[i]), int(selected[j])])

report = {
    "status": "bounded_sample_only",
    "total_faces": len(faces),
    "sampled_faces": len(selected),
    "sampled_unordered_pairs": len(selected) * (len(selected) - 1) // 2,
    "aabb_candidate_pairs": broadphase,
    "nonadjacent_narrowphase_pairs": tested,
    "strict_non_coplanar_hits": hits[:50],
    "hit_count": len(hits),
    "processing_ms": (time.perf_counter() - start) * 1000,
    "limitations": [
        "4096 evenly spaced faces only; unsampled pairs are unknown.",
        "Strict interior segment-triangle crossings only; coplanar overlap, tangential contact and containment are not classified.",
        "Zero hits would not prove global self-intersection freedom.",
    ],
}
path = OUT / "fractional-surface-self-intersection-sample.json"
path.write_text(json.dumps(report, indent=2), encoding="utf-8")
print(
    json.dumps(
        {
            k: report[k]
            for k in (
                "sampled_faces",
                "aabb_candidate_pairs",
                "nonadjacent_narrowphase_pairs",
                "hit_count",
                "processing_ms",
            )
        },
        indent=2,
    )
)
