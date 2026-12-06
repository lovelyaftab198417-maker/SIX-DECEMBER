"""Run a reproducible local Step 06 sample and print whole-process Windows peak RSS."""

from __future__ import annotations

import ctypes
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

from object_volume_reference import reconstruct_object_volume, save_volume


class ProcessMemoryCounters(ctypes.Structure):
    _fields_ = [
        (name, ctypes.c_size_t if name not in ("cb", "PageFaultCount") else ctypes.c_uint32)
        for name in (
            "cb",
            "PageFaultCount",
            "PeakWorkingSetSize",
            "WorkingSetSize",
            "QuotaPeakPagedPoolUsage",
            "QuotaPagedPoolUsage",
            "QuotaPeakNonPagedPoolUsage",
            "QuotaNonPagedPoolUsage",
            "PagefileUsage",
            "PeakPagefileUsage",
        )
    ]


def peak_rss() -> int:
    counters = ProcessMemoryCounters()
    counters.cb = ctypes.sizeof(counters)
    kernel = ctypes.windll.kernel32
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    query = ctypes.windll.psapi.GetProcessMemoryInfo
    query.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
    result = query(kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb)
    if not result:
        raise OSError("GetProcessMemoryInfo failed")
    return int(counters.PeakWorkingSetSize)


def main() -> None:
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("outputs/camera_z.png")
    image = cv2.imread(str(source), cv2.IMREAD_UNCHANGED)
    if image is None:
        raise FileNotFoundError(source)
    if len(sys.argv) > 1:
        # The supplied composite places its 256x384 front panel at (10,10).
        if image.shape[0] < 394 or image.shape[1] < 266:
            raise ValueError("Projection composite is too small for the specified front panel")
        image = image[10:394, 10:266]
    mask = image[:, :, 3] if image.ndim == 3 and image.shape[2] == 4 else image
    if mask.ndim == 3:
        mask = cv2.cvtColor(mask, cv2.COLOR_BGR2GRAY)
    binary = (mask > 127).astype(np.uint8) * 255
    padded = cv2.copyMakeBorder(binary, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0)
    distance = cv2.distanceTransform(padded, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)[1:-1, 1:-1]
    depth = distance / max(1.0, float(distance.max()))
    started = time.perf_counter()
    volume, report = reconstruct_object_volume(
        binary, depth, width=256, depth_layers=96, thickness=0.92, memory_budget_mib=64
    )
    save_volume(volume, report, Path("outputs/step-06"))
    print(
        json.dumps(
            {
                "shape_yxz": volume.shape,
                "occupied": int(volume.sum()),
                "elapsed_total_ms": round((time.perf_counter() - started) * 1000, 2),
                "peak_process_rss_bytes": peak_rss(),
                "report": report,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
