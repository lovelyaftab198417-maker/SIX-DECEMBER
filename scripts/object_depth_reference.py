"""Local Step 05 reference. Distance transform is a silhouette depth proxy, not metric depth."""

from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np


def _validate_mask(mask: np.ndarray) -> np.ndarray:
    if (
        not isinstance(mask, np.ndarray)
        or mask.ndim != 2
        or mask.size == 0
        or mask.dtype != np.uint8
    ):
        raise ValueError("Mask must be a nonempty 2D uint8 array")
    binary = np.ascontiguousarray(mask > 127)
    if not np.any(binary):
        raise ValueError("Empty object mask")
    return binary


def _fit(binary: np.ndarray, width: int, height: int) -> np.ndarray:
    if width <= 0 or height <= 0 or width * height > 16_777_216:
        raise ValueError("Invalid output dimensions")
    source_height, source_width = binary.shape
    scale = min(width / source_width, height / source_height)
    rw = max(1, min(width, round(source_width * scale)))
    rh = max(1, min(height, round(source_height * scale)))
    out = np.zeros((height, width), np.uint8)
    x0, y0 = (width - rw) // 2, (height - rh) // 2
    out[y0 : y0 + rh, x0 : x0 + rw] = cv2.resize(
        binary.astype(np.uint8), (rw, rh), interpolation=cv2.INTER_NEAREST
    )
    return out


def _smooth(depth: np.ndarray, valid: np.ndarray, rgba: np.ndarray | None) -> np.ndarray:
    output = depth.copy()
    if rgba is not None and (
        rgba.shape[:2] != depth.shape or rgba.shape[2] != 4 or rgba.dtype != np.uint8
    ):
        raise ValueError("RGBA must align with depth")
    for y in range(depth.shape[0]):
        for x in range(depth.shape[1]):
            if not valid[y, x]:
                continue
            values, weights = [], []
            for yy in range(max(0, y - 1), min(depth.shape[0], y + 2)):
                for xx in range(max(0, x - 1), min(depth.shape[1], x + 2)):
                    if not valid[yy, xx]:
                        continue
                    delta = (
                        np.linalg.norm(
                            rgba[y, x, :3].astype(np.float32) - rgba[yy, xx, :3].astype(np.float32)
                        )
                        if rgba is not None
                        else 0
                    )
                    weight = float(np.exp(-delta / 40.0)) * (2 if (x, y) == (xx, yy) else 1)
                    values.append(float(depth[yy, xx]))
                    weights.append(weight)
            output[y, x] = np.average(values, weights=weights)
    return output


def generate_object_depth(
    mask: np.ndarray,
    *,
    width: int | None = None,
    height: int | None = None,
    depth_scale: float = 0.5,
    gamma: float = 0.8,
    normalization: str = "global_max",
    fixed_maximum: float | None = None,
    smoothing: bool = False,
    rgba: np.ndarray | None = None,
    max_bytes: int = 256 * 1024 * 1024,
) -> dict:
    binary = _validate_mask(mask)
    height = int(height or binary.shape[0])
    width = int(width or binary.shape[1])
    if (
        not np.isfinite(depth_scale)
        or depth_scale <= 0
        or not np.isfinite(gamma)
        or not 0 < gamma <= 16
    ):
        raise ValueError("Invalid scale or gamma")
    if normalization not in ("global_max", "per_component_max", "fixed_max"):
        raise ValueError("Invalid normalization")
    if normalization == "fixed_max" and (
        fixed_maximum is None or not np.isfinite(fixed_maximum) or fixed_maximum <= 0
    ):
        raise ValueError("Invalid fixed maximum")
    if width * height * 24 + binary.size * 2 > max_bytes:
        raise MemoryError("Depth memory estimate exceeds limit")
    valid = _fit(binary, width, height)
    # The one-pixel background border makes fully foreground masks finite.
    padded = np.pad(valid, 1, mode="constant", constant_values=0)
    distance = cv2.distanceTransform(padded, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)[1:-1, 1:-1]
    maximum = float(distance.max())
    divisor = float(fixed_maximum) if normalization == "fixed_max" else maximum
    normalized = np.clip(distance / divisor, 0, 1).astype(np.float32)
    if normalization == "per_component_max":
        count, labels = cv2.connectedComponents(valid, connectivity=4)
        maxima = np.zeros(count, dtype=np.float32)
        np.maximum.at(maxima, labels, distance)
        maxima[0] = 1
        np.divide(distance, maxima[labels], out=normalized)
    normalized = np.power(normalized, gamma).astype(np.float32)
    normalized[valid == 0] = 0
    if smoothing:
        normalized = _smooth(normalized, valid, rgba)
        normalized[valid == 0] = 0
    return {
        "normalized": normalized,
        "validity": (valid * 255).astype(np.uint8),
        "metadata": {
            "method": "distance_transform",
            "normalization": normalization,
            "units": "relative_proxy",
            "depth_scale": depth_scale,
            "gamma": gamma,
            "source_width": mask.shape[1],
            "source_height": mask.shape[0],
            "width": width,
            "height": height,
            "limitations": [
                "Silhouette-derived thickness or relief proxy; not measured physical depth."
            ],
        },
    }


def import_height_map(
    mask: np.ndarray,
    samples: np.ndarray,
    *,
    depth_scale: float = 0.5,
    sample_validity: np.ndarray | None = None,
) -> dict:
    valid = _validate_mask(mask)
    if (
        not isinstance(samples, np.ndarray)
        or samples.shape != mask.shape
        or samples.dtype not in (np.uint8, np.uint16, np.float32)
    ):
        raise ValueError("Height map must align with mask and use uint8, uint16 or float32")
    if sample_validity is not None:
        if sample_validity.shape != mask.shape or sample_validity.dtype != np.uint8:
            raise ValueError("Height validity mismatch")
        valid &= sample_validity != 0
    if not np.any(valid):
        raise ValueError("No valid height samples")
    if samples.dtype == np.float32 and (
        not np.isfinite(samples).all() or np.any(samples < 0) or np.any(samples > 1)
    ):
        raise ValueError("Invalid float height sample")
    if not np.isfinite(depth_scale) or depth_scale <= 0:
        raise ValueError("Invalid displacement scale")
    divisor = {np.dtype("uint8"): 255, np.dtype("uint16"): 65535, np.dtype("float32"): 1}[
        samples.dtype
    ]
    normalized = samples.astype(np.float32) / divisor
    normalized[~valid] = 0
    return {
        "normalized": normalized,
        "validity": (valid * 255).astype(np.uint8),
        "metadata": {
            "method": f"height_map_{samples.dtype}",
            "units": "relative_proxy",
            "depth_scale": depth_scale,
            "width": mask.shape[1],
            "height": mask.shape[0],
            "limitations": [
                "Height map is user-provided; physical units are not established here."
            ],
        },
    }


def export_depth(result: dict, directory: str | Path) -> None:
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    depth = result["normalized"]
    if (
        depth.dtype != np.float32
        or not np.isfinite(depth).all()
        or np.any(depth < 0)
        or np.any(depth > 1)
    ):
        raise ValueError("Invalid normalized depth")
    depth16 = np.rint(depth * 65535).astype(np.uint16)
    depth8 = np.rint(depth * 255).astype(np.uint8)
    if not cv2.imwrite(str(directory / "object-depth-16bit.png"), depth16) or not cv2.imwrite(
        str(directory / "object-depth-preview.png"), depth8
    ):
        raise IOError("Depth PNG export failed")
    np.save(directory / "object-depth-f32.npy", depth * result["metadata"]["depth_scale"])
    np.save(directory / "object-depth-validity.npy", result["validity"])
    (directory / "object-depth.json").write_text(
        json.dumps(result["metadata"], indent=2), encoding="utf-8"
    )
