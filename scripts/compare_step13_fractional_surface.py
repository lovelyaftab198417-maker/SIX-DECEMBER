"""Independent saved-GLB and same-camera PNG comparison for Step 13."""

import json
import mmap
import struct
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs/step-13"


def glb(path):
    file = path.open("rb")
    data = mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ)
    length = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20 : 20 + length])
    primitive = doc["meshes"][0]["primitives"][0]

    def read(index, dtype, columns):
        acc = doc["accessors"][index]
        view = doc["bufferViews"][acc["bufferView"]]
        return (
            np.frombuffer(
                data,
                dtype=dtype,
                count=acc["count"] * columns,
                offset=28 + length + view["byteOffset"] + acc.get("byteOffset", 0),
            )
            .reshape(-1, columns)
            .copy()
        )

    attributes = primitive["attributes"]
    positions = read(attributes["POSITION"], "<f4", 3)
    normals = read(attributes["NORMAL"], "<f4", 3)
    faces = read(primitive["indices"], "<u4", 1).reshape(-1, 3)
    data.close()
    file.close()
    return positions, normals, faces


def main():
    a, an, af = glb(ROOT / "outputs/step-12/v1-indexed-geometry.glb")
    b, bn, bf = glb(OUT / "fractional-surface-v1-aligned-experimental.glb")
    assert af.shape == bf.shape and np.array_equal(af, bf)
    displacement = np.linalg.norm(b.astype(np.float64) - a, axis=1)
    normal_dot = np.clip(np.sum(an.astype(np.float64) * bn, axis=1), -1, 1)
    normal_change = np.degrees(np.arccos(normal_dot))
    result = {
        "identical_triangle_indices": True,
        "vertices": len(a),
        "triangles": len(af),
        "vertex_displacement_world": {
            "mean": float(displacement.mean()),
            "p95": float(np.percentile(displacement, 95)),
            "maximum": float(displacement.max()),
            "changed_count": int(np.count_nonzero(displacement)),
        },
        "same_vertex_normal_change_deg": {
            "mean": float(normal_change.mean()),
            "p95": float(np.percentile(normal_change, 95)),
            "maximum": float(normal_change.max()),
        },
        "views": {},
    }
    # Shared-edge face-normal jumps measure geometric surface discontinuity.
    edges = np.concatenate((af[:, [0, 1]], af[:, [1, 2]], af[:, [2, 0]]))
    edges.sort(axis=1)
    face_ids = np.tile(np.arange(len(af), dtype=np.int32), 3)
    order = np.lexsort((edges[:, 1], edges[:, 0]))
    linked = np.all(edges[order[:-1]] == edges[order[1:]], axis=1)
    left, right = face_ids[order[:-1][linked]], face_ids[order[1:][linked]]
    del edges, face_ids, order, linked

    def face_normals(points):
        vertices = points[af]
        normal = np.cross(vertices[:, 1] - vertices[:, 0], vertices[:, 2] - vertices[:, 0])
        return normal / np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-20)

    def jumps(points):
        normal = face_normals(points)
        dot = np.clip(np.sum(normal[left] * normal[right], axis=1), -1, 1)
        angles = np.degrees(np.arccos(dot))
        return {
            "mean_deg": float(angles.mean()),
            "p95_deg": float(np.percentile(angles, 95)),
            "over_45_deg": int(np.count_nonzero(angles > 45)),
        }

    result["adjacent_face_normal_jump"] = {
        "shared_edge_pairs": len(left),
        "baseline": jumps(a),
        "candidate": jumps(b),
    }

    def signed_volume(points):
        total = 0.0
        for start in range(0, len(af), 32768):
            triangles = points[af[start : start + 32768]].astype(np.float64)
            total += (
                float(
                    np.einsum(
                        "ij,ij->i", triangles[:, 0], np.cross(triangles[:, 1], triangles[:, 2])
                    ).sum()
                )
                / 6.0
            )
        return total

    z_only = a.copy()
    z_only[:, 2] = b[:, 2]
    xy_only = a.copy()
    xy_only[:, :2] = b[:, :2]
    result["signed_volume_axis_hybrids"] = {
        "baseline": signed_volume(a),
        "candidate_z_only": signed_volume(z_only),
        "candidate_xy_only": signed_volume(xy_only),
        "candidate_full": signed_volume(b),
        "interpretation": "Same-index hybrid mesh diagnostic; isolates coordinate displacement effects, not chamfer/clamp algorithm causes.",
    }
    baseline = json.loads(
        (OUT / "object-preview-depth-comparison.json").read_text(encoding="utf-8")
    )
    candidate = json.loads(
        (OUT / "fractional-surface-depth-comparison.json").read_text(encoding="utf-8")
    )
    for view in ("front", "side", "three-quarter"):
        result["views"][view] = {}
        for mode in ("B_depth_flat", "C_depth_smooth"):
            old = cv2.imread(str(OUT / f"object-preview-{view}-{mode}.png"), cv2.IMREAD_UNCHANGED)
            new = cv2.imread(
                str(OUT / f"fractional-surface-{view}-{mode}.png"), cv2.IMREAD_UNCHANGED
            )
            assert old is not None and new is not None and old.shape == new.shape
            p = old[:, :, 3] != 0
            q = new[:, :, 3] != 0
            intersection = int(np.count_nonzero(p & q))
            union = int(np.count_nonzero(p | q))
            result["views"][view][mode] = {
                "baseline_visible": int(p.sum()),
                "candidate_visible": int(q.sum()),
                "same_camera_silhouette_iou": intersection / union,
                "baseline_vertical_luma_mean": baseline["views"][view]["modes"][mode][
                    "vertical_luma_difference_mean"
                ],
                "candidate_vertical_luma_mean": candidate["views"][view]["modes"][mode][
                    "vertical_luma_difference_mean"
                ],
            }
    report = OUT / "fractional-surface-v1-comparison.json"
    report.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
