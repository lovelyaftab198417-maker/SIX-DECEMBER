"""Trace measured checkerboard seam pairs back to actual world/source sample points."""

import json
from pathlib import Path
import numpy as np


def checker(x, y):
    x = int(np.floor(x + 0.5))
    y = int(np.floor(y + 0.5))
    return 220 if (x // 16 + y // 16) % 2 == 0 else 40


def main():
    root = Path("outputs/step-08")
    geometry = Path("outputs/step-07")
    report = json.loads((root / "v1-chart-baked-balanced.json").read_text())
    continuity = report["split_attempt"]["adaptive_atlas"]["bake"]["texture_continuity"]
    faces = np.memmap(geometry / "rust-original-faces-u32.bin", dtype="<u4").reshape(-1, 3)
    vertices = np.memmap(geometry / "rust-original-positions-f32.bin", dtype="<f4").reshape(-1, 3)
    uvs = np.memmap(root / "v1-chart-adaptive-uv-f32.bin", dtype="<f4").reshape(-1, 3, 2)
    chart_ids = np.memmap(root / "v1-chart-adaptive-chart-ids-u32.bin", dtype="<u4")
    rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", dtype="<u4").reshape(-1, 4)
    rgba = np.memmap(
        root / "v1-chart-adaptive-checkerboard-rgba.bin", dtype=np.uint8, shape=(3306, 4096, 4)
    )

    def chart_bilinear(face_id, pixel):
        x, y, w, h = map(int, rects[int(chart_ids[face_id])])
        px = float(np.clip(pixel[0], x, x + w - 1))
        py = float(np.clip(pixel[1], y, y + h - 1))
        ix, iy = int(np.floor(px)), int(np.floor(py))
        tx, ty = px - ix, py - iy
        color = np.zeros(4, np.float64)
        for sx, sy, weight in (
            (ix, iy, (1 - tx) * (1 - ty)),
            (min(ix + 1, x + w - 1), iy, tx * (1 - ty)),
            (ix, min(iy + 1, y + h - 1), (1 - tx) * ty),
            (min(ix + 1, x + w - 1), min(iy + 1, y + h - 1), tx * ty),
        ):
            sample = rgba[sy, sx].astype(np.float64)
            a = sample[3] / 255
            color[:3] += weight * a * sample[:3]
            color[3] += weight * a
        if color[3] > 0:
            color[:3] /= color[3]
        return color.tolist()

    details = []
    for example in continuity["mismatch_examples"]:
        samples = []
        for face_id, xy, stored in zip(example["faces"], example["atlas_xy"], example["colors"]):
            tri_uv = np.asarray(uvs[face_id], np.float64)
            tri_xy = np.column_stack((tri_uv[:, 0] * 4096, (1 - tri_uv[:, 1]) * 3306))
            m = np.column_stack((tri_xy[1] - tri_xy[0], tri_xy[2] - tri_xy[0]))
            weights_12 = np.linalg.solve(m, np.asarray(xy, np.float64) - tri_xy[0])
            weights = np.array([1 - weights_12.sum(), *weights_12])
            world = weights @ vertices[faces[face_id]].astype(np.float64)
            source = [250 * world[0] / (world[2] + 3) + 128, -250 * world[1] / (world[2] + 3) + 128]
            samples.append(
                {
                    "face": face_id,
                    "world_xyz": world.tolist(),
                    "source_xy": source,
                    "source_nearest_rgb0": checker(*source),
                    "stored_rgb0": stored[0],
                    "barycentric": weights.tolist(),
                    "inside_triangle": bool(np.min(weights) >= -1e-5),
                }
            )
        midpoint = example["source_xy"]
        common_samples = []
        for face_id in example["faces"]:
            face = faces[face_id]
            other = set(map(int, faces[example["faces"][0]])) & set(
                map(int, faces[example["faces"][1]])
            )
            edge_uv = [uvs[face_id][list(face).index(vertex)] for vertex in sorted(other)]
            midpoint_uv = np.mean(edge_uv, axis=0)
            common_samples.append(
                chart_bilinear(
                    face_id, [float(midpoint_uv[0]) * 4096, (1 - float(midpoint_uv[1])) * 3306]
                )
            )
        details.append(
            {
                "faces": example["faces"],
                "shared_edge_midpoint_source_xy": midpoint,
                "midpoint_rgb0": checker(*midpoint),
                "common_world_point_chart_samples": common_samples,
                "common_point_rgb_max_delta": float(
                    np.max(np.abs(np.subtract(common_samples[0][:3], common_samples[1][:3])))
                ),
                "source_sample_distance_px": float(
                    np.linalg.norm(np.subtract(samples[0]["source_xy"], samples[1]["source_xy"]))
                ),
                "source_offset_from_midpoint_px": [
                    float(np.linalg.norm(np.subtract(s["source_xy"], midpoint))) for s in samples
                ],
                "samples": samples,
            }
        )
    summary = {
        "fixture": "saved_v1_synthetic_checkerboard",
        "measured_mismatch_pairs": continuity["seam_color_delta_over_8"],
        "traced_pairs": len(details),
        "different_source_nearest_texels": sum(
            d["samples"][0]["source_nearest_rgb0"] != d["samples"][1]["source_nearest_rgb0"]
            for d in details
        ),
        "stored_color_matches_source_nearest": sum(
            all(s["source_nearest_rgb0"] == s["stored_rgb0"] for s in d["samples"]) for d in details
        ),
        "both_samples_inside_faces": sum(
            all(s["inside_triangle"] for s in d["samples"]) for d in details
        ),
        "common_point_rgb_delta_over_8": sum(d["common_point_rgb_max_delta"] > 8 for d in details),
        "common_point_rgb_delta_max": max(d["common_point_rgb_max_delta"] for d in details),
        "source_sample_distance_px_min": min(d["source_sample_distance_px"] for d in details),
        "source_sample_distance_px_max": max(d["source_sample_distance_px"] for d in details),
        "details": details,
        "limitations": [
            "Only the recorded 20 mismatch examples are traced.",
            "Atlas pixel coordinates are rounded independently on each face.",
        ],
    }
    path = root / "v1-chart-checkerboard-seam-trace.json"
    path.write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({k: v for k, v in summary.items() if k != "details"}, indent=2))


if __name__ == "__main__":
    main()
