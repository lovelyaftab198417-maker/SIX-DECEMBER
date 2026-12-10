"""Step 06 reference: local silhouette thickness proxy and calibrated visual hull.

World is right handed, X width, Y up, Z depth. Images start at top left.
No output here is a physical surface measurement.
"""

from __future__ import annotations

import json
import time
import tracemalloc
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np


@dataclass(frozen=True)
class Camera:
    origin: tuple[float, float, float]
    right: tuple[float, float, float]
    up: tuple[float, float, float]
    forward: tuple[float, float, float]
    projection: str = "orthographic"
    scale_or_focal: tuple[float, float] = (2.0, 2.0)
    principal: tuple[float, float] = (0.0, 0.0)

    def validate(self) -> None:
        axes = np.asarray([self.right, self.up, self.forward], np.float64)
        values = np.asarray([*self.origin, *axes.flat, *self.scale_or_focal, *self.principal])
        if not np.isfinite(values).all() or self.projection not in ("orthographic", "perspective"):
            raise ValueError("Invalid camera values")
        if not np.allclose(axes @ axes.T, np.eye(3), atol=0.01):
            raise ValueError("Camera axes must be orthonormal")
        if float(np.dot(np.cross(axes[0], axes[1]), axes[2])) > -0.98:
            raise ValueError("Camera axes must preserve the right-handed frame")
        if min(self.scale_or_focal) <= 0:
            raise ValueError("Camera scale or focal length must be positive")


@dataclass(frozen=True)
class View:
    view_id: str
    mask: np.ndarray
    camera: Camera

    def validate(self) -> None:
        self.camera.validate()
        if (
            not self.view_id
            or not isinstance(self.mask, np.ndarray)
            or self.mask.ndim != 2
            or self.mask.size == 0
        ):
            raise ValueError("Invalid view")
        if self.mask.dtype != np.uint8 or not np.any(self.mask):
            raise ValueError("View requires nonempty uint8 mask")


def _shape(
    width: int, height: int, depth_layers: int, memory_budget_mib: int, source_bytes: int
) -> int:
    if min(width, height) < 1 or depth_layers < 2 or max(width, height, depth_layers) > 4096:
        raise ValueError("Invalid voxel resolution")
    count = width * height * depth_layers
    if count > 128_000_000 or count + source_bytes * 3 + 1_048_576 > memory_budget_mib * 1_048_576:
        raise MemoryError("Volume exceeds estimated memory budget before allocation")
    return count


def _coords(
    index: np.ndarray,
    width: int,
    height: int,
    depth_layers: int,
    bounds_min: np.ndarray,
    bounds_max: np.ndarray,
) -> np.ndarray:
    x = index % width
    y = (index // width) % height
    z = index // (width * height)
    # Array rows follow the image (top first); invert Y for world coordinates.
    xyz = np.column_stack((x, height - 1 - y, z)).astype(np.float32)
    return bounds_min + (xyz + 0.5) * (bounds_max - bounds_min) / np.array(
        [width, height, depth_layers]
    )


def _project(points: np.ndarray, view: View) -> tuple[np.ndarray, np.ndarray]:
    camera = view.camera
    p = points - np.asarray(camera.origin, np.float32)
    right = p @ np.asarray(camera.right, np.float32)
    up = p @ np.asarray(camera.up, np.float32)
    h, w = view.mask.shape
    if camera.projection == "orthographic":
        u = (right / camera.scale_or_focal[0] + 0.5) * w
        v = (0.5 - up / camera.scale_or_focal[1]) * h
        valid = np.ones(len(points), dtype=bool)
    else:
        distance = p @ np.asarray(camera.forward, np.float32)
        valid = distance > 1e-6
        safe = np.where(valid, distance, 1)
        u = camera.scale_or_focal[0] * right / safe + camera.principal[0]
        v = camera.principal[1] - camera.scale_or_focal[1] * up / safe
    valid &= (u >= 0) & (v >= 0) & (u < w) & (v < h)
    return valid, np.floor(v).astype(np.int32) * w + np.floor(u).astype(np.int32)


def _stats(
    volume: np.ndarray,
    views: list[View],
    mode: str,
    elapsed_ms: float,
    peak_bytes: int,
    observed_empty: int,
) -> dict:
    occupied = int(np.count_nonzero(volume))
    report = {
        "method": mode,
        "shape_yxz": list(volume.shape),
        "axis_order": "YXZ",
        "occupied": occupied,
        "total": int(volume.size),
        "observed_empty_voxels": observed_empty,
        "inferred_occupied_voxels": occupied,
        "unknown_voxels": int(volume.size) - observed_empty - occupied,
        "raw_bytes": int(volume.nbytes),
        "peak_python_bytes": peak_bytes,
        "elapsed_ms": elapsed_ms,
        "observed_views": [v.view_id for v in views],
        "inferred_geometry": True,
        "voxel_size_units": "arbitrary",
        "reprojection": {},
        "limitations": [
            "Silhouettes constrain a visual hull; hidden surfaces and concavities are inferred."
        ],
    }
    for view in views:
        # This reference supports exact cardinal projections for previews. Arbitrary cameras
        # are assessed by projecting occupied voxel centers below.
        projected = np.zeros(view.mask.size, dtype=bool)
        bounds_min = np.array([-1.0, -1.0, -1.0], np.float32)
        bounds_max = -bounds_min
        for z in range(volume.shape[2]):
            occupied = np.flatnonzero(volume[:, :, z].ravel())
            for begin in range(0, len(occupied), 65536):
                part = occupied[begin : begin + 65536] + z * volume.shape[0] * volume.shape[1]
                coords = _coords(
                    part, volume.shape[1], volume.shape[0], volume.shape[2], bounds_min, bounds_max
                )
                valid, pixels = _project(coords, view)
                projected[pixels[valid]] = True
        observed = view.mask.ravel() != 0
        union = np.count_nonzero(projected | observed)
        report["reprojection"][view.view_id] = (
            float(np.count_nonzero(projected & observed) / union) if union else 1.0
        )
    return report


def reconstruct_object_volume(
    mask: np.ndarray,
    depth: np.ndarray,
    width: int = 256,
    depth_layers: int = 96,
    thickness: float = 0.92,
    memory_budget_mib: int = 64,
    front_adjust: float = 0,
    back_adjust: float = 0,
    progress=None,
) -> tuple[np.ndarray, dict]:
    """Mode A. Depth is a normalized thickness proxy aligned with the mask."""
    if (
        not isinstance(mask, np.ndarray)
        or mask.ndim != 2
        or mask.dtype != np.uint8
        or mask.size == 0
    ):
        raise ValueError("Invalid uint8 object mask")
    if (
        not isinstance(depth, np.ndarray)
        or depth.shape != mask.shape
        or not np.isfinite(depth).all()
    ):
        raise ValueError("Invalid or misaligned depth")
    if (
        np.any((depth < 0) | (depth > 1))
        or not 0 <= thickness <= 1
        or max(abs(front_adjust), abs(back_adjust)) > 1
    ):
        raise ValueError("Invalid depth or thickness")
    height = max(1, round(mask.shape[0] * width / mask.shape[1]))
    _shape(width, height, depth_layers, memory_budget_mib, mask.nbytes + depth.nbytes)
    started = time.perf_counter()
    tracemalloc.start()
    binary = cv2.resize(mask, (width, height), interpolation=cv2.INTER_NEAREST) > 127
    aligned_depth = cv2.resize(
        depth.astype(np.float32, copy=False), (width, height), interpolation=cv2.INTER_LINEAR
    )
    volume = np.zeros((height, width, depth_layers), np.bool_)
    center = (depth_layers - 1) / 2
    half = 0.5 + np.clip(aligned_depth, 0, 1) * (depth_layers / 2 - 0.5) * thickness
    for z in range(depth_layers):
        lower = -half - front_adjust * depth_layers / 2
        upper = half + back_adjust * depth_layers / 2
        volume[:, :, z] = binary & (z - center >= lower) & (z - center <= upper)
        if progress is not None and not progress(round(100 * (z + 1) / depth_layers)):
            tracemalloc.stop()
            raise RuntimeError("Volume processing cancelled")
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    front = View(
        "front",
        mask=cv2.resize(mask, (width, height), interpolation=cv2.INTER_NEAREST),
        camera=Camera((0, 0, 2), (1, 0, 0), (0, 1, 0), (0, 0, -1)),
    )
    observed_empty = int(np.count_nonzero(~binary)) * depth_layers
    report = _stats(
        volume,
        [front],
        "single_view_symmetric_proxy",
        (time.perf_counter() - started) * 1000,
        peak,
        observed_empty,
    )
    return volume, report


def visual_hull(
    views: list[View],
    dimensions: tuple[int, int, int],
    memory_budget_mib: int = 64,
    chunk_voxels: int = 65536,
    progress=None,
) -> tuple[np.ndarray, dict]:
    """Mode B. Calibrated silhouette intersection in a [-1,1]^3 object coordinate box."""
    if len(views) < 2 or len(set(v.view_id for v in views)) != len(views):
        raise ValueError("At least two distinct views are required")
    for view in views:
        view.validate()
    width, height, depth_layers = dimensions
    count = _shape(
        width, height, depth_layers, memory_budget_mib, sum(v.mask.nbytes for v in views)
    )
    if chunk_voxels < 1:
        raise ValueError("Invalid chunk size")
    started = time.perf_counter()
    tracemalloc.start()
    occupancy = np.zeros(count, np.bool_)
    observed_empty = 0
    low = np.array([-1.0, -1.0, -1.0], np.float32)
    high = -low
    for begin in range(0, count, chunk_voxels):
        end = min(count, begin + chunk_voxels)
        points = _coords(np.arange(begin, end), width, height, depth_layers, low, high)
        keep = np.ones(end - begin, bool)
        carved = np.zeros(end - begin, bool)
        for view in views:
            valid, pixels = _project(points, view)
            inside = np.zeros(end - begin, bool)
            inside[valid] = view.mask.ravel()[pixels[valid]] != 0
            carved[valid] |= ~inside[valid]
            keep &= inside
        occupancy[begin:end] = keep
        observed_empty += int(np.count_nonzero(carved))
        if progress is not None and not progress(round(100 * end / count)):
            tracemalloc.stop()
            raise RuntimeError("Volume processing cancelled")
    volume = occupancy.reshape((depth_layers, height, width)).transpose(1, 2, 0)
    if not volume.any():
        tracemalloc.stop()
        raise ValueError("Calibrated views have no consistent occupied voxels")
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    return volume, _stats(
        volume,
        views,
        "calibrated_visual_hull",
        (time.perf_counter() - started) * 1000,
        peak,
        observed_empty,
    )


def save_volume(volume: np.ndarray, report: dict, output: Path) -> None:
    output.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        output / "object-volume.npz",
        occupancy=volume,
        axis_order="YXZ",
        method=report["method"],
        voxel_size=1.0,
    )
    report = dict(report, compressed_bytes=(output / "object-volume.npz").stat().st_size)
    (output / "object-volume-report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    front = volume.any(axis=2).astype(np.uint8) * 255
    side = volume.any(axis=1).astype(np.uint8) * 255
    top = volume.any(axis=0).astype(np.uint8) * 255
    cv2.imwrite(str(output / "object-volume-front.png"), front)
    cv2.imwrite(str(output / "object-volume-side.png"), side)
    cv2.imwrite(str(output / "object-volume-top.png"), top)
    cv2.imwrite(str(output / "object-volume-back.png"), cv2.flip(front, 1))
    cv2.imwrite(str(output / "object-volume-left.png"), side)
    cv2.imwrite(str(output / "object-volume-right.png"), cv2.flip(side, 1))
    cv2.imwrite(str(output / "object-volume-bottom.png"), cv2.flip(top, 0))
