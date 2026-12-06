"""Step 04 reference: local OpenCV contour hierarchy and accuracy-gated polygons."""

from __future__ import annotations

import json
import copy
import time
from pathlib import Path

import cv2
import numpy as np


def _rings(mask: np.ndarray, segment_id: int, epsilon: float) -> list[dict]:
    contours, tree = cv2.findContours(mask.copy(), cv2.RETR_TREE, cv2.CHAIN_APPROX_NONE)
    if tree is None:
        return []
    rings = []
    for index, contour in enumerate(contours):
        parent = int(tree[0, index, 3])
        depth, ancestor = 0, parent
        while ancestor >= 0:
            depth += 1
            ancestor = int(tree[0, ancestor, 3])
        original = contour.reshape(-1, 2)
        optimized = cv2.approxPolyDP(contour, epsilon, True).reshape(-1, 2)
        if len(optimized) < 3 or np.sign(cv2.contourArea(optimized, oriented=True)) != np.sign(
            cv2.contourArea(contour, oriented=True)
        ):
            optimized = original
        rings.append(
            {
                "boundary_id": None,
                "segment_id": segment_id,
                "parent_local": parent,
                "parent_id": None,
                "depth": depth,
                "is_hole": bool(depth % 2),
                "original_points": original.tolist(),
                "optimized_points": optimized.tolist(),
                "area": float(cv2.contourArea(contour)),
                "perimeter": float(cv2.arcLength(contour, True)),
                "bounding_box": list(map(int, cv2.boundingRect(contour))),
                "original_point_count": len(original),
                "optimized_point_count": len(optimized),
                "degenerate": len(original) < 3 or cv2.contourArea(contour) == 0,
            }
        )
    return rings


def _raster(rings: list[dict], shape: tuple[int, int], optimized: bool) -> np.ndarray:
    out = np.zeros(shape, np.uint8)
    for ring in sorted(rings, key=lambda r: r["depth"]):
        points = np.asarray(ring["optimized_points" if optimized else "original_points"], np.int32)
        if len(points) >= 3:
            cv2.fillPoly(out, [points], 0 if ring["is_hole"] else 255)
    return out


def _iou(a: np.ndarray, b: np.ndarray) -> float:
    x, y = a != 0, b != 0
    union = np.count_nonzero(x | y)
    return float(np.count_nonzero(x & y) / union) if union else 1.0


def _topology(mask: np.ndarray) -> tuple[int, int]:
    contours, tree = cv2.findContours(mask.copy(), cv2.RETR_TREE, cv2.CHAIN_APPROX_NONE)
    if tree is None:
        return (0, 0)
    holes = 0
    for index in range(len(contours)):
        depth, parent = 0, int(tree[0, index, 3])
        while parent >= 0:
            depth += 1
            parent = int(tree[0, parent, 3])
        holes += depth % 2
    return (len(contours), holes)


def extract_boundaries(
    rgba: np.ndarray,
    binary: np.ndarray,
    soft: np.ndarray,
    segment_map: np.ndarray,
    epsilon: float = 1.0,
    minimum_iou: float = 0.99,
    max_bytes: int = 256 * 1024 * 1024,
    cancelled=None,
    progress=None,
) -> dict:
    start = time.perf_counter()
    if binary.ndim != 2 or binary.dtype != np.uint8:
        raise ValueError("binary mask must be a two-dimensional uint8 array")
    height, width = binary.shape
    if (
        not height
        or not width
        or rgba.shape != (height, width, 4)
        or rgba.dtype != np.uint8
        or soft.shape != binary.shape
        or soft.dtype != np.uint8
        or segment_map.shape != binary.shape
        or segment_map.dtype not in (np.uint8, np.uint16, np.uint32)
    ):
        raise ValueError("invalid image, mask, or segment map")
    if not np.array_equal(segment_map != 0, binary != 0):
        raise ValueError("segment map foreground differs from binary mask")
    if (
        not np.isfinite(epsilon)
        or epsilon < 0
        or not 0 <= minimum_iou <= 1
        or not np.isfinite(minimum_iou)
    ):
        raise ValueError("invalid tolerance or IoU target")
    if width * height * 24 > max_bytes:
        raise MemoryError("boundary memory estimate exceeds limit")
    ids = [0] + [int(value) for value in np.unique(segment_map) if value]
    boundaries = []
    object_rings = []
    for step, segment_id in enumerate(ids):
        if cancelled is not None and cancelled():
            raise InterruptedError("boundary extraction cancelled")
        if progress is not None:
            progress(step / len(ids))
        mask = np.ascontiguousarray(
            (binary != 0 if segment_id == 0 else segment_map == segment_id).astype(np.uint8) * 255
        )
        rings = _rings(mask, segment_id, epsilon)
        offset = len(boundaries)
        for local, ring in enumerate(rings):
            ring["boundary_id"] = offset + local
            ring["parent_id"] = None if ring["parent_local"] < 0 else offset + ring["parent_local"]
            del ring["parent_local"]
        if segment_id == 0:
            object_rings = rings
        boundaries.extend(rings)
    before = _iou(_raster(object_rings, binary.shape, False), binary)
    accuracy = _iou(_raster(object_rings, binary.shape, True), binary)
    topology_changed = False
    for segment_id in ids:
        rings = [ring for ring in boundaries if ring["segment_id"] == segment_id]
        reference = np.ascontiguousarray(
            (binary != 0 if segment_id == 0 else segment_map == segment_id).astype(np.uint8) * 255
        )
        raster = _raster(rings, binary.shape, True)
        if _topology(raster) != _topology(reference) or _iou(raster, reference) < minimum_iou:
            topology_changed = True
            break
    if accuracy < minimum_iou or accuracy < before or topology_changed:
        for ring in boundaries:
            ring["optimized_points"] = ring["original_points"]
            ring["optimized_point_count"] = ring["original_point_count"]
        accuracy = before
    if progress is not None:
        progress(1.0)
    return {
        "width": width,
        "height": height,
        "boundaries": boundaries,
        "object_iou": accuracy,
        "reference_original_iou": before,
        "minimum_iou_met": accuracy >= minimum_iou,
        "original_point_count": sum(r["original_point_count"] for r in boundaries),
        "optimized_point_count": sum(r["optimized_point_count"] for r in boundaries),
        "elapsed_ms": (time.perf_counter() - start) * 1000,
    }


def to_svg(result: dict, include_segments: bool = False) -> str:
    paths = []
    for ring in result["boundaries"]:
        if ring["segment_id"] and not include_segments:
            continue
        points = ring["optimized_points"]
        if points:
            paths.append("M" + " L".join(f"{x} {y}" for x, y in points) + " Z")
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {result["width"]} {result["height"]}"><path d="{" ".join(paths)}" fill="#54d8c4" fill-rule="evenodd"/></svg>'


def preview_png(result: dict, output: str | Path) -> None:
    canvas = np.zeros((result["height"], result["width"], 4), np.uint8)
    for ring in result["boundaries"]:
        points = np.asarray(ring["original_points"], np.int32)
        if len(points) > 1:
            color = (
                (255, 170, 40, 255)
                if ring["is_hole"]
                else ((70, 220, 190, 255) if ring["segment_id"] == 0 else (90, 100, 255, 255))
            )
            cv2.polylines(canvas, [points], True, color, 1)
    cv2.imwrite(str(output), cv2.cvtColor(canvas, cv2.COLOR_RGBA2BGRA))


def export_json(result: dict, output: str | Path) -> None:
    Path(output).write_text(json.dumps(result, indent=2), encoding="utf-8")


def normalized_coordinates(result: dict) -> dict:
    """Return a copy with point and box coordinates in [0, 1]; metrics remain pixels."""
    output = copy.deepcopy(result)
    width, height = output["width"], output["height"]
    for ring in output["boundaries"]:
        for name in ("original_points", "optimized_points"):
            ring[name] = [[x / width, y / height] for x, y in ring[name]]
        x, y, w, h = ring["bounding_box"]
        ring["bounding_box"] = [x / width, y / height, w / width, h / height]
    output["coordinate_space"] = "normalized"
    output["pixel_metrics"] = True
    return output
