"""Step 07 local Marching Cubes reference for category-independent object volumes."""

from __future__ import annotations

import json
import time
from pathlib import Path

import cv2
import numpy as np
import trimesh
from skimage.measure import marching_cubes
from scipy.ndimage import gaussian_filter


def load_volume(npz_path: Path, report_path: Path) -> tuple[np.ndarray, dict]:
    with np.load(npz_path, allow_pickle=False) as data:
        if set(data.files) < {"occupancy", "axis_order", "method", "voxel_size"}:
            raise ValueError("Step 06 NPZ schema is incomplete")
        if str(data["axis_order"].item()) != "YXZ":
            raise ValueError("Expected YXZ axis order")
        occupancy = data["occupancy"]
        if occupancy.ndim != 3 or min(occupancy.shape) < 1 or occupancy.dtype != np.bool_:
            raise ValueError("Occupancy must be a nonempty 3D bool array")
        spacing = float(data["voxel_size"].item())
        if not np.isfinite(spacing) or spacing <= 0:
            raise ValueError("Invalid voxel spacing")
        volume = np.ascontiguousarray(occupancy)
        method = str(data["method"].item())
    report = json.loads(report_path.read_text(encoding="utf-8"))
    if report.get("axis_order", "YXZ") != "YXZ" or report.get("shape_yxz") != list(volume.shape):
        raise ValueError("Volume report dimensions or axis order mismatch")
    if report.get("method") != method or report.get("occupied") != int(volume.sum()):
        raise ValueError("Volume report method or occupied count mismatch")
    report["npz_voxel_size"] = spacing
    return volume, report


def _bounds(shape: tuple[int, int, int], bounds_min, bounds_max):
    low = np.asarray(bounds_min, np.float64)
    high = np.asarray(bounds_max, np.float64)
    if (
        low.shape != (3,)
        or high.shape != (3,)
        or not np.isfinite(low).all()
        or not np.isfinite(high).all()
        or np.any(high <= low)
    ):
        raise ValueError("Invalid world bounds")
    # Step 06 Python's _coords maps voxel centers into these XYZ bounds.
    spacing = (high - low) / np.array([shape[1], shape[0], shape[2]], np.float64)
    return low, high, spacing


def _nonmanifold_vertices(faces: np.ndarray, vertices_count: int) -> int:
    # The link around every vertex must be exactly one cycle for a closed 2-manifold.
    order = np.argsort(faces.ravel(), kind="stable")
    ids = faces.ravel()[order]
    face_ids = order // 3
    offsets = np.searchsorted(ids, np.arange(vertices_count + 1))
    invalid = 0
    for vertex in range(vertices_count):
        incident = face_ids[offsets[vertex] : offsets[vertex + 1]]
        if len(incident) < 3:
            invalid += 1
            continue
        neighbors: dict[int, set[int]] = {}
        for face_id in incident:
            other = [int(v) for v in faces[face_id] if v != vertex]
            if len(other) != 2:
                invalid += 1
                break
            neighbors.setdefault(other[0], set()).add(other[1])
            neighbors.setdefault(other[1], set()).add(other[0])
        else:
            if any(len(links) != 2 for links in neighbors.values()):
                invalid += 1
                continue
            seen = {next(iter(neighbors))}
            stack = list(seen)
            while stack:
                for neighbor in neighbors[stack.pop()]:
                    if neighbor not in seen:
                        seen.add(neighbor)
                        stack.append(neighbor)
            if len(seen) != len(neighbors):
                invalid += 1
    return invalid


def validate_geometry(vertices: np.ndarray, faces: np.ndarray, normals: np.ndarray) -> dict:
    if (
        vertices.ndim != 2
        or vertices.shape[1] != 3
        or faces.ndim != 2
        or faces.shape[1] != 3
        or normals.shape != vertices.shape
    ):
        raise ValueError("Invalid mesh buffer shapes")
    if not np.isfinite(vertices).all() or not np.isfinite(normals).all():
        raise ValueError("Non-finite mesh positions or normals")
    if len(faces) == 0 or len(vertices) == 0 or faces.min() < 0 or faces.max() >= len(vertices):
        raise ValueError("Empty mesh or invalid indices")
    triangle = vertices[faces]
    areas = np.linalg.norm(
        np.cross(triangle[:, 1] - triangle[:, 0], triangle[:, 2] - triangle[:, 0]), axis=1
    )
    degenerate = int(np.count_nonzero(areas <= 1e-12))
    canonical_faces = np.sort(faces, axis=1)
    duplicate_faces = len(faces) - len(np.unique(canonical_faces, axis=0))
    edges = np.sort(np.vstack((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]])), axis=1)
    _, counts = np.unique(edges, axis=0, return_counts=True)
    boundary_edges = int(np.count_nonzero(counts == 1))
    nonmanifold_edges = int(np.count_nonzero(counts > 2))
    nonmanifold_vertices = _nonmanifold_vertices(faces, len(vertices))
    mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False, validate=False)
    components = len(mesh.split(only_watertight=False))
    signed_volume = float(mesh.volume)
    winding = bool(mesh.is_winding_consistent)
    watertight = bool(
        mesh.is_watertight
        and boundary_edges == 0
        and nonmanifold_edges == 0
        and nonmanifold_vertices == 0
    )
    valid = (
        degenerate == 0 and duplicate_faces == 0 and watertight and winding and signed_volume > 0
    )
    return {
        "valid": valid,
        "vertices": len(vertices),
        "faces": len(faces),
        "degenerate_triangles": degenerate,
        "duplicate_faces": duplicate_faces,
        "boundary_edges": boundary_edges,
        "nonmanifold_edges": nonmanifold_edges,
        "nonmanifold_vertices": nonmanifold_vertices,
        "connected_components": components,
        "consistent_winding": winding,
        "watertight": watertight,
        "signed_volume": signed_volume,
        "orientation": "outward" if signed_volume > 0 and winding else "invalid_or_inward",
    }


def taubin_smooth(vertices: np.ndarray, faces: np.ndarray, iterations: int) -> np.ndarray:
    """Indexed Laplacian/Taubin passes; connectivity and face winding stay fixed."""
    from scipy.sparse import coo_matrix

    edges = np.vstack((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]])).astype(np.int32)
    edges = np.vstack((edges, edges[:, ::-1]))
    adjacency = coo_matrix(
        (np.ones(len(edges), np.float32), (edges[:, 0], edges[:, 1])),
        shape=(len(vertices), len(vertices)),
    ).tocsr()
    adjacency.data[:] = 1
    degree = np.asarray(adjacency.sum(axis=1), dtype=np.float32).reshape(-1, 1)
    degree[degree == 0] = 1
    points = vertices.copy()
    for _ in range(iterations):
        for factor in (0.35, -0.37):
            points += factor * (adjacency @ points / degree - points)
    return points


def extract_geometry(
    volume: np.ndarray,
    bounds_min=(-1.0, -1.0, -1.0),
    bounds_max=(1.0, 1.0, 1.0),
    memory_budget_mib: int = 512,
    max_vertices: int = 2_000_000,
    max_faces: int = 4_000_000,
    progress=None,
    quality: str = "original",
) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    if (
        not isinstance(volume, np.ndarray)
        or volume.ndim != 3
        or min(volume.shape) < 1
        or volume.dtype not in (np.dtype("bool"), np.dtype("uint8"))
    ):
        raise ValueError("Volume must be a nonempty 3D bool or uint8 array")
    if volume.dtype == np.uint8 and not np.isin(volume, [0, 1]).all():
        raise ValueError("Occupancy values must be binary")
    if volume.size > 128_000_000 or not np.any(volume):
        raise ValueError("Empty or excessive volume")
    low, high, spacing = _bounds(volume.shape, bounds_min, bounds_max)
    if (
        memory_budget_mib < 1
        or max_vertices < 3
        or max_faces < 1
        or quality not in ("original", "balanced", "high_quality")
    ):
        raise ValueError("Invalid geometry limits")
    # Conservative processing allocation estimate calibrated against the local large-volume run.
    # It excludes interpreter/import baseline, so whole-process peak is reported separately.
    exposed = 0
    for axis in range(3):
        exposed += int(np.count_nonzero(np.diff(volume.astype(np.int8, copy=False), axis=axis)))
        exposed += int(np.count_nonzero(np.take(volume, 0, axis=axis))) + int(
            np.count_nonzero(np.take(volume, -1, axis=axis))
        )
    estimate = int(
        volume.nbytes * (3 if quality == "original" else 12) + exposed * 2048 + 64 * 1_048_576
    )
    if estimate > memory_budget_mib * 1_048_576:
        raise MemoryError("Geometry estimate exceeds memory budget before extraction")
    if progress and not progress(0):
        raise RuntimeError("Geometry processing cancelled")
    started = time.perf_counter()
    padded = np.pad(volume.astype(np.uint8, copy=False), 1, mode="constant")
    if quality == "original":
        field = padded
    else:
        sigma = 0.65 if quality == "balanced" else 1.0
        field = gaussian_filter(
            padded.astype(np.float32), sigma=sigma, output=np.float32, mode="constant"
        )
        # Occupancy sign is fixed at every source sample: holes and thin regions survive.
        np.maximum(field, 0.501, out=field, where=padded != 0)
        np.minimum(field, 0.499, out=field, where=padded == 0)
    points_yxz, faces, _, _ = marching_cubes(field, level=0.5, allow_degenerate=False)
    del field, padded
    if len(points_yxz) > max_vertices or len(faces) > max_faces:
        raise MemoryError("Geometry vertex or face limit exceeded")
    if progress and not progress(55):
        raise RuntimeError("Geometry processing cancelled")
    # Padded grid coordinates are voxel centers shifted by +1. Step 06 Y row 0 is image top.
    vertices = np.empty_like(points_yxz, dtype=np.float32)
    vertices[:, 0] = low[0] + (points_yxz[:, 1] - 0.5) * spacing[0]
    vertices[:, 1] = high[1] - (points_yxz[:, 0] - 0.5) * spacing[1]
    vertices[:, 2] = low[2] + (points_yxz[:, 2] - 0.5) * spacing[2]
    faces = faces.astype(np.uint32, copy=False)
    triangle = vertices[faces]
    keep = (
        np.linalg.norm(
            np.cross(triangle[:, 1] - triangle[:, 0], triangle[:, 2] - triangle[:, 0]), axis=1
        )
        > 1e-12
    )
    removed = int(np.count_nonzero(~keep))
    faces = faces[keep]
    if len(faces) == 0:
        raise ValueError("No valid triangles")
    signed = float(trimesh.Trimesh(vertices=vertices, faces=faces, process=False).volume)
    if signed < 0:
        faces = faces[:, [0, 2, 1]]
    if progress and not progress(75):
        raise RuntimeError("Geometry processing cancelled")
    if quality != "original":
        vertices = taubin_smooth(vertices, faces, 2 if quality == "balanced" else 4)
    mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False, validate=False)
    normals = np.asarray(mesh.vertex_normals, dtype=np.float32)
    validation = validate_geometry(vertices, faces, normals)
    if progress and not progress(100):
        raise RuntimeError("Geometry processing cancelled")
    report = {
        "method": "marching_cubes_lewiner_level_0.5",
        "quality": quality,
        "axis_order": "YXZ",
        "coordinate_system": "right_handed_X_width_Y_up_Z_depth",
        "bounds_min": low.tolist(),
        "bounds_max": high.tolist(),
        "spacing_xyz": spacing.tolist(),
        "vertices": len(vertices),
        "faces": len(faces),
        "normals": True,
        "uv": False,
        "index_bits": 32,
        "mesh_bounds_min": vertices.min(axis=0).tolist(),
        "mesh_bounds_max": vertices.max(axis=0).tolist(),
        "inferred_geometry": True,
        "geometry_provenance": "step_06_silhouette_derived_occupancy",
        "removed_degenerate_triangles": removed,
        "estimated_processing_bytes": estimate,
        "processing_ms": (time.perf_counter() - started) * 1000,
        "validation": validation,
    }
    return vertices, faces, normals, report


def front_silhouette_iou(
    vertices: np.ndarray,
    faces: np.ndarray,
    target: np.ndarray,
    bounds_min=(-1.0, -1.0, -1.0),
    bounds_max=(1.0, 1.0, 1.0),
) -> float:
    height, width = target.shape
    low, high, _ = _bounds((height, width, 2), bounds_min, bounds_max)
    pixels = np.empty((len(vertices), 2), np.float32)
    pixels[:, 0] = (vertices[:, 0] - low[0]) * width / (high[0] - low[0])
    pixels[:, 1] = (high[1] - vertices[:, 1]) * height / (high[1] - low[1])
    raster = np.zeros((height, width), np.uint8)
    for face in faces:
        cv2.fillConvexPoly(raster, np.rint(pixels[face]).astype(np.int32), 1)
    observed = target != 0
    union = int(np.count_nonzero((raster != 0) | observed))
    return float(np.count_nonzero((raster != 0) & observed) / union) if union else 1.0


def save_geometry(
    vertices: np.ndarray,
    faces: np.ndarray,
    normals: np.ndarray,
    report: dict,
    output: Path,
    preview_volume: np.ndarray | None = None,
) -> None:
    output.mkdir(parents=True, exist_ok=True)
    trimesh.Trimesh(vertices=vertices, faces=faces, vertex_normals=normals, process=False).export(
        output / "object-geometry.ply"
    )
    np.savez_compressed(
        output / "object-geometry.npz",
        vertices=vertices,
        faces=faces,
        normals=normals,
        provenance="inferred_from_step_06_volume",
    )
    (output / "object-geometry-report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    _preview(
        vertices, faces, output / "object-geometry-solid.png", wireframe=False, normals=normals
    )
    _preview(
        vertices, faces, output / "object-geometry-wireframe-full.png", wireframe=True, sample=False
    )
    if preview_volume is not None:
        step = max(1, int(np.ceil(max(preview_volume.shape) / 96)))
        coarse = preview_volume[::step, ::step, ::step]
        points, wire_faces, _, _ = marching_cubes(
            np.pad(coarse.astype(np.uint8), 1), level=0.5, allow_degenerate=False
        )
        low, high, spacing = _bounds(coarse.shape, report["bounds_min"], report["bounds_max"])
        wire_vertices = np.empty_like(points)
        wire_vertices[:, 0] = low[0] + (points[:, 1] - 0.5) * spacing[0]
        wire_vertices[:, 1] = high[1] - (points[:, 0] - 0.5) * spacing[1]
        wire_vertices[:, 2] = low[2] + (points[:, 2] - 0.5) * spacing[2]
        _preview(
            wire_vertices,
            wire_faces,
            output / "object-geometry-wireframe.png",
            wireframe=True,
            sample=False,
        )
    else:
        _preview(vertices, faces, output / "object-geometry-wireframe.png", wireframe=True)


def _preview(
    vertices: np.ndarray,
    faces: np.ndarray,
    path: Path,
    wireframe: bool,
    sample: bool = True,
    normals: np.ndarray | None = None,
) -> None:
    # Orthographic oblique camera; preview only, not an accuracy measurement.
    rotation = np.array([[0.84, 0, -0.54], [0.18, 0.94, 0.27], [0.51, -0.34, 0.79]], np.float32)
    xyz = vertices @ rotation.T
    rotated_normals = normals @ rotation.T if normals is not None else None
    xy = xyz[:, :2]
    low, high = xy.min(axis=0), xy.max(axis=0)
    scale = min(560 / max(0.001, high[0] - low[0]), 720 / max(0.001, high[1] - low[1]))
    points = np.rint((xy - low) * scale + np.array([40, 40])).astype(np.int32)
    points[:, 1] = 800 - points[:, 1]
    image = np.full((800, 640, 3), (19, 24, 31), np.uint8)
    depth = xyz[faces].mean(axis=1)[:, 2]
    order = np.argsort(depth)
    if wireframe and sample:
        order = order[:: max(1, len(order) // 1800)]
    zbuffer = np.full(image.shape[:2], -np.inf, np.float32)
    for index in order:
        tri = points[faces[index]]
        if wireframe:
            cv2.polylines(image, [tri], True, (98, 210, 235), 1, cv2.LINE_AA)
        else:
            normal = np.cross(
                xyz[faces[index, 1]] - xyz[faces[index, 0]],
                xyz[faces[index, 2]] - xyz[faces[index, 0]],
            )
            length = np.linalg.norm(normal)
            shade = (
                int(np.clip(100 + 130 * abs(normal[2]) / length, 80, 240)) if length > 0 else 100
            )
            x0 = max(0, int(tri[:, 0].min()))
            x1 = min(639, int(tri[:, 0].max()))
            y0 = max(0, int(tri[:, 1].min()))
            y1 = min(799, int(tri[:, 1].max()))
            if x0 > x1 or y0 > y1:
                continue
            mask = np.zeros((y1 - y0 + 1, x1 - x0 + 1), np.uint8)
            cv2.fillConvexPoly(mask, tri - np.array([x0, y0]), 1)
            if not mask.any():
                continue
            # Per-pixel depth removes painter-order streaks from crossing triangles.
            dz = xyz[faces[index], 2]
            a, b, c = tri.astype(np.float64)
            denom = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
            if abs(denom) < 1e-8:
                continue
            yy, xx = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
            u = ((xx - a[0]) * (c[1] - a[1]) - (yy - a[1]) * (c[0] - a[0])) / denom
            v = ((b[0] - a[0]) * (yy - a[1]) - (b[1] - a[1]) * (xx - a[0])) / denom
            z = dz[0] + u * (dz[1] - dz[0]) + v * (dz[2] - dz[0])
            region = zbuffer[y0 : y1 + 1, x0 : x1 + 1]
            visible = (mask != 0) & (z > region)
            region[visible] = z[visible]
            if rotated_normals is None:
                image[y0 : y1 + 1, x0 : x1 + 1][visible] = shade
            else:
                ns = rotated_normals[faces[index]]
                lighting = np.clip(
                    0.38
                    + 0.62
                    * np.abs(ns[0, 2] + u * (ns[1, 2] - ns[0, 2]) + v * (ns[2, 2] - ns[0, 2])),
                    0.25,
                    1,
                )
                color = np.uint8(np.clip(215 * lighting, 0, 255))
                image[y0 : y1 + 1, x0 : x1 + 1][visible] = color[visible, None]
    if not cv2.imwrite(str(path), image):
        raise IOError("Geometry preview export failed")
