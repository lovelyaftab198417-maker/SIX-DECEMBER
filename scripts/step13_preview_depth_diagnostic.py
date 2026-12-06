"""Compare painter, z-buffer flat and z-buffer smooth V1 GLB previews."""

import ctypes
import argparse
import hashlib
import json
import mmap
import struct
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "outputs/step-12/v1-indexed-geometry.glb"
OUT = ROOT / "outputs/step-13"
SIZE = (1024, 1536)
LIGHT = np.array([-0.28, 0.36, -0.89], np.float32)


def memory():
    class PMC(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("faults", ctypes.c_ulong),
            ("peak_ws", ctypes.c_size_t),
            ("ws", ctypes.c_size_t),
            ("qpp", ctypes.c_size_t),
            ("pp", ctypes.c_size_t),
            ("qpnp", ctypes.c_size_t),
            ("pnp", ctypes.c_size_t),
            ("page", ctypes.c_size_t),
            ("peak_page", ctypes.c_size_t),
            ("private", ctypes.c_size_t),
        ]

    counters = PMC()
    counters.cb = ctypes.sizeof(counters)
    ok = ctypes.windll.psapi.GetProcessMemoryInfo(
        ctypes.windll.kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb
    )
    return (
        {"peak_working_set_bytes": counters.peak_ws, "peak_commit_bytes": counters.peak_page}
        if ok
        else None
    )


def load():
    file = SOURCE.open("rb")
    data = mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ)
    assert data[:4] == b"glTF" and struct.unpack_from("<I", data, 4)[0] == 2
    length = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20 : 20 + length])
    primitive = doc["meshes"][0]["primitives"][0]

    def accessor(index, dtype, columns):
        a = doc["accessors"][index]
        v = doc["bufferViews"][a["bufferView"]]
        return np.frombuffer(
            data,
            dtype=dtype,
            count=a["count"] * columns,
            offset=28 + length + v["byteOffset"] + a.get("byteOffset", 0),
        ).reshape(-1, columns)

    vertices = accessor(primitive["attributes"]["POSITION"], "<f4", 3)
    normals = accessor(primitive["attributes"]["NORMAL"], "<f4", 3)
    faces = accessor(primitive["indices"], "<u4", 1).reshape(-1, 3)
    base = (
        np.array(
            doc["materials"][primitive["material"]]["pbrMetallicRoughness"]["baseColorFactor"][:3],
            np.float32,
        )
        * 255
    )
    return file, data, vertices, normals, faces, base


def shade(normals, base):
    light = np.maximum(0, np.sum(normals * LIGHT, axis=-1))
    return np.clip(np.rint(base * (0.48 + 0.45 * light[..., None])), 0, 255).astype(np.uint8)


def camera(vertices, normals, view):
    angle = {"front": 0, "side": np.pi / 2, "three-quarter": np.pi / 4}[view]
    c, s = np.cos(angle), np.sin(angle)
    matrix = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], np.float32)
    points = vertices @ matrix.T
    transformed_normals = normals @ matrix.T
    lower, upper = points.min(axis=0), points.max(axis=0)
    scale = min((SIZE[0] - 80) / (upper[0] - lower[0]), (SIZE[1] - 80) / (upper[1] - lower[1]))
    center = (lower + upper) / 2
    xy = np.rint(
        np.column_stack(
            (
                (points[:, 0] - center[0]) * scale + SIZE[0] / 2,
                (center[1] - points[:, 1]) * scale + SIZE[1] / 2,
            )
        )
    ).astype(np.int32)
    return points, transformed_normals, xy


def render(vertices, normals, faces, base, view, depth_only=False):
    points, vertex_normals, xy = camera(vertices, normals, view)
    width, height = SIZE
    a = np.zeros((height, width, 4), np.uint8)
    b = np.zeros_like(a)
    c = np.zeros_like(a)
    zbuffer = np.full((height, width), np.inf, np.float32)
    start = time.perf_counter()
    # This exactly retains average-Z ordering, triangle coverage and flat-light model.
    for index in ([] if depth_only else np.argsort(points[faces, 2].mean(axis=1))[::-1]):
        ids = faces[index]
        tri = xy[ids]
        if (
            tri[:, 0].max() < 0
            or tri[:, 0].min() >= width
            or tri[:, 1].max() < 0
            or tri[:, 1].min() >= height
        ):
            continue
        p0, p1, p2 = points[ids]
        normal = np.cross(p1 - p0, p2 - p0)
        length = np.linalg.norm(normal)
        if length < 1e-12:
            continue
        rgb = shade(normal / length, base)
        cv2.fillConvexPoly(a, tri, (int(rgb[2]), int(rgb[1]), int(rgb[0]), 255))
    a_ms = round((time.perf_counter() - start) * 1000, 2)
    start = time.perf_counter()
    for ids in faces:
        tri = xy[ids]
        left, top = max(0, int(tri[:, 0].min())), max(0, int(tri[:, 1].min()))
        right, bottom = min(width - 1, int(tri[:, 0].max())), min(height - 1, int(tri[:, 1].max()))
        if left > right or top > bottom:
            continue
        (x0, y0), (x1, y1), (x2, y2) = tri
        denominator = float((y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2))
        if abs(denominator) < 1e-9:
            continue
        mask = np.zeros((bottom - top + 1, right - left + 1), np.uint8)
        local = tri.copy()
        local[:, 0] -= left
        local[:, 1] -= top
        cv2.fillConvexPoly(mask, local, 1)
        yy, xx = np.nonzero(mask)
        if not len(xx):
            continue
        xx += left
        yy += top
        w0 = ((y1 - y2) * (xx - x2) + (x2 - x1) * (yy - y2)) / denominator
        w1 = ((y2 - y0) * (xx - x2) + (x0 - x2) * (yy - y2)) / denominator
        w2 = 1 - w0 - w1
        z = w0 * points[ids[0], 2] + w1 * points[ids[1], 2] + w2 * points[ids[2], 2]
        won = z < zbuffer[yy, xx]
        if not won.any():
            continue
        xx, yy, z = xx[won], yy[won], z[won]
        w0, w1, w2 = w0[won], w1[won], w2[won]
        zbuffer[yy, xx] = z
        p0, p1, p2 = points[ids]
        face_normal = np.cross(p1 - p0, p2 - p0)
        magnitude = np.linalg.norm(face_normal)
        if magnitude < 1e-12:
            continue
        flat = shade(face_normal / magnitude, base)
        b[yy, xx, :3] = flat[::-1]
        b[yy, xx, 3] = 255
        smooth = (
            w0[:, None] * vertex_normals[ids[0]]
            + w1[:, None] * vertex_normals[ids[1]]
            + w2[:, None] * vertex_normals[ids[2]]
        )
        smooth /= np.maximum(np.linalg.norm(smooth, axis=1, keepdims=True), 1e-12)
        rgb = shade(smooth, base)
        c[yy, xx, :3] = rgb[:, ::-1]
        c[yy, xx, 3] = 255
    bc_ms = round((time.perf_counter() - start) * 1000, 2)
    return {"A_painter": a, "B_depth_flat": b, "C_depth_smooth": c}, {"A_ms": a_ms, "BC_ms": bc_ms}


def measure(image):
    visible = image[:, :, 3] != 0
    luminance = cv2.cvtColor(image[:, :, :3], cv2.COLOR_BGR2GRAY).astype(np.float32)
    valid = visible[1:] & visible[:-1]
    difference = np.abs(luminance[1:] - luminance[:-1])
    return {
        "visible_pixels": int(visible.sum()),
        "vertical_luma_difference_mean": round(float(difference[valid].mean()), 4),
        "vertical_luma_difference_p95": round(float(np.percentile(difference[valid], 95)), 4),
    }


def main():
    global SOURCE
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--tag", default="object-preview")
    parser.add_argument("--depth-only", action="store_true")
    args = parser.parse_args()
    SOURCE = args.source
    before = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
    file, data, vertices, normals, faces, base = load()
    assert len(faces) == 754180 and len(vertices) == len(normals)
    report = {
        "source_glb": str(SOURCE),
        "source_sha256_before": before,
        "vertices": len(vertices),
        "triangles": len(faces),
        "size": list(SIZE),
        "views": {},
    }
    for view in ("front", "side", "three-quarter"):
        images, timings = render(vertices, normals, faces, base, view, args.depth_only)
        report["views"][view] = {"render_ms": timings, "modes": {}}
        for mode, image in images.items():
            if args.depth_only and mode == "A_painter":
                continue
            path = OUT / f"{args.tag}-{view}-{mode}.png"
            assert cv2.imwrite(str(path), image)
            report["views"][view]["modes"][mode] = {"path": str(path), **measure(image)}
        print(json.dumps({"view": view, "timings": timings, "memory": memory()}), flush=True)
    del vertices, normals, faces
    data.close()
    file.close()
    after = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
    report["source_sha256_after"] = after
    report["source_unchanged"] = before == after
    report["process_peak_memory"] = memory()
    report["limitations"] = [
        "Orthographic software rendering only.",
        "Vertical luma differences indicate visible band contrast, not 3D accuracy.",
        "Process peak includes all views and diagnostic buffers; not per-mode allocation.",
    ]
    path = OUT / f"{args.tag}-depth-comparison.json"
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"report": str(path), "source_unchanged": before == after}), flush=True)


if __name__ == "__main__":
    main()
