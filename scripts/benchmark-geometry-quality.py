"""Measure Step 07-A modes on the actual Step 06 occupancy, one mode per process."""

import argparse
import ctypes
import json
import time
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

from object_geometry_reference import (
    extract_geometry,
    front_silhouette_iou,
    load_volume,
    save_geometry,
)


def peak_rss():
    class Counters(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_uint32), ("faults", ctypes.c_uint32)] + [
            (name, ctypes.c_size_t)
            for name in (
                "peak_working_set",
                "working_set",
                "peak_paged",
                "paged",
                "peak_nonpaged",
                "nonpaged",
                "pagefile",
                "peak_pagefile",
            )
        ]

    kernel = ctypes.windll.kernel32
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    ctypes.windll.psapi.GetProcessMemoryInfo.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_uint32,
    ]
    counters = Counters()
    counters.cb = ctypes.sizeof(counters)
    if not ctypes.windll.psapi.GetProcessMemoryInfo(
        kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb
    ):
        raise OSError("GetProcessMemoryInfo failed")
    return int(counters.peak_working_set)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("quality", choices=("original", "balanced", "high_quality"))
    args = parser.parse_args()
    volume, _ = load_volume(
        Path("outputs/step-06/object-volume.npz"), Path("outputs/step-06/object-volume-report.json")
    )
    started = time.perf_counter()
    vertices, faces, normals, report = extract_geometry(
        volume, quality=args.quality, memory_budget_mib=768
    )
    report["front_silhouette_iou"] = front_silhouette_iou(vertices, faces, volume.any(axis=2))
    report["source"] = "outputs/step-06/object-volume.npz"
    if args.quality != "original":
        with np.load("outputs/step-07/object-geometry.npz", allow_pickle=False) as baseline:
            original = baseline["vertices"]
            original_faces = baseline["faces"]
        report["surface_deviation_mean"] = float(
            cKDTree(original).query(vertices, workers=1)[0].mean()
        )
        report["surface_deviation_max"] = float(
            cKDTree(original).query(vertices, workers=1)[0].max()
        )
        report["surface_deviation_units"] = "world_coordinate_arbitrary"
        report["baseline_vertices"] = len(original)
        report["baseline_faces"] = len(original_faces)
    output = (
        Path("outputs/step-07")
        if args.quality == "original"
        else Path("outputs/step-07") / args.quality
    )
    save_geometry(vertices, faces, normals, report, output, preview_volume=volume)
    report["total_with_exports_ms"] = (time.perf_counter() - started) * 1000
    report["peak_process_rss_bytes"] = peak_rss()
    (output / "object-geometry-report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "quality": args.quality,
                "vertices": len(vertices),
                "faces": len(faces),
                "validation": report["validation"],
                "front_silhouette_iou": report["front_silhouette_iou"],
                "processing_ms": report["processing_ms"],
                "total_with_exports_ms": report["total_with_exports_ms"],
                "peak_process_rss_bytes": report["peak_process_rss_bytes"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
