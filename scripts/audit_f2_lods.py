"""Audit unresolved seam samples with chart-aware virtual mip at six LODs."""

import json
from pathlib import Path
import numpy as np
from compare_texture_filters import mix

root = Path("outputs/step-08")
constraints = json.loads((root / "v1-chart-f2-unresolved-constraints.json").read_text())["groups"]
rects = np.memmap(root / "v1-chart-adaptive-rects-u32.bin", "<u4").reshape(-1, 4)
results = {}
for name, groups in constraints.items():
    baseline = np.memmap(root / f"v1-chart-adaptive-{name}-rgba.bin", np.uint8).reshape(
        3306, 4096, 4
    )
    candidate = np.memmap(root / f"v1-chart-seam-candidate-{name}-rgba.bin", np.uint8).reshape(
        3306, 4096, 4
    )
    fixture = []
    for group in groups:
        values = []
        for lod in (0, 0.5, 1, 1.5, 2, 3):

            def colors(atlas):
                out = []
                for side in group["sides"]:
                    px, py = side["atlas_midpoint_xy"]
                    lo = int(np.floor(lod))
                    first = mix(
                        lo,
                        side["chart_id"],
                        np.array([px], np.float32),
                        np.array([py], np.float32),
                        rects,
                        atlas,
                    )[0]
                    if lod == lo:
                        out.append(first)
                    else:
                        second = mix(
                            lo + 1,
                            side["chart_id"],
                            np.array([px], np.float32),
                            np.array([py], np.float32),
                            rects,
                            atlas,
                        )[0]
                        out.append((first + second) / 2)
                return float(np.max(np.abs(out[0][:3] - out[1][:3])))

            values.append(
                {
                    "lod": lod,
                    "baseline_rgb_max_delta": colors(baseline),
                    "candidate_rgb_max_delta": colors(candidate),
                }
            )
        fixture.append({"faces": group["faces"], "lods": values})
    results[name] = fixture
report = {
    "fixture": "seven_remaining_f2_seams",
    "results": results,
    "limitations": [
        "Python numerical replica of chart-local virtual mip sampling; this does not exercise the Rust sampler API.",
        "Tests only seven unresolved seam midpoints, not every dependent previously matching seam.",
    ],
}
(root / "v1-chart-f2-unresolved-lod-audit.json").write_text(json.dumps(report, indent=2) + "\n")
print(
    json.dumps(
        {
            name: [
                {
                    "faces": row["faces"],
                    "lod0_candidate_delta": row["lods"][0]["candidate_rgb_max_delta"],
                }
                for row in rows
            ]
            for name, rows in results.items()
        },
        indent=2,
    )
)
