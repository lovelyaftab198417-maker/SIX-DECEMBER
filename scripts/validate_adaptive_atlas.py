"""Independent PNG/provenance/packing audit for the experimental Step 08 atlas."""

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image


def validate(name: str) -> dict:
    root = Path("outputs/step-08")
    report_file = root / f"v1-chart-{'gradient' if name == 'gradient' else 'baked'}-balanced.json"
    report = json.loads(report_file.read_text())
    candidate = report["split_attempt"]["adaptive_atlas"]
    assert candidate["status"] == "accepted_experimental_coordinates"
    atlas = candidate["report"]
    bake = candidate["bake"]["bake"]
    width, height = atlas["atlas_size"]
    png_file = root / f"v1-chart-adaptive-{name}-atlas.png"
    with Image.open(png_file) as source:
        source.load()
        if source.mode != "RGBA" or source.size != (width, height):
            raise ValueError("PNG format or dimensions mismatch")
        decoded = np.asarray(source)
    raw = np.memmap(
        root / f"v1-chart-adaptive-{name}-rgba.bin", dtype=np.uint8, shape=(height, width, 4)
    )
    provenance = np.memmap(
        root / f"v1-chart-adaptive-{name}-provenance.bin", dtype=np.uint8, shape=(height, width)
    )
    rects = np.fromfile(root / "v1-chart-adaptive-rects-u32.bin", dtype="<u4").reshape(-1, 4)
    if len(rects) != atlas["applied_charts"]:
        raise ValueError("Chart rectangle count mismatch")
    decoded_mismatch = outside_alpha = overlaps = padding_violations = 0
    missing_provenance = transparent_with_provenance = 0
    direct = padded = transparent = 0
    for start in range(0, height, 128):
        stop = min(height, start + 128)
        image = decoded[start:stop]
        alpha = image[:, :, 3]
        prov = provenance[start:stop]
        decoded_mismatch += int(np.count_nonzero(image != raw[start:stop]))
        direct += int(np.count_nonzero(prov == 1))
        padded += int(np.count_nonzero(prov == 2))
        transparent += int(np.count_nonzero(alpha == 0))
        missing_provenance += int(np.count_nonzero((alpha > 0) & (prov == 0)))
        transparent_with_provenance += int(np.count_nonzero((alpha == 0) & (prov > 0)))
        owner = np.full((stop - start, width), -1, np.int32)
        active = np.nonzero((rects[:, 1] < stop) & (rects[:, 1] + rects[:, 3] > start))[0]
        for chart_id in active:
            x, y, w, h = map(int, rects[chart_id])
            if x + w > width or y + h > height:
                raise ValueError("Chart rectangle outside atlas")
            y0, y1 = max(start, y), min(stop, y + h)
            region = owner[y0 - start : y1 - start, x : x + w]
            overlaps += int(np.count_nonzero(region != -1))
            region[:] = chart_id
            chart_prov = prov[y0 - start : y1 - start, x : x + w]
            yy = np.arange(y0, y1)[:, None]
            xx = np.arange(x, x + w)[None, :]
            inner = (xx >= x + 3) & (xx <= x + w - 4) & (yy >= y + 3) & (yy <= y + h - 4)
            padding_violations += int(
                np.count_nonzero(((chart_prov == 1) & ~inner) | ((chart_prov == 2) & inner))
            )
        outside_alpha += int(np.count_nonzero((owner == -1) & (alpha > 0)))
    result = {
        "fixture": f"synthetic_{name}",
        "png_decoded_rgba8": True,
        "png_raw_byte_mismatches": decoded_mismatch,
        "directly_projected_texels": direct,
        "padding_texels": padded,
        "transparent_unobserved_texels": transparent,
        "direct_coverage_of_packed_rects": direct / atlas["packed_rect_pixels"],
        "visible_or_padding_coverage_of_atlas": (direct + padded) / (width * height),
        "packed_rectangle_utilization": atlas["atlas_utilization"],
        "rectangle_overlap_pixels": overlaps,
        "alpha_outside_chart_pixels": outside_alpha,
        "padding_placement_violations": padding_violations,
        "opaque_without_provenance": missing_provenance,
        "transparent_with_provenance": transparent_with_provenance,
        "matches_bake_counts": direct == bake["visible_texels"]
        and padded == bake["padding_texels"]
        and transparent == bake["transparent_texels"],
    }
    path = root / f"v1-chart-adaptive-{name}-validation.json"
    path.write_text(json.dumps(result, indent=2) + "\n")
    return result


if __name__ == "__main__":
    for item in sys.argv[1:] or ["checkerboard", "gradient"]:
        result = validate(item)
        print(json.dumps(result, indent=2))
        if not result["matches_bake_counts"] or any(
            result[key]
            for key in (
                "png_raw_byte_mismatches",
                "rectangle_overlap_pixels",
                "alpha_outside_chart_pixels",
                "padding_placement_violations",
                "opaque_without_provenance",
                "transparent_with_provenance",
            )
        ):
            raise SystemExit(1)
