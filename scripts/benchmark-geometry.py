"""Extract actual Step 06 volume and measure peak Windows process RAM."""

from __future__ import annotations

import ctypes
import json
import time
from pathlib import Path
import numpy as np

from object_geometry_reference import (
    extract_geometry,
    front_silhouette_iou,
    load_volume,
    save_geometry,
)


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


def peak_rss() -> int:
    kernel = ctypes.windll.kernel32
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    query = ctypes.windll.psapi.GetProcessMemoryInfo
    query.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
    counters = Counters()
    counters.cb = ctypes.sizeof(counters)
    if not query(kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
        raise OSError("GetProcessMemoryInfo failed")
    return int(counters.peak_working_set)


def main() -> None:
    volume_path = Path("outputs/step-06/object-volume.npz")
    source_report_path = Path("outputs/step-06/object-volume-report.json")
    volume, source = load_volume(volume_path, source_report_path)
    started = time.perf_counter()
    vertices, faces, normals, report = extract_geometry(volume, memory_budget_mib=512)
    report["front_silhouette_iou"] = front_silhouette_iou(vertices, faces, volume.any(axis=2))
    report["source"] = {
        "npz": str(volume_path),
        "report": str(source_report_path),
        "source_method": source["method"],
        "source_occupied": source["occupied"],
        "source_observed_views": source.get("observed_views", []),
    }
    output = Path("outputs/step-07")
    output.mkdir(parents=True, exist_ok=True)
    (output / "source-volume-bits.bin").write_bytes(
        np.packbits(volume.ravel(order="C"), bitorder="little").tobytes()
    )
    report["wireframe_preview"] = "coarse_volume_preview_only"
    save_geometry(vertices, faces, normals, report, output, preview_volume=volume)
    report["total_with_exports_ms"] = (time.perf_counter() - started) * 1000
    report["peak_process_rss_bytes"] = peak_rss()
    (output / "object-geometry-report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "vertices": len(vertices),
                "faces": len(faces),
                "processing_ms": report["processing_ms"],
                "total_with_exports_ms": report["total_with_exports_ms"],
                "peak_process_rss_bytes": report["peak_process_rss_bytes"],
                "validation": report["validation"],
                "front_silhouette_iou": report["front_silhouette_iou"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
